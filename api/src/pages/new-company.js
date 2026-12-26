'use strict';
/**
 * freeBooks — New company (/setup/new-company): three short steps on one card
 * (2026-12-24; was one long form, #328).
 *
 *   1 Company        — name, country (= jurisdiction pack), organisation
 *                      number; Advanced: company ID, currency
 *   2 Year and VAT   — first fiscal year, VAT (no preselected answer), booking
 *                      method and reporting standard where the pack has a choice
 *   3 How are you starting? — import, opening balances, or empty; with a
 *                      summary of what will be created. Only here is anything
 *                      saved, in one all-or-nothing call (setup.add_company
 *                      with firstPeriod).
 *
 * Two ways in: the first launch (no company yet: a welcome, no top bar) and
 * the company switcher (?from=<company>: that company's top bar, and Cancel
 * goes back to it).
 *
 * Everything a jurisdiction decides — currency, VAT name and periods,
 * methods, standards and what they mean, the tax-ID format and example, the
 * longest fiscal year, the import format, "preview" — comes from the packs
 * (jurisdiction-packs.js listPacks); nothing is written in here.
 *
 * Messages under a field have their line reserved, so one appearing as a
 * field loses focus can't move the button being clicked out from under the
 * pointer (that lost clicks on the VAT question).
 */
const { t, current: currentLang } = require('../i18n');   // #333
const { commonStyle, navBar, layoutEnd } = require('./common');
const { listPacks } = require('../jurisdiction-packs');
const { lastDayOfYear } = require('../setup');
const { query } = require('../db');

async function handleNewCompanyPage(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  let ids = [];
  try { ids = (await query(`SELECT DISTINCT company_id FROM companies`, {})).map((r) => r.company_id); } catch (e) { ids = []; }
  // Only an existing company's ID is ever used from the address.
  const from = ids.find((id) => id === req.query.from) || null;
  res.send(buildNewCompanyPage(listPacks(), ids, from));
}

const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

