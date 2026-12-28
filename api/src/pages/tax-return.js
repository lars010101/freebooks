'use strict';
/**
 * freeBooks — the tax return to read through (/:company/tax-return?period=):
 * every row of the file with its name on the form, last year's amount beside
 * it, on a white sheet that the browser prints or saves as PDF. The tax
 * agency's own page shows only what there is to approve. Figures and names:
 * filings.js reviewOf, from the same numbers as the file.
 *
 * `p` prints, `a` shows the empty rows too, Esc goes back to Reminders. The
 * sheet sits in a shadow root, so the app's styles don't touch it.
 */
const { E, J } = require('../html');
const { t, current: currentLang } = require('../i18n');
const { commonStyle, navBar, layoutEnd } = require('./common');
const { reviewOf } = require('../filings');

const kr = (n) => (n == null ? '' : (n < 0 ? '−' : '') + String(Math.abs(n)).replace(/\B(?=(\d{3})+$)/g, '\u00a0'));
const amount = (v) => (typeof v === 'number' ? kr(v) : E(v));

function sheet(r) {
  const last = !!r.before, cols = last ? 5 : 4;
  const part = (p) => {
    let heading = null;
    const filled = p.rows.some((x) => x.value != null || x.last != null);
    // A heading shows with the first row under it that shows.
    const groups = [];
    for (const x of p.rows) { if (!groups.length || x.heading !== heading) groups.push({ heading: x.heading, rows: [] }); heading = x.heading; groups[groups.length - 1].rows.push(x); }
    const empty = (x) => x.value == null && x.last == null;
    return `<section><h2>${E(p.code)} <span>${E(p.title)}</span></h2>${filled ? '' : `<p class="none">${t('Nothing on this part.')}</p>`}
<table${filled ? '' : ' class="empty"'}><thead><tr><th>${t('Row')}</th><th></th><th></th><th class="n">${E(r.period.period_name)}</th>${last ? `<th class="n">${E(r.before.period_name)}</th>` : ''}</tr></thead>
${groups.map((g) => `<tbody${g.rows.every(empty) ? ' class="empty"' : ''}>${g.heading ? `<tr class="h"><td colspan="${cols}">${E(g.heading)}</td></tr>` : ''}
${g.rows.map((x) => `<tr data-code="${E(x.code)}"${empty(x) ? ' class="empty"' : ''}><td class="r">${E(x.row)}</td><td>${E(x.name)}</td><td class="s">${x.sign}</td><td class="n">${amount(x.value)}</td>${last ? `<td class="n l">${amount(x.last)}</td>` : ''}</tr>`).join('\n')}</tbody>`).join('\n')}
</table></section>`;
  };
  const off = (s) => (s.against == null || s.total === s.against ? '' : `<br><small>${t('{amount} from {total}: each row is rounded to whole kronor.', { amount: kr(Math.abs(s.total - s.against)), total: kr(s.against) })}</small>`);
  return `<style>
:host { color:#111; font:9.5pt/1.35 "Liberation Sans",Arial,Helvetica,sans-serif; }
.a4 { padding:14mm 14mm 12mm; }
h1 { font-size:15pt; margin:0 0 2mm; } h2 { font-size:12pt; margin:7mm 0 1.5mm; } h2 span { font-weight:400; }
.who { display:flex; justify-content:space-between; gap:8mm; } .copy { color:#a00; font-weight:700; }
table { border-collapse:collapse; width:100%; } th { text-align:left; font-size:8pt; color:#444; border-bottom:1px solid #111; }
td, th { padding:1mm 1.5mm; vertical-align:top; } tr { break-inside:avoid; } tbody tr + tr td { border-top:1px solid #ddd; }
.h td { font-weight:700; padding-top:3mm; border-top:0 !important; break-after:avoid; } .r { width:13mm; white-space:nowrap; } .s { width:5mm; text-align:center; }
.n { width:27mm; text-align:right; white-space:nowrap; } .l { color:#555; } .none, .note { color:#444; } .warn { border:1px solid #a00; padding:2mm 3mm; }
.empty { display:none; } :host(.all) .empty { display:revert; } :host(.all) .none { display:none; }
</style><div class="a4">
<h1>${t('Tax return {name} {period}', { name: 'INK2', period: E(r.period.period_name) })}</h1>
<div class="who"><div><b>${E(r.company.company_name)}</b><br>${E(r.company.tax_id || '')}</div><div>${E(r.period.start_date)} – ${E(r.period.end_date)}<br>${t('Form {code}', { code: E(r.form) })}</div></div>
<p class="copy">${t('For review. Not for filing.')}</p>
${r.message ? `<p class="warn">${E(r.message)}</p>` : ''}
${r.parts.map(part).join('\n')}
<section><h2>${t('Check of the sums')}</h2><table class="sums"><tbody>
${r.sums.map((s) => `<tr><td>${E(s.name)}${off(s)}</td><td class="n">${kr(s.total)}</td>${last ? `<td class="n l">${kr(s.last)}</td>` : ''}</tr>`).join('\n')}</tbody></table></section>
<p class="note">${last ? t('{period} is worked out from the books, with the answers kept for that year. It can differ from the return that was filed.', { period: E(r.before.period_name) }) + ' ' : ''}${t('Property tax and rows 1.3 and 1.5–1.16 are not in the file. Add them on Skatteverket’s website if they apply.')}</p>
</div>`;
}

