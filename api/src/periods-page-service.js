'use strict';
/**
 * freeBooks — Periods section service (calendar-reminders-documents-spec §4)
 *
 * Actions behind the Calendar page's Reminders tab and the Close Checklist:
 *   reminder.list      — reminder rows = jurisdiction-pack descriptor × reporting
 *                        interval (system-imported, seeded once into `reminders`
 *                        on first discovery) unioned with user-added rows from
 *                        the same table. Params: none.
 *   reminder.create    — add a free-standing user reminder.
 *   reminder.set_done  — toggle a reminder's done/not-done status.
 *   reminder.set_due   — edit a reminder's due date.
 *   reminder.delete    — remove a user-added reminder (system-imported rows
 *                        cannot be deleted, only marked done).
 *   period.close_check — live close checklist for one period: engine items
 *                        (every company) + pack items (jurisdiction.json
 *                        closeChecklist[], closed op vocabulary). Params: { periodId }.
 *
 * Supersedes the filing.* write surface from fiscal-filings-lifecycle-spec.md
 * (submission-tracking, due-date overrides, tax-attribute carryforward) — see
 * calendar-reminders-documents-spec.md §4.2 for what was dropped and why.
 */

const { te, t, tn, current } = require('./i18n');   // #333: messages in the reader's language
const { randomUUID: uuid } = require('crypto');
const path = require('path');
const { query, exec, bulkInsert } = require('./db');
const { getJurisdictionPack, packFilings, numberLocaleFor, listPacks } = require('./jurisdiction-packs');
const { dueDate, possibleDates, addDays, addMonths } = require('./due-dates');
const yearEnd = require('./year-end');


async function handlePeriodsService(ctx, action) {
  switch (action) {
    case 'reminder.list': return listReminders(ctx);
    case 'reminder.create': return createReminder(ctx);
    case 'reminder.set_done': return setReminderDone(ctx);
    case 'reminder.set_due': return setReminderDue(ctx);
    case 'reminder.delete': return deleteReminder(ctx);
    case 'period.close_check': return closeCheck(ctx);
    default:
      throw Object.assign(te('Unknown periods action: {action}', { action }), { code: 'UNKNOWN_ACTION' });
  }
}

// ── Pack filings loader ───────────────────────────────────────────────────────
// Every filings/*.json in the company's jurisdiction pack is a reminder source.
// period_kind declares the interval: fiscal_year (default) | vat_period.
const loadFilingDescriptors = (jurisdiction) => packFilings(jurisdiction).map((d) => ({ ...d, period_kind: d.period_kind || 'fiscal_year' }));

// ── VAT intervals ─────────────────────────────────────────────────────────────
// v1: annual — one VAT interval per fiscal year (example_ab is annual). monthly /
// quarterly slot in here when a company needs them; the interval shape is the
// extension seam (period_kind: vat_period).
function vatIntervalsFor(period, vatFrequency) {
  const freq = vatFrequency || 'annual';
  const s = String(period.start_date).slice(0, 10);
  const e = String(period.end_date).slice(0, 10);
  if (freq === 'monthly' || freq === 'quarterly') {
    const months = freq === 'monthly' ? 1 : 3;
    const out = [];
    let cur = s;
    while (cur <= e) {
      const end = addDays(addMonths(cur, months), -1);
      out.push({ start: cur, end: end > e ? e : end });
      const next = addDays(end, 1);
      if (next > e) break;
      cur = next;
    }
    return out;
  }
  return [{ start: s, end: e }];
}

// What a VAT due date can depend on besides the dates: how often the company
// reports, and for a yearly return trade with other EU countries, for a monthly
// one the year's turnover.
async function vatFacts(companyId, due, frequency, period, iv) {
  const facts = { frequency };
  if (frequency === 'annual' && due && due.euBoxes) {
    const used = await query(
      `SELECT DISTINCT v.report_box FROM journal_entries je JOIN vat_codes v ON v.company_id = je.company_id AND v.vat_code = je.vat_code
       WHERE je.company_id = @companyId AND je.date BETWEEN @s AND @e`, { companyId, s: iv.start, e: iv.end });
    facts.euTrade = used.some((r) => String(r.report_box || '').split(/[,/+]/).some((b) => due.euBoxes.includes(b.trim())));
  }
  if (frequency === 'monthly' && due && due.monthlyLarge) {
    const r = await query(
      `SELECT COALESCE(SUM(je.credit_home - je.debit_home), 0) AS n FROM journal_entries je
       JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
       WHERE je.company_id = @companyId AND a.account_type = 'Revenue' AND je.date BETWEEN @s AND @e`,
      { companyId, s: String(period.start_date).slice(0, 10), e: String(period.end_date).slice(0, 10) });
    facts.turnover = Number(r[0].n);
  }
  return facts;
}

