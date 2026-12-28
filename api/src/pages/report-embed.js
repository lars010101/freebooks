'use strict';
/**
 * The Aging and Control tabs of Payables and Receivables: a report's own page,
 * fetched and shown inside the tab, with its downloads. `side` is 'ap' or 'ar'.
 */
function reportEmbedCss() { return `  /* Aging/Control tabs — fetched report fragment, not an iframe (no nested
     document navigation, no duplicate <head>/CSS parse). Mirrors
     reports/render.js htmlPage()'s embedded styling, theme-aware. Flush on
     the page, no wrapping card — same as Bills/Vendors (docs/UI.md Table
     standard), so the column headers start at the identical x/y. This
     reverses the 2026-09-17 white-card (QBO/Xero) look; screen-only —
     print/PDF use the standalone report page's own CSS.
     the ia-restructure-3 spec §1. */
  .rpt-embed { border:none; width:100%; min-height:500px; display:block; }
  .rpt-embed .page { padding:0; max-width:none; }
  .rpt-embed .header { display:none; } /* period/company header — redundant with this page's own H1 */
  /* Sticky-header scroll fix (owner, 2026-09-17/18) — same root cause and
     fix as reports-hub.js's identical, longer comment: position:sticky was
     anchoring several plain-div layers up (this whole page's own #page-main
     scroll), a distant/indirect relationship that produced a header sticking
     to a different boundary than this card's true edge. Made .table-wrap
     itself the one scrolling container instead. This page (unlike reports-
     hub.js's flex-column layout) has no ambient flex chain to cascade a
     height down through, so a fixed viewport-relative bound is used instead
     of height:100% — self-contained regardless of the surrounding layout. */
  .rpt-embed .table-wrap { max-height: 60vh; overflow: auto; }
  /* AP Aging's fragment has a sticky <thead th> — same border-collapse/
     position:sticky bug fix as reports-hub.js's identical comment
     (owner, 2026-09-17). */
  .rpt-embed table { width:100%; border-collapse:separate; border-spacing:0; }
  .rpt-embed th { text-align:left; font-size:0.75rem; text-transform:uppercase; color:var(--text-muted); border-bottom:1px solid var(--border); padding:6px 6px; }
  /* AP Aging's fragment carries <table class="edit-table"> (FB.list-
     editable) — common.css's shared sticky-header rule paints that th
     gray (.edit-table thead th { background:var(--bg) }), which out-
     specifies .rpt-embed th above regardless of source order, same issue
     as reports-hub.js's identical fix (owner, 2026-09-17). */
  /* Same box-shadow fix as reports-hub.js's identical comment. */
  .rpt-embed table.edit-table thead th { background:var(--bg); box-shadow:0 -200px 0 0 var(--bg); }
  /* Same padding-right gap as reports-hub.js's identical comment — AP
     Aging's ≡ filter icon was rendering overlapping its own header text,
     with no space reserved for it (owner, 2026-09-18). */
  .rpt-embed th.fb-th-filterable { padding-right: 24px; }
  .rpt-embed th.num { text-align:right; }
  .rpt-embed td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:top; color:var(--text); }
  /* AP Aging's own row classes (tr.total-row, tr[data-child-of]) had no
     mirror here at all — the total row rendered with no weight/border,
     same "not even a total rule" gap PL/BS's tr.total had before darker
     borders were added (owner, 2026-09-16). */
  .rpt-embed tr.total-row td { font-weight:700; border-top:3px solid var(--text); background:var(--bg); }
  .rpt-embed tr[data-child-of] td { font-size:0.75rem; color:var(--text-muted); background:var(--bg); padding:4px 6px; }
  .rpt-embed tr[data-child-of] td:first-child { padding-left:24px; }
  .rpt-embed #ap-body tr[data-child-of] td:not(:first-child) { text-align:right; }
  /* .doc-link's own rule lives in the report's <style> (render.js htmlPage())
     — stripped along with the rest of <head> by loadReportEmbed's DOMParser
     extraction (only .page's markup survives). Without a mirror here the
     class carries no CSS: browser-default blue underline, not the quiet
     link (.ref-link above uses the same var(--accent)/no-underline pair). */
  .rpt-embed .doc-link { color:var(--accent-text); text-decoration:none; font-weight:500; }
  .rpt-embed .doc-link:hover { text-decoration:underline; }
  .rpt-embed .footer { margin-top:24px; padding-top:12px; border-top:1px solid var(--border); font-size:0.75rem; color:var(--text-muted); }
  .rpt-embed-msg { padding:1rem 0; color:var(--text-muted); }
`; }

