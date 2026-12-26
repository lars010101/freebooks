'use strict';
const { t, te } = require('./i18n');   // #333: steps in the person's language
/**
 * freeBooks — Getting started (#330, 2026-12-11).
 *
 * The checklist a new company sees on the Inbox until it is done. Every step
 * is worked out from the company's own data, so it ticks itself off — there
 * is nothing to mark by hand except "skip" on a step that doesn't apply (a
 * brand-new business has no books to bring in; AI is optional) and "hide"
 * for the whole list.
 *
 *   company    always done (the wizard made it) — shows where you are
 *   books      an import (SIE etc., any *_import source) or an opening-
 *              balance voucher (/:company/start), or a year-end close
 *   bank       a bank/cash account (cf_category 'Cash') with entries
 *   ai         an AI connection (llm_endpoint_url)
 *   statement  a bank statement uploaded (or imported lines)
 *   approved   a suggestion approved in the Inbox
 *
 * Stored in settings 'onboarding' as JSON { skipped: [...], hidden: bool,
 * done: bool }. Once every step is done or skipped, done is stored, so the
 * list doesn't come back if something later changes (an AI connection
 * removed, say).
 */
const { query, exec, bulkInsert } = require('./db');

const STEP_IDS = ['company', 'books', 'bank', 'ai', 'statement', 'approved'];
const SKIPPABLE = new Set(['books', 'bank', 'ai', 'statement', 'approved']);

async function readState(companyId) {
  const r = await query(`SELECT value FROM settings WHERE company_id = @cid AND key = 'onboarding' LIMIT 1`, { cid: companyId });
  try { return Object.assign({ skipped: [], hidden: false, done: false }, JSON.parse((r[0] && r[0].value) || '{}')); }
  catch (e) { return { skipped: [], hidden: false, done: false }; }
}

async function writeState(companyId, state) {
  const now = new Date().toISOString();
  await exec(`DELETE FROM settings WHERE company_id = @cid AND key = 'onboarding'`, { cid: companyId });
  await bulkInsert('settings', [{ company_id: companyId, key: 'onboarding', value: JSON.stringify(state), updated_at: now }]);
}

const one = async (sql, cid) => { const r = await query(sql, { cid }); return !!(r[0] && Number(r[0].n) > 0); };

async function onboardingStatus(companyId) {
  const state = await readState(companyId);
  const c = encodeURIComponent(companyId);

  const books = await one(`SELECT count(*) AS n FROM journal_entries WHERE company_id = @cid
    AND ("source" LIKE '%import' OR "source" = 'period_close' OR description IN ('Opening balance', 'Opening balances'))`, companyId);
  const cash = await query(`SELECT account_code, account_name FROM accounts WHERE company_id = @cid AND cf_category = 'Cash' AND is_active = true
    QUALIFY ROW_NUMBER() OVER (PARTITION BY account_code ORDER BY created_at DESC) = 1 ORDER BY account_code`, { cid: companyId });
  const bank = await one(`SELECT count(*) AS n FROM journal_entries je JOIN accounts a ON a.company_id = je.company_id AND a.account_code = je.account_code
    WHERE je.company_id = @cid AND a.cf_category = 'Cash'`, companyId);
  const ai = await one(`SELECT count(*) AS n FROM settings WHERE company_id = @cid AND key = 'llm_endpoint_url' AND COALESCE(value, '') <> ''`, companyId);
  const statement = await one(`SELECT (SELECT count(*) FROM attachments WHERE company_id = @cid AND entity_type = 'bank_statement')
    + (SELECT count(*) FROM journal_entries WHERE company_id = @cid AND "source" IN ('csv_import', 'bank_import')) AS n`, companyId);
  const approved = await one(`SELECT (SELECT count(*) FROM journal_entries WHERE company_id = @cid AND "source" = 'proposal')
    + (SELECT count(*) FROM journal_proposals WHERE company_id = @cid AND status = 'approved') AS n`, companyId);

  const steps = [
    { id: 'company', title: t('Create the company'), done: true, hint: '', href: '', go: '' },
    { id: 'books', title: t('Bring in your books'), done: books,
      hint: t('Moving from another program: import its export file. Starting fresh: enter opening balances. A brand-new business can skip this.'),
      href: `/${c}/start`, go: t('Get your books in') },
    { id: 'bank', title: t('Set up your bank accounts'), done: bank,
      hint: [cash.length ? t('Bank and cash accounts in your chart: {codes}.', { codes: cash.map((x) => x.account_code).join(', ') }) : '',
        t('Make them match your real accounts, one per bank account or currency (cash-flow category Cash). Ticks off once one has a balance or entries.')].filter(Boolean).join(' '),
      href: `/${c}/accounting?tab=coa`, go: t('Chart of accounts') },
    { id: 'ai', title: t('Connect an AI service'), done: ai,
      hint: t('Reads PDF statements, receipts and bills, and suggests bookings. Optional: CSV statements and hand entry work without it.'),
      href: `/${c}/settings?tab=ai`, go: t('Choose a provider') },
    { id: 'statement', title: t('Upload your first bank statement'), done: statement,
      hint: t('A CSV or PDF file from your bank (+ → Upload document, or press n on the Inbox).'),
      href: `/${c}/inbox?upload=1`, go: t('Upload') },
    { id: 'approved', title: t('Approve your first suggestions'), done: approved,
      hint: t('Check the proposed bookings in the Transactions tab below and approve them (y), or select several and approve together.'),
      href: '', go: '' },
  ];
  for (const s of steps) s.skipped = !s.done && state.skipped.includes(s.id);
  const remaining = steps.filter((s) => !s.done && !s.skipped).length;
  if (!remaining && !state.done) { state.done = true; await writeState(companyId, state); }
  return {
    steps, remaining,
    doneCount: steps.filter((s) => s.done).length,
    show: !state.hidden && !state.done && remaining > 0,
  };
}

async function handleOnboarding(ctx, action) {
  const { companyId, body } = ctx;
  if (action === 'onboarding.status') return onboardingStatus(companyId);
  if (action === 'onboarding.set') {
    const state = await readState(companyId);
    if (body.hidden != null) state.hidden = !!body.hidden;
    if (body.skip != null || body.unskip != null) {
      const id = String(body.skip != null ? body.skip : body.unskip);
      if (!SKIPPABLE.has(id)) throw Object.assign(te('Unknown or required step: {id}', { id }), { code: 'INVALID_INPUT' });
      state.skipped = state.skipped.filter((x) => x !== id);
      if (body.skip != null) state.skipped.push(id);
    }
    if (body.hidden === false) state.done = false; // "show Getting started" again
    await writeState(companyId, state);
    return onboardingStatus(companyId);
  }
  throw Object.assign(te('Unknown action: {action}', { action }), { code: 'INVALID_INPUT' });
}

module.exports = { onboardingStatus, handleOnboarding, STEP_IDS };