// ── reminder.list ─────────────────────────────────────────────────────────────
// Computes the jurisdiction pack's due instances fresh every call (cheap: JSON
// files + period rows), then seeds any instance not yet present in `reminders`
// (idempotent insert-if-not-exists, keyed on the collision-free reminder_id —
// same shape as the superseded spec's filingKey: `${descriptor.id}@${interval.start}`
// for VAT, `${descriptor.id}@${period.period_name}` for fiscal-year kinds).
// Once seeded, done is plain persisted state, and so is a due date the user set.
// A due date that came from the pack follows it (see due-dates.js).
// One at a time per company: two screens (or two periods' checks) asking at once
// both found a reminder missing and added it twice.
const listing = new Map();
function listReminders(ctx) {
  const before = listing.get(ctx.companyId) || Promise.resolve();
  const mine = before.catch(() => {}).then(() => listRemindersNow(ctx));
  listing.set(ctx.companyId, mine);
  const done = () => { if (listing.get(ctx.companyId) === mine) listing.delete(ctx.companyId); };
  mine.then(done, done);
  return mine;
}
async function listRemindersNow(ctx) {
  const { companyId } = ctx;
  const coRows = await query(
    `SELECT company_id, jurisdiction, vat_registered FROM companies
     WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId });
  if (!coRows.length) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const company = coRows[0];
  const jurisdiction = company.jurisdiction;
  const descriptors = loadFilingDescriptors(jurisdiction);

  const settingsRows = await query(`SELECT key, value FROM settings WHERE company_id = @companyId`, { companyId });
  const settings = {};
  for (const r of settingsRows) settings[r.key] = r.value;
  const pack = listPacks().find((p) => p.code === jurisdiction);
  const usual = (pack && pack.vatPeriods) || ['annual'];
  const vatFrequency = settings.vat_frequency || (usual.includes('annual') ? 'annual' : usual[0]);

  const periodRows = await query(
    `SELECT period_name, start_date, end_date FROM (
       SELECT *, ROW_NUMBER() OVER(PARTITION BY period_name ORDER BY created_at DESC) AS rn
       FROM periods WHERE company_id = @companyId
     ) WHERE rn = 1 ORDER BY start_date DESC`, { companyId });

  // Computed instances from the pack — the seed source, and the source of
  // artifact links (SRU/SIE downloads), which stay read-only convenience
  // actions unrelated to done/not-done status.
  const instances = [];
  for (const period of periodRows) {
    const fyStart = String(period.start_date).slice(0, 10);
    const fyEnd = String(period.end_date).slice(0, 10);
    for (const d of descriptors) {
      if (d.period_kind === 'sales_list') continue; // below
      if (d.period_kind === 'vat_period') {
        if (!(company.vat_registered === true || String(company.vat_registered || '').toUpperCase() === 'TRUE')) continue;
        for (const iv of vatIntervalsFor(period, vatFrequency)) {
          const facts = await vatFacts(companyId, d.due, vatFrequency, period, iv);
          instances.push({
            reminder_id: `${d.id}@${iv.start}`, filing_id: d.id, label: d.name, authority: d.authority || '',
            due_date: dueDate(d.due, iv.end, facts), possible: possibleDates(d.due, iv.end), period_id: period.period_name,
            interval_start: iv.start, interval_end: iv.end, period_kind: 'vat_period',
          });
        }
      } else {
        instances.push({
          reminder_id: `${d.id}@${period.period_name}`, filing_id: d.id, label: d.name, authority: d.authority || '',
          due_date: dueDate(d.due, fyEnd), possible: possibleDates(d.due, fyEnd), period_id: period.period_name,
          interval_start: fyStart, interval_end: fyEnd, period_kind: 'fiscal_year',
        });
      }
    }
  }
  // The EU sales list: only for months or quarters with such sales. It belongs
  // to the fiscal year it ends in.
  const lists = descriptors.find((d) => d.period_kind === 'sales_list');
  if (lists) {
    const yearOf = (day) => periodRows.find((p) => String(p.start_date).slice(0, 10) <= day && String(p.end_date).slice(0, 10) >= day);
    for (const x of await require('./sales-list').salesListPeriods(companyId, lists)) {
      const p = yearOf(x.end) || yearOf(x.start);
      if (p) instances.push({ reminder_id: `${lists.id}@${x.key}`, filing_id: lists.id, label: lists.name, authority: lists.authority || '', due_date: dueDate(lists.due, x.end), possible: possibleDates(lists.due, x.end),
        period_id: p.period_name, interval_start: x.start, interval_end: x.end, period_kind: 'sales_list', key: x.key, invoiced: x.invoiced });
    }
  }
  const instanceById = {};
  for (const inst of instances) instanceById[inst.reminder_id] = inst;

  const existingRows = await query(
    `SELECT reminder_id, source, label, authority, due_date, period_id, done
     FROM reminders WHERE company_id = @companyId`, { companyId });
  const existingById = {};
  for (const r of existingRows) existingById[r.reminder_id] = r;

  // A filing the pack got after this company was already using reminders: not
  // for years long filed. Those would all show up as overdue.
  const today = require('./dates').today();
  const system = existingRows.filter((r) => r.source === 'system');
  const knownPeriods = new Set(system.map((r) => r.period_id));
  const knownFilings = new Set(system.map((r) => `${r.reminder_id.split('@')[0]}|${r.period_id}`));
  // A sales list comes with its sales, maybe entered late: hidden only when long
  // past and from vouchers alone (books from before there was such a list).
  const longAgo = addDays(today, -120);
  const addedLater = (inst) => (inst.period_kind === 'sales_list' ? !inst.invoiced && inst.due_date < longAgo : inst.due_date && inst.due_date < today && knownPeriods.has(inst.period_id) && !knownFilings.has(`${inst.filing_id}|${inst.period_id}`));

  const now = new Date().toISOString();
  const toSeed = instances
    .filter((inst) => !existingById[inst.reminder_id] && !addedLater(inst))
    .map((inst) => ({
      reminder_id: inst.reminder_id, company_id: companyId, source: 'system',
      label: inst.label, authority: inst.authority, due_date: inst.due_date,
      period_id: inst.period_id, done: false, created_at: now,
    }));
  if (toSeed.length) {
    await bulkInsert('reminders', toSeed);
    for (const row of toSeed) existingById[row.reminder_id] = row;
  }

  // A date the pack gave before (its rule changed, or the year turned out to
  // have EU trade) follows the pack; one the user set stays.
  for (const inst of instances) {
    const row = existingById[inst.reminder_id];
    if (!row) continue;
    const stored = row.due_date ? String(row.due_date).slice(0, 10) : null;
    if (row.done || !inst.due_date || stored === inst.due_date || (stored && !inst.possible.includes(stored))) continue;
    await exec(`UPDATE reminders SET due_date = @due WHERE company_id = @companyId AND reminder_id = @id`, { companyId, due: inst.due_date, id: inst.reminder_id });
    row.due_date = inst.due_date;
  }

  // The page lists them per period, newest first.
  const startOf = Object.fromEntries(periodRows.map((p) => [p.period_name, String(p.start_date).slice(0, 10)]));
  const reminders = [];
  for (const row of Object.values(existingById)) {
    if (row.source !== 'system') {
      reminders.push({
        reminder_id: row.reminder_id, source: 'user', label: row.label, authority: null,
        due_date: row.due_date, period_id: row.period_id, period_start: startOf[row.period_id] || null, done: !!row.done, artifacts: [],
      });
      continue;
    }
    const inst = instanceById[row.reminder_id];
    if (!inst) continue; // stale system row (descriptor removed from the pack since seeding) — kept, not shown
    const artifacts = [];
    const d = descriptors.find((x) => x.id === inst.filing_id);
    if (d && d.downloads) {
      for (const x of d.downloads) {
        const at = (path) => path.replace('{period}', encodeURIComponent(inst.period_id));
        // `page`: a page of ours, opened in place; else a file.
        if (x.page) artifacts.push({ kind: 'page', label: x.label[current()] || x.label.en, href: `/${companyId}/${at(x.page)}` });
        else artifacts.push({ kind: 'download', label: x.label, href: `/api/${companyId}/${at(x.path)}` });
      }
    } else if (d && d.id === 'annual-report') {
      const pack = getJurisdictionPack(jurisdiction);
      if (pack && pack.integrations && pack.integrations.sie && pack.integrations.sie.export) {
        artifacts.push({ kind: 'download', label: 'SIE 4 export',
          href: `/api/${companyId}/report?type=sie&start=${inst.interval_start}&end=${inst.interval_end}` });
      }
    } else if (d && d.period_kind === 'sales_list') {
      artifacts.push({ kind: 'download', label: t('Sales list file'), href: `/api/${companyId}/sales-list/file?start=${inst.interval_start}&end=${inst.interval_end}` });
    } else if (d && d.period_kind === 'vat_period') {
      artifacts.push({ kind: 'view', label: t('View VAT return'),
        href: `/api/${companyId}/report?type=vat-return&start=${inst.interval_start}&end=${inst.interval_end}` });
      if (d.file) artifacts.push({ kind: 'download', label: t('VAT file'),
        href: `/api/${companyId}/vat/file?start=${inst.interval_start}&end=${inst.interval_end}` });
    }
    reminders.push({
      reminder_id: row.reminder_id, source: 'system', label: row.label, authority: row.authority,
      due_date: row.due_date, period_id: row.period_id, period_start: startOf[row.period_id] || null, done: !!row.done, artifacts, ...(inst.key ? { about: inst.key } : {}),
    });
  }
  // What is left to do first, the most urgent at the top (no due date last);
  // what is done below it, the latest first.
  const due = (r) => String(r.due_date || '9999').slice(0, 10);
  reminders.sort((a, b) => (a.done - b.done)
    || (a.done ? due(b).localeCompare(due(a)) : due(a).localeCompare(due(b)))
    || String(a.label).localeCompare(String(b.label)));
  return { reminders };
}

// ── reminder.create ───────────────────────────────────────────────────────────
async function createReminder(ctx) {
  const { companyId, body } = ctx;
  const { label, dueDate, periodId } = body;
  if (!label || !dueDate) throw Object.assign(new Error('label and dueDate required'), { code: 'INVALID_INPUT' });
  const reminderId = uuid();
  await bulkInsert('reminders', [{
    reminder_id: reminderId, company_id: companyId, source: 'user',
    label, authority: null, due_date: String(dueDate).slice(0, 10),
    period_id: periodId || null, done: false, created_at: new Date().toISOString(),
  }]);
  return { reminder_id: reminderId };
}

// ── reminder.set_done ─────────────────────────────────────────────────────────
async function setReminderDone(ctx) {
  const { companyId, body } = ctx;
  const { reminderId, done } = body;
  if (!reminderId) throw Object.assign(new Error('reminderId required'), { code: 'INVALID_INPUT' });
  await exec(`UPDATE reminders SET done = @done WHERE company_id = @companyId AND reminder_id = @reminderId`,
    { companyId, reminderId, done: !!done });
  return { reminder_id: reminderId, done: !!done };
}

// ── reminder.set_due ──────────────────────────────────────────────────────────
async function setReminderDue(ctx) {
  const { companyId, body } = ctx;
  const { reminderId, dueDate } = body;
  if (!reminderId || !dueDate) throw Object.assign(new Error('reminderId and dueDate required'), { code: 'INVALID_INPUT' });
  const due = String(dueDate).slice(0, 10);
  await exec(`UPDATE reminders SET due_date = @dueDate WHERE company_id = @companyId AND reminder_id = @reminderId`,
    { companyId, reminderId, dueDate: due });
  return { reminder_id: reminderId, due_date: due };
}

// ── reminder.delete ───────────────────────────────────────────────────────────
// System-imported reminders can't be deleted outright (§9 open question,
// resolved conservatively for the build: they'd just reseed on the next
// list load anyway, since the descriptor is still in the pack) — only marked
// done. User-added rows can be removed freely.
async function deleteReminder(ctx) {
  const { companyId, body } = ctx;
  const { reminderId } = body;
  if (!reminderId) throw Object.assign(new Error('reminderId required'), { code: 'INVALID_INPUT' });
  const rows = await query(
    `SELECT source FROM reminders WHERE company_id = @companyId AND reminder_id = @reminderId LIMIT 1`,
    { companyId, reminderId });
  if (!rows.length) throw Object.assign(new Error('Reminder not found'), { code: 'NOT_FOUND' });
  if (rows[0].source !== 'user') {
    throw Object.assign(new Error('System-imported reminders cannot be deleted — mark done instead.'), { code: 'FORBIDDEN' });
  }
  await exec(`DELETE FROM reminders WHERE company_id = @companyId AND reminder_id = @reminderId`, { companyId, reminderId });
  return { deleted: true, reminder_id: reminderId };
}

// ── period.close_check ────────────────────────────────────────────────────────
// The steps in the order they are done. A step shows only when it applies; a
// year still running shows only what can be done now. Every item:
//   { id, label, kind, pass, detail, auto, beforeLock, action }
// beforeLock: books into the year, so it should be done before the year is
// locked (never blocks: locking warns). action: what the app can do about it.
async function closeCheck(ctx) {
  const { companyId, body } = ctx;
  if (!body.periodId) throw Object.assign(new Error('periodId required'), { code: 'INVALID_INPUT' });
  const company = (await query(
    `SELECT company_id, jurisdiction, vat_registered, tax_id, fy_end FROM companies
     WHERE company_id = @companyId ORDER BY created_at DESC LIMIT 1`, { companyId }))[0];
  if (!company) throw Object.assign(new Error('Company not found'), { code: 'NOT_FOUND' });
  const jurisdiction = company.jurisdiction;
  const periods = await yearEnd.loadPeriods(companyId);
  const period = periods.find((p) => p.period_name === body.periodId);
  if (!period) throw Object.assign(te('Period \'{periodId}\' not found', { periodId: body.periodId }), { code: 'NOT_FOUND' });
  const pid = body.periodId, s = period.start_date, e = period.end_date, locked = !!period.locked;
  let attrs = {};
  try { attrs = JSON.parse(period.tax_attrs || '{}') || {}; } catch (x) { attrs = {}; }

  const today = require('./dates').today();
  const isYear = yearEnd.isFiscalYear(period, periods, company.fy_end);
  const ended = e < today;
  const yearEnded = isYear && ended;
  const pack = getJurisdictionPack(jurisdiction) || {};
  const money = (n) => Number(n).toLocaleString(numberLocaleFor(jurisdiction), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const items = [];
  const add = (id, label, pass, detail, more) => items.push({ id, label, kind: 'engine', auto: true, pass, detail, action: null, ...more });
  const link = (label, path) => ({ key: 'link', label, href: `/${encodeURIComponent(companyId)}${path}` });

  // Last year's result out of the result account, on the first day.
  if (isYear) {
    const r = await yearEnd.resultState(companyId, jurisdiction, period);
    if (r) {
      add('result_moved', t('Last year’s result moved to retained earnings'), !r.left,
        r.left ? t('{amount} is still on account {from}', { amount: money(r.left), from: r.from }) : t('Nothing left on account {from} from last year', { from: r.from }),
        { beforeLock: true, action: r.left ? { key: 'move_result', label: t('Move it'), periodId: pid, amount: r.left, from: r.from, to: r.to, date: s } : null });
    }
  }

  // Suggestions dated in or before this period; later ones don't hold it up.
  const open = Number((await query(
    `SELECT COUNT(*) AS n FROM journal_proposals WHERE company_id = @companyId AND status = 'proposed' AND date <= CAST(@e AS DATE)`,
    { companyId, e }))[0].n) || 0;
  add('inbox_empty', t('Nothing left to review in the Inbox'), open === 0,
    open === 0 ? t('No suggestions waiting') : tn('{n} suggestion waiting|{n} suggestions waiting', open),
    { beforeLock: true, action: open ? link(t('Open the Inbox'), '') : null });

  if (yearEnded) {
    // Cash method: open invoices booked at year end (cash-method spec §6).
    const { isCashMethod } = require('./accounting-method');
    if (await isCashMethod(companyId)) {
      const ub = await query(   // one sum per currency
        `SELECT currency, COUNT(*) AS n, COALESCE(SUM(CASE WHEN COALESCE(doc_type, 'bill') = 'credit_note' THEN -(amount - amount_paid) ELSE amount - amount_paid END), 0) AS total
         FROM bills WHERE company_id = @companyId AND status = 'posted' AND booked_at IS NULL AND cash_lines IS NOT NULL
           AND CAST(date AS DATE) <= CAST(@e AS DATE) AND amount - amount_paid > 0.005 GROUP BY currency ORDER BY currency`, { companyId, e });
      const inv = {}; // customers: what they owe, less their credit
      for (const i of await require('./receipts').openToBook(companyId, e)) { const c = inv[i.currency] = inv[i.currency] || { currency: i.currency, n: 0, total: 0 }; c.n++; c.total += (i.doc_type === 'invoice' ? 1 : -1) * (Number(i.amount) - Number(i.amount_paid)); }
      const own = Object.values(inv), sum = (list) => list.map((r) => `${money(r.total)} ${r.currency}`).join(' + ');
      const n = [...ub, ...own].reduce((x, r) => x + Number(r.n), 0);
      const total = own.length && ub.length ? t('{payables} to pay and {receivables} to receive', { payables: sum(ub), receivables: sum(own) }) : sum(ub.length ? ub : own);
      add('cash_open_booked', t('Open invoices booked (cash method)'), n === 0,
        n === 0 ? t('Nothing left to book') : tn('{n} open document, {amount} to book on {date}|{n} open documents, {amount} to book on {date}', n, { amount: total, date: e }),
        { beforeLock: true, action: n ? { key: 'book_open', label: t('Book open invoices'), asOf: e } : null });
    }

    // Balances in foreign currency at the year's closing rate.
    const fx = await yearEnd.revaluationState(companyId, jurisdiction, e);
    if (fx) {
      add('fx_revalued', t('Balances in foreign currency revalued'), !fx.pending,
        fx.noRate.length ? t('No exchange rate on {date} for {currencies}', { date: e, currencies: fx.noRate.join(', ') })
          : fx.pending ? (fx.total < 0 ? t('Exchange loss of {amount} to book', { amount: money(-fx.total) }) : t('Exchange gain of {amount} to book', { amount: money(fx.total) }))
          : t('Booked at the rates on {date}', { date: e }),
        { beforeLock: true, action: fx.noRate.length ? link(t('Open Exchange Rates'), '/exchange-rates') : fx.pending ? { key: 'revalue', label: t('Revalue'), asOf: e } : null });
    }
  }

  // The checks under Accounting → Integrity. "P&L vs Closing Entry" is left
  // out: the closing step covers it.
  const closing = pack.closing || {};
  const checks = await query(
    `SELECT check_name, status, detail FROM integrity(@companyId, @s, @e)
     UNION ALL SELECT check_name, status, detail FROM integrity_extended(@companyId, @s, @e, @acct)`,
    { companyId, s, e, acct: closing.closingAccount || '' });
  const failing = checks.filter((c) => c.status === 'FAIL' && c.check_name !== 'P&L vs Closing Entry');
  add('integrity_ok', t('Integrity checks pass'), !failing.length,
    failing.length ? t('Failing: {checks}', { checks: failing.map((c) => t(c.check_name)).join(', ') }) : t('No check fails'),
    // One that has a page of its own explaining it: straight there.
    { action: !failing.length ? null
      : failing.every((c) => c.check_name === 'AR Subledger vs GL') ? link(t('Open Control'), '/receivables?tab=control')
      : failing.every((c) => c.check_name === 'AP Subledger vs GL') ? link(t('Open Control'), '/payables?tab=control')
      : link(t('Open Integrity'), '/accounting?tab=integrity') });

  // What the pack adds (jurisdiction.json closeChecklist[], closed op vocabulary).
  const packItem = async (item) => {
    const label = t(item.label);
    if (item.op === 'vat_return_done') {
      if (!(company.vat_registered === true || String(company.vat_registered || '').toUpperCase() === 'TRUE')) return;
      const { reminders } = await listReminders(ctx);   // adds the year's reminders if they aren't there yet
      const vatIds = loadFilingDescriptors(jurisdiction).filter((d) => d.period_kind === 'vat_period').map((d) => d.id + '@');
      const returns = reminders.filter((r) => r.source === 'system' && r.period_id === pid && vatIds.some((id) => String(r.reminder_id).startsWith(id)));
      const left = returns.filter((r) => !r.done).length;
      add(item.id, label, returns.length > 0 && !left,
        !returns.length ? t('No VAT returns found for the year')
          : left ? t('{left} of {total} not marked done', { left, total: returns.length }) : t('All marked done'),
        { action: left ? { key: 'reminders', label: t('Open Reminders') } : null });
    } else if (item.op === 'contact_attrs_complete') {
      const { missingContact, loadContact, queryPositional } = require('./filings');
      const missing = missingContact(company, await loadContact(queryPositional, companyId));
      const blank = missing.filter((m) => !m.value).map((m) => t(m.label));
      // Filled in, but it can't be right: not the same as missing.
      const wrong = missing.filter((m) => m.value).map((m) => t('{field} {value} is not a valid number; a digit is probably mistyped', { field: t(m.label), value: m.value }));
      add(item.id, label, !missing.length, [...(blank.length ? [t('Missing: {fields}', { fields: blank.join(', ') })] : []), ...wrong].join('. ') || t('Nothing missing'),
        { action: missing.length ? link(t('Open Settings'), '/settings?tab=company') : null });
    } else if (item.op === 'tax_attr_set') {
      const st = item.attr === 'loss_cf' ? await yearEnd.earlierLoss(companyId, jurisdiction, period, attrs) : { auto: null };
      const set = attrs[item.attr] != null && String(attrs[item.attr]) !== '', auto = st.auto;
      let detail = t('Not entered yet; enter 0 if there is none');
      if (set) detail = money(attrs[item.attr]) + (auto && Math.abs(auto.amount - st.amount) >= 1 ? '. ' + t('{period} gives {amount}. Check which is right.', { period: auto.period, amount: money(auto.amount) }) : '');
      else if (auto) {
        const v = { amount: money(auto.amount), loss: money(auto.loss), period: auto.period, result: money(Math.abs(auto.result)) };
        detail = auto.result >= 0 ? t('{amount}: the loss of {loss} from before {period}, less its taxable profit of {result}', v)
          : t('{amount}: the loss of {loss} from before {period}, plus its own loss of {result}', v);
      }
      add(item.id, label, set || !!auto, detail,
        { action: { key: 'set_attr', label: set || auto ? t('Change') : t('Enter'), periodId: pid, attr: item.attr, title: label, value: set ? Number(attrs[item.attr]) : auto ? auto.amount : null, auto } });
    } else if (item.op === 'manual') {
      const done = ((attrs && attrs.checklist) || {})[item.id] === true;
      add(item.id, label, done, done ? t('Marked done') : t('Mark it done yourself (~)'), { kind: 'manual', auto: false });
    }
  };

  if (yearEnded) {
    for (const item of pack.closeChecklist || []) if (item.when === 'before_close') await packItem(item);

    const tax = await yearEnd.taxState(companyId, jurisdiction, period, attrs);
    if (tax) {
      // A locked year with tax booked was settled by someone: a different
      // calculation today doesn't reopen it.
      const pass = tax.suggested == null || (locked && tax.booked !== 0) || Math.abs(tax.booked - tax.suggested) < 1;
      add('tax_booked', t('Tax on the year’s result booked'), pass,
        tax.suggested == null ? t('{amount} booked', { amount: money(tax.booked) })
          : pass ? (tax.booked ? t('{amount} booked', { amount: money(tax.booked) }) : t('No taxable profit, so no tax'))
          : tax.booked ? t('{booked} booked, but the calculation gives {amount}', { booked: money(tax.booked), amount: money(tax.suggested) })
          : t('{amount} to book', { amount: money(tax.suggested) }),
        { beforeLock: true, action: pass ? null : { key: 'book_tax', label: t('Book the tax'), periodId: pid, date: e,
          booked: tax.booked, beforeTax: tax.beforeTax, taxable: tax.taxable, adjusted: tax.adjusted, loss: tax.loss, base: tax.base,
          percent: tax.percent, banded: tax.banded, note: tax.note && (tax.note[current()] || tax.note.en), suggested: tax.suggested, debit: tax.cfg.expenseAccount, credit: tax.cfg.liabilityAccount } });
    }

    const vat = await yearEnd.vatState(companyId, jurisdiction, period);
    if (vat && (vat.lines.length || vat.total || company.vat_registered === true || String(company.vat_registered || '').toUpperCase() === 'TRUE')) {
      const v = { amount: money(Math.abs(vat.total)), account: vat.total > 0 ? vat.cfg.receivableAccount : vat.cfg.payableAccount };
      // Many settle December's VAT when they file it: a locked year isn't reopened for that.
      const open = vat.lines.length > 0 && !locked;
      add('vat_moved', t('VAT moved to one account'), !open,
        vat.later ? t('Moved in a later voucher')
          : vat.lines.length && locked ? t('Left on the VAT accounts when the year was locked')
          : open ? (vat.total > 0 ? t('{amount} to get back, to move to account {account}', v) : vat.total < 0 ? t('{amount} to pay, to move to account {account}', v) : t('The VAT accounts even out, but are not empty'))
          : vat.total > 0 ? t('{amount} to get back, on account {account}', v) : vat.total < 0 ? t('{amount} to pay, on account {account}', v)
          : t('Nothing left on the VAT accounts'),
        { beforeLock: true, action: open ? { key: 'move_vat', label: t('Move the VAT'), periodId: pid } : null });
    }

    // Closed = a closing entry exists AND it matches the year's result. An
    // entry added afterwards leaves a remainder, posted by closing again.
    if (closing.required === true && closing.closingAccount) {
      const st = (await query(
        `SELECT COUNT(*) FILTER (WHERE je.account_code = @acct) AS n,
                COALESCE(SUM(je.credit_home - je.debit_home) FILTER (WHERE a.account_type IN ('Revenue', 'Expense', 'Cost of Sales') OR je.account_code = @acct), 0) AS remainder,
                COUNT(*) FILTER (WHERE a.account_type IN ('Revenue', 'Expense', 'Cost of Sales')) AS pl
         FROM journal_entries je JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
         WHERE je.company_id = @companyId AND je.date BETWEEN @s AND @e`, { companyId, s, e, acct: closing.closingAccount }))[0];
      const has = Number(st.n) > 0, remainder = Math.round(Number(st.remainder || 0) * 100) / 100;
      const closed = Math.abs(remainder) < 0.01 && (has || Number(st.pl) === 0);
      add('year_closed', t('Year closed'), closed,
        closed ? (has ? t('The closing entry matches the result') : t('No income or costs to close'))
          : has ? t('The result changed after closing: {amount} left to close', { amount: money(remainder) }) : t('Not closed yet'),
        { beforeLock: true, action: closed ? null : { key: 'close_year', label: has ? t('Close the remainder') : t('Close the year'), periodId: pid } });
    }

    // Nothing can be booked in a locked year: the way on is to unlock it.
    const steps = items.filter((i) => i.beforeLock);
    const left = steps.filter((i) => !i.pass).length;
    if (locked) for (const i of steps) if (!i.pass) i.action = { key: 'unlock_year', label: t('Unlock the year'), periodId: pid };
    add('year_locked', t('Year locked'), locked,
      locked ? (left ? t('Locked, but not everything above is done') : t('Nothing more can be booked in it'))
        : left ? t('Finish the steps above first') : t('Everything above is done'),
      { action: !locked && !left ? { key: 'lock_year', label: t('Lock the year'), periodId: pid } : null });
  }

  // The next year, from two months before this one ends: nothing can be booked
  // in a year that isn't there.
  if (isYear && today >= addMonths(e, -2)) {
    const from = addDays(e, 1);
    const next = periods.find((p) => p.start_date <= from && p.end_date >= from);
    const suggestion = next ? null : yearEnd.nextPeriodAfter([period]);
    add('next_year', t('Next year added'), !!next,
      next ? next.period_name : t('Nothing can be booked from {date} until it is added', { date: from }),
      { action: next ? null : { key: 'add_year', label: t('Add it'), ...suggestion } });
  }

  if (yearEnded) {
    for (const item of pack.closeChecklist || []) if ((item.when || 'after_close') === 'after_close') await packItem(item);
  }

  // A step that is done: its voucher, one click away.
  const steps = { result_moved: 'period_result', fx_revalued: 'fx_revaluation', tax_booked: 'period_tax', vat_moved: 'period_vat' };
  const booked = new Map((await query(
    `SELECT CASE WHEN account_code = @acct THEN 'closing' ELSE source END AS what, arg_max(batch_id, created_at) AS batch FROM journal_entries
     WHERE company_id = @companyId AND date BETWEEN @s AND @e AND reversed_by IS NULL AND reverses IS NULL
       AND (account_code = @acct OR source IN ('period_result', 'fx_revaluation', 'period_tax', 'period_vat')) GROUP BY 1`,
    { companyId, s, e, acct: closing.closingAccount || '' })).map((r) => [r.what, r.batch]));
  for (const i of items) {
    const batch = i.pass && !i.action && booked.get(i.id === 'year_closed' ? 'closing' : steps[i.id]);
    if (batch) i.action = link(t('Show voucher'), '/journal/voucher?batch=' + encodeURIComponent(batch));
  }

  return { period_id: pid, start_date: s, end_date: e, locked, ended, items };
}

module.exports = { handlePeriodsService, listReminders };