async function handleTaxReturnPage(req, res) {
  const { company } = req.params;
  let html = null, error = null;
  try { html = sheet(await reviewOf(company, String(req.query.period || ''))); } catch (e) {
    if (!e.code) throw e;
    error = e.message; res.status(e.code === 'NOT_FOUND' ? 404 : 400);
  }
  const title = t('Tax return {name} {period}', { name: 'INK2', period: E(req.query.period || '') });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${title}</title>
${commonStyle()}
<style>
  #tr-sheet { display:block; width:210mm; margin:16px auto 40px; background:#fff; box-shadow:0 1px 8px rgba(0,0,0,0.25); }
  .tr-bar { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
  .tr-scroll { overflow-x:auto; }
  @page { size:A4; margin:10mm 0; }
  @media print {
    #top-bar, #fb-status-banner, .tr-bar { display:none !important; }
    html, body, #app-shell, #main-area, #page-main, .page, .tr-scroll { display:block !important; margin:0 !important; padding:0 !important; border:0 !important; width:auto !important; max-width:none !important; height:auto !important; min-height:0 !important; overflow:visible !important; background:#fff !important; box-shadow:none !important; }
    body > *:not(#app-shell) { display:none !important; }
    #tr-sheet { margin:0; box-shadow:none; }
  }
</style>
</head>
<body>${navBar(company, 'calendar')}
<div class="page page-wide">
  <div class="header tr-bar">
    <h1>${title}</h1>
    <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
      ${error ? '' : `<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="tr-all">${t('Show empty rows')}</label>
      <button class="btn-primary" id="tr-print" type="button" title="${t('Choose “Save as PDF” as the printer to get a file')}">${t('Print or save as PDF')}</button>`}
      <button class="btn-sm" id="tr-back" type="button">${t('Back')}</button>
    </div>
  </div>
  ${error ? `<p role="alert">${E(error)}</p>` : '<div class="tr-scroll"><div id="tr-sheet"></div></div>'}
</div>
<script>
(function () {
'use strict';
const DOC = ${J(html)}, BACK = ${J('/' + encodeURIComponent(company) + '/calendar?tab=reminders')};
const $ = id => document.getElementById(id);
const back = () => window.fbNavigate(BACK), print = () => window.print();
const all = () => $('tr-sheet').classList.toggle('all', $('tr-all').checked);
$('tr-back').onclick = back;
if (DOC) {
  $('tr-sheet').attachShadow({ mode: 'open' }).innerHTML = DOC;
  $('tr-print').onclick = print; $('tr-all').onchange = all;
}
FB.keys.register('tax-return', {
  active: () => !!$('tr-back'),
  bindings: [
    { key: 'p', mode: 'NORMAL', hint: 'print', when: () => !!DOC, run: print },
    { key: 'a', mode: 'NORMAL', hint: 'empty rows', when: () => !!DOC, run: () => { $('tr-all').checked = !$('tr-all').checked; all(); } },
    { key: 'Escape', mode: 'NORMAL', hint: 'back', run: back },
  ]
});
})();
</script>
${layoutEnd()}
</body>
</html>`);
}

module.exports = { handleTaxReturnPage };