function reportEmbedJs(side) { return `// Load (or reload) a report fragment for the Aging/Control tabs — fetches the
// standalone report page and extracts its .page element client-side
// (DOMParser), same technique as reports-hub.js and accounting.js's Integrity
// tab (the ia-restructure-3 spec §1). No nested-document navigation, no
// duplicate <head>/CSS parse, cached per URL for the session. Reads the
// as-of date from FB.period.get().end — the server requires ?end= for all
// report types including as-of reports (ap-aging, ap-control). If no period
// is resolved yet (fresh company, no transactions), the container shows a
// prompt rather than firing a 400.
//
// De-iframe migration (2026-09-16): ap-aging used to be excluded from this
// path — its <tbody> is empty, populated entirely by an embedded
// FB.list.create().load() script, and running that script in this host
// page's own shared scope used to corrupt it (verified root cause, fixed
// the same day: window.__fbFlags was a bare replacement instead of a
// merge, and its FB.list registered active():true unconditionally instead
// of gating on its own visibility — reports/render.js). With that fixed at
// the source, ap-aging runs through the exact same path as ap-control now;
// no report type is special-cased in this function anymore.
var _rptEmbedCache = {};
function loadReportEmbed(containerId, reportType) {
  var body = document.getElementById(containerId);
  if (!body) return;
  var st = window.FB && FB.period ? FB.period.get() : { end: '' };
  var end = st.end || '';
  if (!end) { body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Select a period first.')) + '</p>'; return; }
  var url = '/api/' + COMPANY + '/report?type=' + reportType + '&end=' + encodeURIComponent(end);
  if (_rptEmbedCache[url]) {
    body.innerHTML = _rptEmbedCache[url];
    if (window.FB && FB.util && FB.util.execInlineScripts) FB.util.execInlineScripts(body);
    return;
  }
  body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Loading…')) + '</p>';
  fetch(url).then(function(r) {
    var ct = r.headers.get('content-type') || '';
    return r.text().then(function(text) { return { ok: r.ok, ct: ct, text: text }; });
  }).then(function(r) {
    if (!r.ok || r.ct.indexOf('application/json') === 0) {
      var msg = fbT('Load failed');
      try { msg = JSON.parse(r.text).error || msg; } catch(e) {}
      body.innerHTML = '<p class="rpt-embed-msg" style="color:var(--danger)">' + esc(msg) + '</p>';
      return;
    }
    var doc = new DOMParser().parseFromString(r.text, 'text/html');
    var pageEl = doc.querySelector('.page');
    if (!pageEl) { body.innerHTML = '<p class="rpt-embed-msg">' + esc(fbT('Report returned no content.')) + '</p>'; return; }
    _rptEmbedCache[url] = pageEl.outerHTML;
    body.innerHTML = pageEl.outerHTML;
    // AP Aging's rows only exist once its embedded <script> runs
    // (FB.list.create().load()) — innerHTML alone never executes a
    // <script> it inserts, so this is required, not optional (harmless
    // no-op for ap-control, whose rows are already server-rendered).
    if (window.FB && FB.util && FB.util.execInlineScripts) FB.util.execInlineScripts(body);
  }).catch(function(err) {
    body.innerHTML = '<p class="rpt-embed-msg" style="color:var(--danger)">' + esc(fbT('Load failed: {reason}', { reason: err && err.message ? err.message : fbT('network error') })) + '</p>';
  });
}

// Feed the unified topbar download icon (ia-restructure-3-spec.md §6.3) —
// Aging/Control had NO download affordance at all before this; Bills/Vendors
// are editable registers, not reports, and stay without one. AP Aging's raw
// fetched data never reaches window scope as a flat array the way GL/Line
// items/Transactions do — its own script groups straight into a nested
// vendorRows global (vendor summary rows, each carrying a _bills array) —
// the generic row→CSV converter below already drops any key starting with
// "_", so exporting vendorRows directly yields the vendor-level summary
// (Current/1-30/31-60/61-90/90+/Total), which is the report's own content.
function _rowsToCsv(rows) {
  if (!rows || !rows.length) return null;
  var keys = Object.keys(rows[0]).filter(function (k) { return k.charAt(0) !== '_'; });
  var header = keys.map(function (k) { return '"' + k.replace(/_/g, ' ').replace(/\\b\\w/g, function (c) { return c.toUpperCase(); }) + '"'; }).join(',');
  var lines = [header];
  rows.forEach(function (r) {
    lines.push(keys.map(function (k) { return '"' + String(r[k] == null ? '' : r[k]).replace(/"/g, '""') + '"'; }).join(','));
  });
  return lines.join('\\n');
}
function _fragmentCsv(containerId) {
  var body = document.getElementById(containerId);
  var tables = body ? body.querySelectorAll('table') : [];
  if (!tables.length) return null;
  var lines = [];
  tables.forEach(function (tbl) {
    tbl.querySelectorAll('tr').forEach(function (tr) {
      var cells = Array.from(tr.querySelectorAll('th,td'));
      if (cells.length) lines.push(cells.map(function (c) { return '"' + c.textContent.trim().replace(/"/g, '""') + '"'; }).join(','));
    });
    lines.push('');
  });
  return lines.join('\\n');
}
function updateDownloadHooks(t) {
  var st = window.FB && FB.period ? FB.period.get() : {};
  if (t === 'aging' || t === 'control') {
    var reportType = '${side}-' + t;
    var suffix = reportType + (st.end ? '_' + st.end : '');
    window.__fbDownloadPdfUrl = function () {
      var s = window.FB && FB.period ? FB.period.get() : {};
      if (!s.end) return null;
      return '/api/' + COMPANY + '/report?type=' + reportType + '&end=' + encodeURIComponent(s.end);
    };
    if (t === 'aging') {
      // ap-aging's own var vendorRows (reports/render.js buildAPAging) —
      // just window.vendorRows now that its script runs in this page's own
      // scope (de-iframe migration, 2026-09-16), not frame.contentWindow.
      window.__fbDownloadCsv = function () {
        var csv = _rowsToCsv(window.vendorRows);
        return csv ? { filename: suffix + '.csv', csv: csv } : null;
      };
    } else {
      window.__fbDownloadCsv = function () {
        var csv = _fragmentCsv('control-body');
        return csv ? { filename: suffix + '.csv', csv: csv } : null;
      };
    }
  } else {
    window.__fbDownloadPdfUrl = null;
    window.__fbDownloadCsv = null;
  }
}

// Reload the visible report tab when the global period changes.
if (window.FB && FB.period) {
  FB.period.onChange(function () {
    var active = document.querySelector('.tab-panel.active');
    if (!active) return;
    if (active.id === 'tab-aging') loadReportEmbed('aging-body', '${side}-aging');
    if (active.id === 'tab-control') loadReportEmbed('control-body', '${side}-control');
  });
}`; }

module.exports = { reportEmbedCss, reportEmbedJs };
