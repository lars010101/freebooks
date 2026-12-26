'use strict';
const { J } = require('../html');
/**
 * freeBooks — Documents page (calendar-reminders-documents-spec.md §5)
 *
 * A single, strictly DB-driven registry of every attachment in the system —
 * bill/journal/journal_proposal attachments plus standalone uploads
 * (entityType:'document') — never built from scanning the attachments
 * folder on disk (§5.3/§5.5). No link to/from Calendar or Reminders
 * (explicitly rejected during ideation — the two surfaces only share a
 * Period column for filtering, never a navigation link).
 *
 * Also lists orphaned files (§5.5 — files found on disk with no matching
 * attachments row; orphaned_files is a DB-backed table populated by
 * attachment-integrity-scanner.js, so this stays true to the "never built
 * by scanning on disk" rule above). Moved here from Inbox (2026-09-08) —
 * resolving an unlinked file isn't a decide-here approval task, it belongs
 * with the rest of the file registry. type:'orphan' rows have no
 * attachment_id/period/source — Open serves the file directly
 * (GET /api/orphaned-file/:orphanId) and Delete removes it from disk
 * (orphan.delete, orphaned-files.js).
 *
 * Columns: ID · Type · Period · Date uploaded (§5.2). System-linked rows are
 * read-only here (view + go-to-source only); standalone uploads and orphans
 * can be deleted, never edited in place (§0.4 — no attribute editing was
 * designed, deliberately).
 *
 * "Go to source" (§5.4) is a small local resolver, not yet the shared
 * nav-registry.js extension the spec names as the natural long-term home —
 * flagged there as new structure to build, not something to invent twice.
 * It's also honest about a real gap: there's no per-batch journal detail
 * route today (the old /:company/journal page was dissolved into the Books
 * "Transaction Register" report, §reports.js), so a 'journal' row links to
 * that report, not a scrolled-to-the-batch view; 'journal_proposal' rows
 * (still pending review, not yet posted) have no addressable detail page at
 * all and get no source link.
 */

const { t, current: currentLang } = require('../i18n');   // #333
const { commonStyle, navBar, layoutEnd } = require('./common');

async function handleDocumentsPage(req, res) {
  const { company } = req.params;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(buildDocumentsPage(company));
}