function buildNewCompanyPage(packs, existingIds, from) {
  const thisYear = new Date().getFullYear();
  const first = existingIds.length === 0;
  const title = first ? t('Welcome to freeBooks') : t('New company');
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — freeBooks</title>
${commonStyle()}
<style>
  .nc-page { display:flex; justify-content:center; padding:36px 16px; }
  .nc-card { width:100%; max-width:560px; background:var(--surface); color:var(--text); border:1px solid var(--border); border-radius:6px; padding:24px; }
  .nc-card h1 { font-size:1.25rem; font-weight:700; }
  .nc-sub { color:var(--text-muted); font-size:0.8125rem; line-height:1.5; margin-top:4px; }
  .nc-steps { display:flex; gap:8px; list-style:none; margin:16px 0 24px; }
  .nc-steps li { flex:1; border-top:3px solid var(--border); padding-top:6px; font-size:0.75rem; color:var(--text-muted); }
  .nc-steps li.done { border-top-color:var(--accent); }
  .nc-steps li.now { border-top-color:var(--accent); color:var(--text); font-weight:600; }
  .nc-row { display:flex; flex-direction:column; gap:4px; }
  .nc-card div.nc-row.fb-form-row-focus { background:none; }
  .nc-row > label, .nc-row > .lbl { font-weight:600; font-size:0.8125rem; }
  .nc-row small { color:var(--text-muted); font-weight:400; font-size:0.75rem; }
  .nc-row input, .nc-row select { width:100%; height:36px; padding:0 12px; border:1px solid var(--border); border-radius:4px; font-size:0.875rem; font-family:inherit; background:var(--surface); color:var(--text); }
  .nc-row input[aria-invalid="true"], .nc-row select[aria-invalid="true"] { border-color:var(--danger); }
  /* One reserved line under every field: see the note at the top. */
  .nc-msg { min-height:20px; line-height:16px; padding-bottom:4px; font-size:0.75rem; color:var(--text-muted); }
  .nc-msg.err { color:var(--danger); }
  .nc-pair { display:grid; grid-template-columns:1fr 1fr; gap:4px 12px; }
  .nc-choices { display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:8px; }
  .nc-choices.stack { grid-template-columns:1fr; }
  .nc-choice { position:relative; text-align:left; padding:8px 12px 8px 36px; border:1px solid var(--border); border-radius:4px; background:var(--surface); color:var(--text); font-family:inherit; font-size:0.8125rem; line-height:1.5; cursor:pointer; }
  /* A radio mark: these boxes are answers to one question, not fields. */
  .nc-choice::before { content:''; position:absolute; left:12px; top:11px; width:14px; height:14px; border:1px solid var(--text-muted); border-radius:50%; background:var(--surface); }
  .nc-choice[aria-checked="true"]::before { border:4px solid var(--accent); }
  .nc-choice b { font-weight:600; }
  .nc-choice small { display:block; }
  .nc-choice:hover { border-color:var(--text-muted); }
  .nc-choice[aria-checked="true"] { border-color:var(--accent); box-shadow:inset 0 0 0 1px var(--accent); background:var(--dd-active); }
  .nc-link { align-self:flex-start; background:none; border:none; padding:4px 0; color:var(--text-muted); font-family:inherit; font-size:0.8125rem; cursor:pointer; }
  .nc-link:hover { color:var(--text); }
  .nc-sum { display:grid; grid-template-columns:minmax(120px, auto) 1fr; gap:4px 16px; padding:12px; border:1px solid var(--border); border-radius:4px; background:var(--bg); font-size:0.8125rem; }
  .nc-sum dt { color:var(--text-muted); }
  .nc-sum dd { overflow-wrap:anywhere; }
  .nc-foot { display:flex; flex-direction:row; justify-content:space-between; gap:12px; margin-top:12px; }
  .nc-foot .btn-sm, .nc-foot .btn-primary { height:36px; padding:0 24px; font-family:inherit; }
  .nc-foot .btn-primary { margin-left:auto; }
  @media (max-width:520px) { .nc-card { padding:16px; } .nc-msg { min-height:36px; } .nc-choices { grid-template-columns:1fr; } }
</style>
${from ? '' : `<script>try { var nt = localStorage.getItem('fb-theme'); if (nt) document.documentElement.setAttribute('data-theme', nt); } catch (e) {}</script>`}
</head>
<body>${from ? navBar(from, 'new-company') : ''}
<div class="nc-page"><div class="nc-card">
  <h1>${title}</h1>
  <p class="nc-sub">${first ? t('Let’s set up your company. It takes about a minute, and most of it can be changed later in Settings.') : t('Most of it can be changed later in Settings.')}</p>
  <ol class="nc-steps">
    <li data-for="1">${t('Company')}</li>
    <li data-for="2">${t('Year and VAT')}</li>
    <li data-for="3">${t('How are you starting?')}</li>
  </ol>

  <section class="nc-step" data-step="1">
    <div class="nc-row"><label for="nc-name">${t('Company name')}</label><input type="text" id="nc-name" autocomplete="off" maxlength="120" aria-describedby="nc-name-msg"><div class="nc-msg" id="nc-name-msg" role="alert"></div></div>
    <div class="nc-row"><label for="nc-country">${t('Country')}</label><select id="nc-country"></select><div class="nc-msg"></div></div>
    <div class="nc-row"><label for="nc-taxid"><span id="nc-taxid-label"></span> <small>${t('optional')}</small></label><input type="text" id="nc-taxid" autocomplete="off" maxlength="20" aria-describedby="nc-taxid-msg"><div class="nc-msg" id="nc-taxid-msg" role="status"></div></div>
    <div class="nc-row"><button type="button" class="nc-link" id="nc-adv-btn" aria-expanded="false" aria-controls="nc-adv">▸ ${t('Advanced')}</button></div>
    <div id="nc-adv" hidden>
      <div class="nc-row"><label for="nc-id">${t('Company ID')} <small>${t('used in links; made from the name')}</small></label><input type="text" id="nc-id" autocomplete="off" maxlength="40" aria-describedby="nc-id-msg"><div class="nc-msg" id="nc-id-msg" role="alert"></div></div>
      <div class="nc-row"><label for="nc-currency">${t('Currency')}</label><input type="text" id="nc-currency" maxlength="3" autocomplete="off" style="max-width:100px;text-transform:uppercase" aria-describedby="nc-currency-msg"><div class="nc-msg" id="nc-currency-msg" role="alert"></div></div>
    </div>
  </section>

  <section class="nc-step" data-step="2" hidden>
    <div class="nc-row">
      <span class="lbl">${t('First fiscal year')} <small>${t('usually 12 months; a first year may be shorter or longer')}</small></span>
      <div class="nc-pair">
        <label for="nc-fy-start"><small>${t('Starts')}</small></label><label for="nc-fy-end"><small>${t('Ends')}</small></label>
        <input type="date" id="nc-fy-start" value="${thisYear}-01-01" aria-describedby="nc-fy-msg"><input type="date" id="nc-fy-end" value="${thisYear}-12-31" aria-describedby="nc-fy-msg">
      </div>
      <div class="nc-msg" id="nc-fy-msg" role="alert"></div>
    </div>
    <div class="nc-row"><label for="nc-vat" id="nc-vat-q"></label><select id="nc-vat" aria-describedby="nc-vat-msg"></select><div class="nc-msg" id="nc-vat-msg" role="alert"></div></div>
    <div class="nc-row" id="nc-method-row"><span class="lbl" id="nc-method-q">${t('When are bills and invoices booked?')}</span>
      <div class="nc-choices" role="radiogroup" aria-labelledby="nc-method-q" data-choice="method">
        <button type="button" class="nc-choice" role="radio" data-value="accrual"><b>${t('Invoice method')}</b><small>${t('when an invoice is issued or a bill arrives')}</small></button>
        <button type="button" class="nc-choice" role="radio" data-value="cash"><b>${t('Cash method')}</b><small>${t('when it is paid; open ones at year end')}</small></button>
      </div><div class="nc-msg"></div></div>
    <div class="nc-row" id="nc-standard-row"><span class="lbl" id="nc-standard-q">${t('Reporting standard')}</span>
      <div class="nc-choices" role="radiogroup" aria-labelledby="nc-standard-q" data-choice="standard" id="nc-standard"></div><div class="nc-msg"></div></div>
  </section>

  <section class="nc-step" data-step="3" hidden>
    <div class="nc-row"><span class="lbl" id="nc-start-q">${t('How are you starting?')}</span>
      <div class="nc-choices stack" role="radiogroup" aria-labelledby="nc-start-q" data-choice="start">
        <button type="button" class="nc-choice" role="radio" data-value="import" id="nc-start-import"><b>${t('Moving from another program')}</b><small id="nc-start-import-note"></small></button>
        <button type="button" class="nc-choice" role="radio" data-value="balances"><b>${t('Enter opening balances')}</b><small>${t('What the company owns and owes on its first day, such as the bank balance and share capital.')}</small></button>
        <button type="button" class="nc-choice" role="radio" data-value="empty"><b>${t('Start empty')}</b><small>${t('A brand-new company, or if you’d rather decide later.')}</small></button>
      </div><div class="nc-msg" id="nc-start-msg" role="alert"></div></div>
    <div class="nc-row"><span class="lbl">${t('This will be created')}</span><dl class="nc-sum" id="nc-sum"></dl><div class="nc-msg" id="nc-save-msg" role="alert"></div></div>
  </section>

  <div class="nc-row nc-foot">
    <button type="button" class="btn-sm" id="btn-back"></button>
    <button type="button" class="btn-primary" id="btn-next"></button>
  </div>
</div></div>
<script>
var PACKS = ${json(packs)};
var EXISTING_IDS = ${json(existingIds)};
var CANCEL_TO = ${json(first ? null : '/' + (from || ''))};
var VAT_PERIOD_LABELS = { monthly: fbT('Monthly'), quarterly: fbT('Quarterly'), annual: fbT('Once a year') };
var VAT_YES_LABELS = { monthly: fbT('Yes, reported monthly'), quarterly: fbT('Yes, reported quarterly'), annual: fbT('Yes, reported once a year') };
var step = 1, saving = false, idEdited = false, endEdited = false;
var picked = { vat: '', vatPeriod: '', method: '', standard: '', start: '' };
function $(id) { return document.getElementById(id); }
function pack() { var c = $('nc-country').value; return PACKS.filter(function (p) { return p.code === c; })[0] || PACKS[0]; }
function vatWord() { return fbT(pack().vatLabel + ' #in a sentence'); }

// ── Messages: under the field they are about; gone once it is changed ─────
function say(field, text, isErr) {
  var m = $('nc-' + field + '-msg'); m.textContent = text || ''; m.classList.toggle('err', !!isErr);
  var el = $('nc-' + field);
  if (el && (el.tagName === 'INPUT' || el.tagName === 'SELECT')) { if (isErr) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid'); }
}

// ── Choices: buttons, so the form's keys (Enter, Space, h/l) work on them ─
function pick(name, value) {
  picked[name] = value;
  document.querySelectorAll('[data-choice="' + name + '"] .nc-choice').forEach(function (b) { b.setAttribute('aria-checked', String(b.dataset.value === value)); });
  if ($('nc-' + name + '-msg')) say(name, '');
}
function choiceButtons(box, items) {
  box.innerHTML = items.map(function (i) {
    return '<button type="button" class="nc-choice" role="radio" data-value="' + esc(i.value) + '">' + (i.note ? '<b>' + esc(i.label) + '</b><small>' + esc(i.note) + '</small>' : esc(i.label)) + '</button>';
  }).join('');
}
document.querySelector('.nc-card').addEventListener('click', function (e) {
  var b = e.target.closest('.nc-choice'); if (!b) return;
  pick(b.closest('[data-choice]').dataset.choice, b.dataset.value);
  ncForm.refresh();
});

// Country list from the packs (a preview pack says so); the first
// non-preview pack is the default.
var DEFAULT_PACK = (PACKS.filter(function (p) { return !p.preview; })[0] || PACKS[0] || {}).code;
$('nc-country').innerHTML = PACKS.map(function (p) {
  return '<option value="' + esc(p.code) + '"' + (p.code === DEFAULT_PACK ? ' selected' : '') + '>' + esc(fbT(p.name)) + (p.preview ? ' (' + esc(fbT('preview')) + ')' : '') + '</option>';
}).join('');

function applyPack() {
  var p = pack(); if (!p) return;
  $('nc-currency').value = p.currency; say('currency', '');
  $('nc-taxid').placeholder = p.taxIdExample ? fbT('e.g. {example}', { example: p.taxIdExample }) : '';
  $('nc-taxid-label').textContent = fbT(p.taxIdLabel);
  $('nc-vat-q').textContent = fbT('Is the company registered for {vat}?', { vat: vatWord() });
  // One question: registered or not, and how often. Nothing is preselected,
  // as a wrong answer is easy to miss.
  $('nc-vat').innerHTML = '<option value="" disabled selected>' + esc(fbT('Choose…')) + '</option><option value="no">' + esc(fbT('No')) + '</option>'
    + p.vatPeriods.map(function (v) { return '<option value="' + esc(v) + '">' + esc(VAT_YES_LABELS[v] || fbT('Yes') + ' (' + v + ')') + '</option>'; }).join('');
  picked.vat = picked.vatPeriod = ''; say('vat', '');
  choiceButtons($('nc-standard'), p.reportingStandards.map(function (s) { return { value: s, label: s, note: p.reportingStandardNotes[s] ? fbT(p.reportingStandardNotes[s]) : '' }; }));
  // A question shows only where the pack offers a choice.
  $('nc-method-row').hidden = p.accountingMethods.length < 2;
  $('nc-standard-row').hidden = p.reportingStandards.length < 2;
  pick('method', p.defaultAccountingMethod);
  pick('standard', p.defaultReportingStandard);
  $('nc-start-import').hidden = !p.bookImport;
  if (p.bookImport) $('nc-start-import-note').textContent = p.bookImport.programs
    ? fbT('Import a {format} file ({programs}). You check it before anything is saved.', { format: p.bookImport.formatName, programs: p.bookImport.programs })
    : fbT('Import a {format} file. You check it before anything is saved.', { format: p.bookImport.formatName });
  pick('start', '');
  checkTaxId();
  deriveId();
}

// Company ID from the name: lowercase ASCII, underscores, the country code; unique.
function slug(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
    .replace(/\\b(ab|aktiebolag|pte|ltd|limited|inc|hb|kb)\\b/g, ' ').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28);
}
function deriveId() {
  if (idEdited) return;
  // A name with no Latin letters or digits still gets an ID.
  var base = slug($('nc-name').value) || ($('nc-name').value.trim() ? 'company' : '');
  if (!base) { $('nc-id').value = ''; return; }
  var id = base + '_' + pack().code.toLowerCase(), n = 2;
  while (EXISTING_IDS.indexOf(id) >= 0) id = base + '_' + pack().code.toLowerCase() + '_' + (n++);
  $('nc-id').value = id; say('id', '');
}
// The tax ID: the pack's format, and its optional rewrite into the usual
// form (SE: 5566778899 → 556677-8899) — no jurisdiction's rules in here.
function checkTaxId() {
  var p = pack(), el = $('nc-taxid'), v = el.value.trim();
  if (p.taxIdRewrite && p.taxIdRewrite.from) {
    var compact = v.replace(/[\\s-]/g, '');
    var rx = new RegExp(p.taxIdRewrite.from);
    if (rx.test(compact)) { v = compact.replace(rx, p.taxIdRewrite.to); el.value = v; }
  }
  say('taxid', v && p.taxIdFormat && !new RegExp(p.taxIdFormat).test(v) ? (p.taxIdExample ? fbT('Unusual format (expected e.g. {example}). You can still continue.', { example: p.taxIdExample }) : fbT('Unusual format. You can still continue.')) : '');
}

// ── First fiscal year ─────────────────────────────────────────────────────
${lastDayOfYear.toString()}
var isoDate = function (s) { return /^\\d{4}-\\d{2}-\\d{2}$/.test(s); };
// Ends 12 months after it starts, unless edited.
function syncEnd() {
  var s = $('nc-fy-start').value;
  if (!endEdited && isoDate(s)) $('nc-fy-end').value = lastDayOfYear(s, 12);
}
function fyProblem() {
  var s = $('nc-fy-start').value, e = $('nc-fy-end').value, months = pack().maxFiscalYearMonths;
  if (!isoDate(s) || !isoDate(e) || e < s) return fbT('Check the first fiscal year: it must end after it starts.');
  if (months && e > lastDayOfYear(s, months)) return fbT('A fiscal year can be at most {months} months long.', { months: months });
  return '';
}

$('nc-country').addEventListener('change', applyPack);
$('nc-name').addEventListener('input', function () { say('name', ''); deriveId(); });
$('nc-id').addEventListener('input', function () { idEdited = !!$('nc-id').value; say('id', ''); });
$('nc-currency').addEventListener('input', function () { say('currency', ''); });
$('nc-taxid').addEventListener('change', checkTaxId);
$('nc-vat').addEventListener('change', function () {
  var v = $('nc-vat').value;
  picked.vat = v === '' ? '' : v === 'no' ? 'no' : 'yes';
  picked.vatPeriod = picked.vat === 'yes' ? v : '';
  say('vat', '');
});
$('nc-fy-start').addEventListener('change', function () { syncEnd(); say('fy', ''); });
$('nc-fy-end').addEventListener('change', function () { endEdited = true; say('fy', ''); });
function showAdvanced(open) {
  $('nc-adv').hidden = !open;
  $('nc-adv-btn').setAttribute('aria-expanded', String(open));
  $('nc-adv-btn').textContent = (open ? '▾ ' : '▸ ') + fbT('Advanced');
}
$('nc-adv-btn').addEventListener('click', function () { showAdvanced($('nc-adv').hidden); });

// ── Steps ─────────────────────────────────────────────────────────────────
// What stops step n: [field, message, the element to go to], or null.
function problem(n) {
  var id = $('nc-id').value.trim();
  if (n === 1) {
    if (!$('nc-name').value.trim()) return ['name', fbT('Enter the company name.'), $('nc-name')];
    if (!/^[a-z0-9_]+$/.test(id)) return ['id', fbT('Only a–z, 0–9 and _.'), $('nc-id')];
    if (EXISTING_IDS.indexOf(id) >= 0) return ['id', fbT('A company with this ID already exists.'), $('nc-id')];
    if (!/^[A-Za-z]{3}$/.test($('nc-currency').value.trim())) return ['currency', fbT('Three letters, e.g. {example}.', { example: pack().currency }), $('nc-currency')];
  }
  if (n === 2) {
    var fy = fyProblem();
    if (fy) return ['fy', fy, $('nc-fy-end')];
    if (!picked.vat) return ['vat', fbT('Choose an answer.'), $('nc-vat')];
  }
  if (n === 3 && !picked.start) return ['start', fbT('Choose how you are starting.'), document.querySelector('[data-choice="start"] .nc-choice:not([hidden])')];
  return null;
}
function renderSummary() {
  var p = pack(), tax = $('nc-taxid').value.trim(), rows = [
    [fbT('Company'), $('nc-name').value.trim() + (tax ? ' (' + tax + ')' : '')],
    [fbT('First fiscal year'), FB.util.fmtDate($('nc-fy-start').value) + ' – ' + FB.util.fmtDate($('nc-fy-end').value)],
    [fbT(p.vatLabel), picked.vat === 'yes' ? fbT('Registered') + ', ' + (VAT_PERIOD_LABELS[picked.vatPeriod] || picked.vatPeriod).toLowerCase() : fbT('Not registered')],
  ];
  if (p.accountingMethods.length > 1) rows.push([fbT('Bills and invoices'), picked.method === 'cash' ? fbT('Cash method') : fbT('Invoice method')]);
  if (p.reportingStandards.length > 1) rows.push([fbT('Reporting standard'), picked.standard]);
  rows.push([fbT('Chart of accounts'), [p.coaName, $('nc-currency').value.trim().toUpperCase()].filter(Boolean).join(', ')]);
  $('nc-sum').innerHTML = rows.map(function (r) { return '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd>'; }).join('');
}
function show(n) {
  step = n;
  document.querySelectorAll('.nc-step').forEach(function (s) { s.hidden = Number(s.dataset.step) !== n; });
  document.querySelectorAll('.nc-steps li').forEach(function (li) {
    var k = Number(li.dataset.for);
    li.className = k < n ? 'done' : k === n ? 'now' : '';
    if (k === n) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
  $('btn-back').textContent = n === 1 ? fbT('Cancel') : fbT('Back');
  $('btn-back').hidden = n === 1 && !CANCEL_TO;
  $('btn-next').textContent = n === 3 ? fbT('Create company') : fbT('Next');
  if (n === 3) { say('save', ''); renderSummary(); }
  if (window.ncForm) goTo(document.querySelector('.nc-step:not([hidden]) .nc-row').querySelector('input,.nc-choice:not([hidden])'), n === 1);
}
function stop(p) {
  if (p[0] === 'id' || p[0] === 'currency') showAdvanced(true);
  say(p[0], p[1], true);
  goTo(p[2], true);
}
function next() {
  if (saving) return;
  var p = problem(step);
  if (p) return stop(p);
  if (step < 3) return show(step + 1);
  createCompany();
}
function back() {
  if (saving) return;
  if (step > 1) return show(step - 1);
  if (CANCEL_TO) window.location.href = CANCEL_TO;   // asks first when something was typed
}
$('btn-next').addEventListener('click', next);
$('btn-back').addEventListener('click', back);

function createCompany() {
  var id = $('nc-id').value.trim(), p = pack();
  function fail(text) { saving = false; $('btn-next').disabled = $('btn-back').disabled = false; say('save', text || fbT('Could not create the company.'), true); }
  saving = true; $('btn-next').disabled = $('btn-back').disabled = true;
  say('save', fbT('Creating…'));
  fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'setup.add_company', companyId: id, firstPeriod: true, company: {
      company_id: id, company_name: $('nc-name').value.trim(), jurisdiction: p.code,
      currency: $('nc-currency').value.trim().toUpperCase(),
      tax_id: $('nc-taxid').value.trim(),
      reporting_standard: picked.standard, accounting_method: picked.method,
      vat_registered: picked.vat === 'yes',
      vat_frequency: picked.vat === 'yes' ? picked.vatPeriod : undefined,
      fy_start: $('nc-fy-start').value, fy_end: $('nc-fy-end').value,
    } }) })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      // common.js (with the top bar) turns the error object into its message
      if (!d || d.ok === false || d.error) return fail(d && d.error);
      created = true;
      window.location.href = '/' + id + (picked.start === 'empty' ? '' : '/start?how=' + picked.start);
    })
    .catch(function (err) { fail(err.message); });
}

