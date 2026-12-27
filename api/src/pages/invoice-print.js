'use strict';
/**
 * freeBooks — the printed invoice (/:company/invoice/:id/print): the document
 * on a white sheet (invoice-document.js), printed or saved as PDF by the
 * browser. An issued invoice shows the document kept when it was issued; a
 * draft a preview. `p` prints, Esc goes back, `w` on a preview issues.
 *
 * The document sits in a shadow root, so the app's styles don't touch it.
 */
const { E, J } = require('../html');
const { t, current: currentLang } = require('../i18n');
const { commonStyle, navBar, layoutEnd } = require('./common');
const { invoicingOn } = require('../invoicing');
const { invoiceDocument } = require('../invoices');

async function handleInvoicePrintPage(req, res) {
  const { company, id } = req.params, home = '/' + encodeURIComponent(company);
  if (!invoicingOn(company)) return res.redirect(302, home + '/receivables');
  let doc, error = null;
  try { doc = await invoiceDocument(company, id); } catch (e) { if (!e.code) throw e; error = e.message; res.status(e.code === 'NOT_FOUND' ? 404 : 400); }
  const draft = !!doc && doc.status === 'draft', here = home + '/invoice/' + encodeURIComponent(id);
  const back = req.query.back === 'list' || error ? home + '/receivables?tab=invoices' : here;
  const name = !doc ? t('Invoice') : doc.doc_type === 'credit_note' ? t('Credit note {number}', { number: doc.invoice_number }) : t('Invoice {number}', { number: doc.invoice_number });
  const title = doc ? `${name} ${doc.partner_name}` : name;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${E(title)}</title>
${commonStyle()}
<style>
  #ip-sheet { display:block; width:210mm; margin:16px auto 40px; background:#fff; box-shadow:0 1px 8px rgba(0,0,0,0.25); }
  .ip-bar { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
  .ip-scroll { overflow-x:auto; }
  @page { size:A4; margin:0; }
  @media print {
    #top-bar, #fb-status-banner, .ip-bar { display:none !important; }
    html, body, #app-shell, #main-area, #page-main, .page, .ip-scroll { display:block !important; margin:0 !important; padding:0 !important; border:0 !important; width:auto !important; max-width:none !important; height:auto !important; min-height:0 !important; overflow:visible !important; background:#fff !important; }
    body > *:not(#app-shell) { display:none !important; }
    #ip-sheet { margin:0; box-shadow:none; }
  }
</style>
</head>
<body>${navBar(company, 'receivables')}
<div class="page page-wide">
  <div class="header ip-bar">
    <h1>${draft ? t('Preview') : E(name)}</h1>
    <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
      ${error ? '' : `<button class="${draft ? 'btn-sm' : 'btn-primary'}" id="ip-print" type="button" title="${t('Choose “Save as PDF” as the printer to get a file')}">${t('Print or save as PDF')}</button>`}
      ${draft ? `<button class="btn-primary" id="ip-issue" type="button">${t('Issue…')}</button>` : ''}
      <button class="btn-sm" id="ip-back" type="button">${t('Back')}</button>
    </div>
  </div>
  ${error ? `<p role="alert">${E(error)}</p>` : '<div class="ip-scroll"><div id="ip-sheet"></div></div>'}
</div>
<script>
(function () {
'use strict';
const DOC = ${J(doc ? doc.html : null)}, BACK = ${J(back)}, HERE = ${J(here)}, DRAFT = ${J(draft)};
const $ = id => document.getElementById(id);
if (DOC) $('ip-sheet').attachShadow({ mode: 'open' }).innerHTML = DOC;
const go = url => window.fbNavigate(url, { force: true });
const back = () => go(BACK), print = () => { if (DOC) window.print(); }, issue = () => go(HERE + '?issue=1');
$('ip-back').onclick = back;
if ($('ip-print')) $('ip-print').onclick = print;
if ($('ip-issue')) $('ip-issue').onclick = issue;
FB.keys.register('invoice-print', {
  active: () => !!$('ip-back'),
  bindings: [
    { key: 'p', mode: 'NORMAL', hint: 'print', when: () => !!DOC, run: print },
    { key: 'w', mode: 'NORMAL', hint: 'issue', when: () => DRAFT, run: issue },
    { key: 'Escape', mode: 'NORMAL', hint: 'back', run: back },
  ]
});
})();
</script>
${layoutEnd()}
</body>
</html>`);
}

module.exports = { handleInvoicePrintPage };