function buildDocumentsPage(company) {
  return `<!DOCTYPE html>
<html lang="${currentLang()}">
<head>
<meta charset="UTF-8">
<title>${t('Documents')} — freeBooks</title>
${commonStyle()}
<style>
  table.edit-table { width:100%; border-collapse:collapse; font-size:0.8125rem; }
  table.edit-table th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; white-space:nowrap; }
  table.edit-table td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:top; }
  .row-actions { white-space:nowrap; text-align:right; }
  /* .fb-tag base (cursor/padding/border/hover) is the shared component (common.css) */
  a.fb-tag { display:inline-block; color:var(--accent-text); margin-left:6px; }
  a.fb-tag:first-child { margin-left:0; }
  .doc-id-main { color:var(--text); }
  .doc-id-sub { color:var(--text-muted); font-size:0.6875rem; }
  .doc-id-main a { color:var(--info); text-decoration:none; }
  .doc-id-main a:hover { text-decoration:underline; }
  .doc-missing { color:var(--danger); font-weight:600; }
  .filter-row { display:flex; gap:12px; margin-bottom:16px; align-items:center; }
  .filter-row select { padding:4px 8px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; }
  #upload-panel { display:none; margin-bottom:20px; padding:12px; border:1px solid var(--border); border-radius:4px; background:var(--bg); }
  #upload-panel.open { display:block; }
  #upload-panel input, #upload-panel select { padding:4px 8px; border:1px solid var(--border); border-radius:3px; font-size:0.8125rem; margin-right:8px; }
</style>
</head>
<body>${navBar(company, 'documents')}
<div class="page page-wide">
  <div class="header"><h1>📄 ${t('Documents')}</h1></div>

  <div class="filter-row">
    <a class="fb-tag" data-act="upload-toggle">+ ${t('Upload document')}</a>
    <label>${t('Type')} <select id="doc-type-filter"><option value="">${t('All')}</option></select></label>
    <label>${t('Period')} <select id="doc-period-filter"><option value="">${t('All')}</option></select></label>
  </div>

  <div id="upload-panel">
    <input type="file" id="doc-upload-file">
    <input type="text" id="doc-upload-type" placeholder="${t('Type (e.g. Annual Report)')}" list="doc-type-options">
    <datalist id="doc-type-options"></datalist>
    <select id="doc-upload-period"><option value="">${t('No period')}</option></select>
    <a class="fb-tag" data-act="upload-save">${t('Save')}</a>
    <a class="fb-tag" data-act="upload-cancel">${t('Cancel')}</a>
  </div>

  <table class="edit-table" id="documents-table">
    <thead><tr><th>${t('ID')}</th><th>${t('Type')}</th><th>${t('Period')}</th><th>${t('Date Uploaded')}</th><th></th></tr></thead>
    <tbody id="documents-body"></tbody>
  </table>
</div>
${layoutEnd()}
<script>
var COMPANY = ${J(company)};

function postAction(action, body, idemKey) {
  var headers = { 'Content-Type': 'application/json' };
  if (idemKey) headers['Idempotency-Key'] = idemKey;
  return fetch('/api/action', { method: 'POST', headers: headers,
    body: JSON.stringify(Object.assign({ action: action, companyId: COMPANY }, body)) })
    .then(function (r) { return r.json(); });
}

// entity_type → route resolver (see file header — a local stand-in for the
// shared nav-registry.js extension the spec names, not built yet). The
// clickable doc number (below) already covers 'journal' rows exactly the
// way the GL/Journal Line Listing/Voucher Register reports do — this is
// only for destinations the doc number link doesn't reach.
function sourceHref(row) {
  if (row.entity_type === 'bill') return '/' + COMPANY + '/bill/' + row.entity_id;
  return null; // journal (covered by the doc number link), journal_proposal (not yet posted, no detail page), document, filing (legacy)
}

var allDocs = [];

function loadDocuments() {
  var tb = document.getElementById('documents-body');
  Promise.all([
    postAction('attachment.list', {}),
    postAction('period.list', {}),
    postAction('orphan.list', {}),
  ]).then(function (results) {
    var res = results[0];
    var periodsRes = results[1];
    var orphansRes = results[2];
    var periods = (periodsRes && periodsRes.data) || periodsRes || [];
    var orphans = (orphansRes && orphansRes.data) || orphansRes || [];
    // Orphaned files (calendar-reminders-documents-spec.md §5.5, moved here
    // from Inbox 2026-09-08): a file found on disk with no matching
    // attachments row — no attachment_id, no period, no source to go to.
    // Normalized into the same row shape as everything else in allDocs so
    // one table/filter/render path covers both.
    var orphanRows = orphans.map(function (o) {
      return {
        entity_type: 'orphan', orphan_id: o.orphan_id, attachment_id: null,
        filename: o.filename, uploaded_at: o.discovered_at,
        period_id: null, docnr: null, missing_since: null,
      };
    });
    allDocs = ((res && res.data) || res || []).concat(orphanRows);
    populateFilters(allDocs, periods);
    populatePeriodSelect(document.getElementById('doc-upload-period'), periods);
    renderDocuments();
  }).catch(function (e) {
    tb.innerHTML = '<tr><td colspan="5" class="pe-ro">' + esc(fbT('Failed to load: {error}', { error: e && e.message || e })) + '</td></tr>';
  });
}

// What a document is attached to, in words (2026-12-10 — the raw
// entity_type, e.g. BANK_STATEMENT, was shown as is).
var DOC_TYPE_LABELS = { bank_statement: fbT('Bank statement'), journal: fbT('Voucher'), journal_proposal: fbT('Inbox suggestion'),
  bill: fbT('Bill'), invoice: fbT('Invoice'), filing: fbT('Filing'), orphan: fbT('Unlinked file') };
function docTypeOf(d) {
  if (d.entity_type === 'document') return d.doc_type || fbT('Other');
  return DOC_TYPE_LABELS[d.entity_type] || String(d.entity_type || '').replace(/_/g, ' ').replace(/^./, function (c) { return c.toUpperCase(); });
}

function populateFilters(docs, periods) {
  var types = Array.from(new Set(docs.map(docTypeOf).filter(Boolean))).sort();
  var typeSel = document.getElementById('doc-type-filter');
  typeSel.innerHTML = '<option value="">' + esc(fbT('All')) + '</option>' + types.map(function (t) { return '<option value="' + esc(t) + '">' + esc(t) + '</option>'; }).join('');
  var periodSel = document.getElementById('doc-period-filter');
  periodSel.innerHTML = '<option value="">' + esc(fbT('All')) + '</option>' + periods.map(function (p) {
    var id = p.period_id || p.period_name;
    return '<option value="' + esc(id) + '">' + esc(id) + '</option>';
  }).join('');
  // Upload suggestions: the types of uploaded documents only (not "Bill" etc.).
  var uploadTypes = Array.from(new Set(docs.filter(function (d) { return d.entity_type === 'document'; }).map(docTypeOf))).sort();
  var typeOptions = document.getElementById('doc-type-options');
  typeOptions.innerHTML = uploadTypes.map(function (t) { return '<option value="' + esc(t) + '">'; }).join('');
}

function populatePeriodSelect(sel, periods) {
  sel.innerHTML = '<option value="">' + esc(fbT('No period')) + '</option>' + periods.map(function (p) {
    var id = p.period_id || p.period_name;
    return '<option value="' + esc(id) + '">' + esc(id) + '</option>';
  }).join('');
}

function renderDocuments() {
  var tb = document.getElementById('documents-body');
  var typeFilter = document.getElementById('doc-type-filter').value;
  var periodFilter = document.getElementById('doc-period-filter').value;
  var rows = allDocs.filter(function (d) {
    var type = docTypeOf(d);
    if (typeFilter && type !== typeFilter) return false;
    if (periodFilter && d.period_id !== periodFilter) return false;
    return true;
  });
  tb.innerHTML = rows.map(function (d) {
    var isUpload = d.entity_type === 'document';
    var isOrphan = d.entity_type === 'orphan';
    // Bank statements (feed-watcher.js) and orphaned files have no owning
    // ledger record to name them by — a bank statement fans out into many
    // separate journal proposals, and an orphan has no DB row at all (that's
    // the definition of orphaned) — so there's no docnr or single meaningful
    // id for either, only the filename itself.
    var namedByFilename = isUpload || isOrphan || d.entity_type === 'bank_statement';
    var idMain;
    if (namedByFilename) {
      idMain = esc(d.filename);
    } else if (d.docnr) {
      // The same sequential GL doc number shown clickably in the GL/Journal
      // Line Listing/Voucher Register reports — same click target too.
      // No &from= here deliberately: the voucher view's Quit button builds
      // its return URL as /journal?t=<from>, a Journal-tab id namespace
      // Documents isn't part of — omitting it falls back to the company
      // root, the same safe default the view already uses when from is unset.
      idMain = '<a href="/' + COMPANY + '/journal/voucher?batch=' + esc(d.docnr_batch_id) + '">' + esc(d.docnr) + '</a>';
    } else {
      // Not yet posted — no doc number exists yet, and a raw id (a UUID) is
      // meaningless to a human. Say what state it's actually in instead.
      var pendingLabel = d.entity_type === 'bill' ? fbT('Pending Bill')
        : d.entity_type === 'journal_proposal' ? fbT('Pending Inbox')
        : fbT('Pending');
      idMain = '<span class="pe-ro">' + esc(pendingLabel) + '</span>';
    }
    var idCell = namedByFilename
      ? '<div class="doc-id-main">' + idMain + '</div>'
      : '<div class="doc-id-main">' + idMain + '</div><div class="doc-id-sub">' + esc(d.filename) + '</div>';
    var typeLabel = docTypeOf(d);
    var missing = d.missing_since ? ' <span class="doc-missing" title="' + esc(fbT('File missing from storage since {date}', { date: FB.util.fmtDate(d.missing_since) })) + '">' + esc(fbT('missing')) + '</span>' : '';
    var href = sourceHref(d);
    // Orphans have no attachments row to serve — they go through the
    // dedicated orphaned-file download route instead (orphaned-files.js).
    var openHref = isOrphan ? '/api/orphaned-file/' + esc(d.orphan_id) : '/api/attachments/' + esc(d.attachment_id);
    var actions = '<a class="fb-tag" href="' + openHref + '" target="_blank" rel="noopener">' + esc(fbT('Open')) + '</a>';
    if (href) actions += ' <a class="fb-tag" href="' + esc(href) + '">' + esc(fbT('Go to source')) + '</a>';
    // Standalone uploads and orphans can always be deleted; system-linked
    // rows (bill/invoice/JV/filing attachments) only once their file is
    // gone — that's the sole way to clear a permanently-missing attachment,
    // since there's no replace/reupload path and the row would otherwise
    // re-raise the attachment-missing notification forever
    // (attachment-integrity-scanner.js). Orphan deletes go through
    // orphan.delete (no attachments row exists to delete) — data-kind
    // routes the click handler to the right action.
    if (isOrphan) {
      actions += ' <a class="fb-tag" data-act="doc-delete" data-kind="orphan" data-id="' + esc(d.orphan_id) + '" data-name="' + esc(d.filename) + '">' + esc(fbT('Delete')) + '</a>';
    } else if (isUpload || d.missing_since) {
      actions += ' <a class="fb-tag" data-act="doc-delete" data-id="' + esc(d.attachment_id) + '" data-name="' + esc(d.filename) + '" data-missing="' + (d.missing_since ? '1' : '') + '">' + esc(fbT('Delete')) + '</a>';
    }
    return '<tr data-doc-key="' + esc(String(isOrphan ? 'o:' + d.orphan_id : 'a:' + d.attachment_id)) + '">'
      + '<td>' + idCell + '</td>'
      + '<td><span class="badge badge-neutral">' + esc(typeLabel) + '</span>' + missing + '</td>'
      + '<td>' + esc(d.period_id || '') + (d.period_id ? '' : '<span class="pe-ro">—</span>') + '</td>'
      + '<td style="white-space:nowrap">' + (d.uploaded_at ? '<span title="' + esc(String(d.uploaded_at).slice(0, 10)) + '">' + esc(FB.util.fmtDateShort(d.uploaded_at)) + '</span>' : '<span class="pe-ro">—</span>') + '</td>'
      + '<td class="row-actions">' + actions + '</td>'
      + '</tr>';
  }).join('') || '<tr class="fb-empty-row"><td colspan="5">' + esc(fbT('No documents yet. Upload one with + → Upload document (or press n); documents attached to vouchers and bills are listed here too.')) + '</td></tr>';
  paintDocFocus();
}

// Row keys (2026-12-01): j/k move, Enter opens the document (the row's Open
// link, a new tab), x deletes where the row has a Delete link. Before, a
// generic fallback made Enter follow the row's first link, which was the
// journal entry on some rows and the file on others. "Go to source" stays
// a click.
var focusedDocKey = null;
function docRows() { return Array.prototype.slice.call(document.querySelectorAll('#documents-body tr[data-doc-key]')); }
function focusedDocRow() {
  return focusedDocKey ? docRows().filter(function (tr) { return tr.dataset.docKey === focusedDocKey; })[0] || null : null;
}
function paintDocFocus() {
  if (focusedDocKey && !focusedDocRow()) focusedDocKey = null;
  docRows().forEach(function (tr) { tr.classList.toggle('nav-row-focus', tr.dataset.docKey === focusedDocKey); });
  var cur = focusedDocRow();
  if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
}
function moveDocFocus(delta) {
  var rows = docRows();
  if (!rows.length) return;
  var i = rows.findIndex(function (tr) { return tr.dataset.docKey === focusedDocKey; });
  i = i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + delta));
  focusedDocKey = rows[i].dataset.docKey;
  paintDocFocus();
}
document.addEventListener('click', function (e) {
  var tr = e.target.closest && e.target.closest('#documents-body tr[data-doc-key]');
  if (tr) { focusedDocKey = tr.dataset.docKey; paintDocFocus(); }
});
if (window.FB && FB.keys) {
  var docRowEl = function (sel) { var tr = focusedDocRow(); return tr ? tr.querySelector(sel) : null; };
  var openLink = function () {
    var tr = focusedDocRow();
    if (!tr) return null;
    return Array.prototype.filter.call(tr.querySelectorAll('td.row-actions a.fb-tag[target="_blank"]'), function (a) { return a.textContent.trim() === 'Open'; })[0] || null;
  };
  FB.keys.register('documents', {
    active: function () { return !!document.getElementById('documents-body'); },
    bindings: [
      { key: 'j', mode: 'NORMAL', run: function () { moveDocFocus(1); } },
      { key: 'k', mode: 'NORMAL', run: function () { moveDocFocus(-1); } },
      { key: 'Enter', mode: 'NORMAL', hint: 'open document',
        when: function () { return !!openLink(); },
        run: function () { var a = openLink(); if (a) window.open(a.href, '_blank', 'noopener'); } },
      { key: 'x', mode: 'NORMAL', hint: 'delete',
        when: function () { return !!docRowEl('[data-act="doc-delete"]'); },
        run: function () { var c = docRowEl('[data-act="doc-delete"]'); if (c) c.click(); } },
    ],
  });
}

document.getElementById('doc-type-filter').addEventListener('change', renderDocuments);
document.getElementById('doc-period-filter').addEventListener('change', renderDocuments);

// Delete — standalone uploads any time, system-linked rows (bill/invoice/JV/
// filing attachments) only once their file is already missing from storage,
// since that's the only way to clear a permanently-missing attachment.
document.addEventListener('click', function (e) {
  var chip = e.target.closest('[data-act="doc-delete"]');
  if (!chip) return;
  e.preventDefault(); e.stopPropagation();
  var isOrphan = chip.dataset.kind === 'orphan';
  var msg = isOrphan
    ? fbT('Permanently delete "{name}" from disk? It is not kept anywhere else — download it via Open first if you want a copy.', { name: chip.dataset.name })
    : chip.dataset.missing
    ? fbT('This file is already missing from storage. Remove its record "{name}"?', { name: chip.dataset.name })
    : fbT('Delete "{name}"?', { name: chip.dataset.name });
  FB.modal.open({
    title: msg,
    buttons: [
      { label: fbT('Cancel'), onClick: function (api) { api.close(); } },
      { label: (isOrphan || !chip.dataset.missing) ? fbT('Delete') : fbT('Remove record'), danger: true, onClick: function (api) {
          api.close();
          var action = isOrphan ? 'orphan.delete' : 'attachment.delete';
          var body = isOrphan ? { orphanId: chip.dataset.id } : { attachmentId: chip.dataset.id };
          postAction(action, body).then(function () {
            FB.status.show(fbT('Deleted.'));
            loadDocuments();
          }).catch(function (err) { FB.status.show(fbT('Delete failed: {error}', { error: (err && err.message || err) }), true); });
        } }
    ]
  });
});

// n = upload a document (fb-core.js _pageNew page hook): open the panel and
// focus the file picker's neighbour fields.
window.__fbNew = { label: 'upload document', run: function () {
  var panel = document.getElementById('upload-panel');
  if (!panel) return;
  panel.classList.add('open');
  var f = document.getElementById('doc-upload-file'); if (f) f.focus();
} };

// Upload panel toggle
document.addEventListener('click', function (e) {
  if (e.target.closest('[data-act="upload-toggle"]')) {
    document.getElementById('upload-panel').classList.toggle('open');
  }
  if (e.target.closest('[data-act="upload-cancel"]')) {
    document.getElementById('upload-panel').classList.remove('open');
  }
});

document.addEventListener('click', function (e) {
  if (!e.target.closest('[data-act="upload-save"]')) return;
  var fileInput = document.getElementById('doc-upload-file');
  var file = fileInput.files[0];
  var docType = document.getElementById('doc-upload-type').value.trim();
  var periodId = document.getElementById('doc-upload-period').value;
  if (!file) { FB.status.show(fbT('Choose a file first.'), true); return; }
  if (!docType) { FB.status.show(fbT('Type is required.'), true); return; }
  var reader = new FileReader();
  reader.onload = function () {
    var b64 = reader.result.split(',')[1];
    var entityId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(36).slice(2));
    postAction('attachment.upload', {
      entityType: 'document', entityId: entityId,
      filename: file.name, contentBase64: b64, contentType: file.type || 'application/octet-stream',
      docType: docType, periodId: periodId || null,
    }).then(function () {
      FB.status.show(fbT('Uploaded {name}.', { name: file.name }));
      document.getElementById('upload-panel').classList.remove('open');
      fileInput.value = '';
      document.getElementById('doc-upload-type').value = '';
      loadDocuments();
    }).catch(function (err) { FB.status.show(fbT('Upload failed: {error}', { error: (err && err.message || err) }), true); });
  };
  reader.readAsDataURL(file);
});

loadDocuments();
</script>
</body>
</html>`;
}

module.exports = { handleDocumentsPage };