// Leaving with something typed asks first; a top-bar jump becomes a full page
// load so the same question covers it.
var created = false;
function dirty() { return !created && !!($('nc-name').value.trim() || $('nc-taxid').value.trim()); }
window.onbeforeunload = function (e) { if (dirty()) { e.preventDefault(); e.returnValue = ''; return ''; } };
window.fbBeforeTabSwitch = function (url) { window.location.href = url; return false; };

// ── Keyboard (FB.form) ────────────────────────────────────────────────────
// j/k (or the arrows) go up and down everything on the step, h/l between
// answers side by side. Enter alone gets through the page: it takes a field
// or an answer and moves to the next question; Space only takes the answer.
var isStack = function (row) { return !!row.querySelector('.nc-choices.stack'); };
var ncForm = FB.form.create({
  formId: 'new-company',
  zones: [{ id: 'step',
    // Answers stacked on top of each other are a row each.
    rows: function () {
      var out = [];
      document.querySelectorAll('.nc-row').forEach(function (r) {
        if (r.offsetParent === null || !r.querySelector('input,select,button')) return;
        if (isStack(r)) r.querySelectorAll('.nc-choice').forEach(function (b) { if (b.offsetParent !== null) out.push(b); });
        else out.push(r);
      });
      return out;
    },
    cells: function (row) {
      if (row.tagName === 'BUTTON') return [row];
      return Array.prototype.slice.call(row.querySelectorAll('input,select,button')).filter(function (el) { return !el.disabled && el.offsetParent !== null; });
    } }],
  verbs: { write: { key: 'w', hint: 'next step', run: next }, quit: { hint: 'back', when: function () { return step > 1 || !!CANCEL_TO; }, run: back } },
  extraBindings: function (api) {
    var row = function (d) { return api.zoneRows(0)[api.cur().r + d]; };
    var updown = function (key, d) { return { key: key, mode: 'NORMAL', when: function () { return !FB.dropdown.isOpen() && !!row(d); }, run: function () { goTo(landing(row(d))); } }; };
    var choice = function () { var el = api.cellEl(); return el && el.classList.contains('nc-choice') ? el : null; };
    return [updown('j', 1), updown('k', -1), updown('ArrowDown', 1), updown('ArrowUp', -1),
      { key: 'G', mode: 'NORMAL', run: function () { goTo($('btn-next')); } },
      { key: 'Enter', mode: 'NORMAL', when: choice, run: function () { var el = choice(); el.click(); goTo(following(el)); } },
      { key: 'Enter', mode: 'INSERT', when: function (e) { return /^(INPUT|SELECT)$/.test(e.target.tagName) && e.target.id !== 'nc-fy-start' && !!e.target.closest('.nc-card') && !FB.dropdown.isOpen(); }, run: function (e) {
        var el = e.target, i = el.selectedIndex;
        if (el.tagName === 'SELECT') {
          api.exitEdit(); el.selectedIndex = i;   // leaving puts the old one back
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        goTo(following(el), true);
      } }];
  }
});
// Where the cursor lands on a row: the chosen answer, Next before Back.
function landing(row) {
  if (row.contains($('btn-next'))) return $('btn-next');
  return row.querySelector('.nc-choice[aria-checked="true"]') || ncForm.rowCells(0, row)[0];
}
// The next question after a field or answer; Advanced is not one.
function following(el) {
  var own = el.closest('.nc-row'), rows = ncForm.zoneRows(0), past = false;
  for (var r = 0; r < rows.length; r++) {
    var mine = own === rows[r] || own.contains(rows[r]);
    if (mine) past = true;
    else if (past && !rows[r].querySelector('.nc-link')) return landing(rows[r]);
  }
  return $('btn-next');
}
// Put the cursor on a field, ready to type; on a button, only the cursor. On
// a list or date too, unless coming from the field before with Enter.
function goTo(el, typing) {
  if (!el) return;
  if (ncForm.mode() === 'INSERT') ncForm.exitEdit();
  var rows = ncForm.zoneRows(0);
  for (var r = 0; r < rows.length; r++) {
    var c = ncForm.rowCells(0, rows[r]).indexOf(el);
    if (c >= 0) return ncForm.moveTo(0, r, c, el.tagName !== 'BUTTON' && !!typing);
  }
}
// Tab from a field onto a button: nothing to type there, so the keys work.
document.querySelector('.nc-card').addEventListener('focusin', function (e) {
  if (e.target.tagName === 'BUTTON') setTimeout(function () { if (document.activeElement === e.target && ncForm.mode() === 'INSERT') ncForm.exitEdit(); }, 0);
});
applyPack();
show(1);
</script>
${from ? layoutEnd() : ''}
</body>
</html>`;
}

module.exports = { handleNewCompanyPage };
