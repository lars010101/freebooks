'use strict';
/**
 * freeBooks — shared Periods grid (IA-spec step 4, §5.10)
 *
 * The periods FB.list config lived inline in settings.js until 2026-08-04.
 * Step 4 promoted Periods to a top-level section; the grid config lifts out
 * into this module so the section page owns it and no copy survives in
 * Settings (the owner's no-duplication doctrine). The contract is byte-for-byte
 * the former Settings tab: Esc never saves, w writes via period.upsert,
 * u reverts, period names immutable on saved rows.
 *
 * calendar-reminders-documents-spec.md §3: the FX status column (and its
 * client-side fx.coverage polling) was dropped — it duplicated a signal the
 * notification bell already carries via the server-side fx-scanner.js, which
 * runs regardless of whether this grid is ever opened.
 *
 * The returned object is a template-literal client script fragment: pages
 * interpolate it into their <script> block and call initPeriodsGrid(opts).
 *
 * opts: { keysId, activeExpr, onChromeBody } — page-specific chrome hooks.
 *   activeExpr:   JS expression string evaluated client-side for FB.list `active`
 *   onChromeBody: JS function body called with (dirty) for page chrome (tab dots)
 * (The tree option — filings/checklist child rows — had no caller and was
 * removed with FB.list's tree editing, #315.)
 */

const { nextPeriodAfter } = require('../year-end');

function periodsGridClientJS(opts) {
  const activeExpr = opts.activeExpr || 'true';
  return `
// ========== PERIODS GRID — shared config (pages/periods-grid.js) ==========
// Esc never saves: it exits edit mode leaving a dirty buffer; w writes,
// u reverts. Period names are immutable on saved rows (server upsert keys on
// period_name — rename needs delete+create; a deliberate feature later).
${nextPeriodAfter.toString()}
var periodRows = [];   // as last loaded: a new period follows the last one
// What is left to do in a period before it is locked (the Close Checklist's steps).
function leftBeforeLock(periodId) {
  return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'period.close_check', companyId: COMPANY, periodId: periodId }) })
    .then(function(r) { return r.json(); })
    .then(function(res) { return ((res.data && res.data.items) || []).filter(function(i) { return i.beforeLock && !i.pass; }); });
}
var periodsList = FB.list.create({
  keysId: '${opts.keysId || 'periods'}',
  newHint: 'new period',
  active: function() { return ${activeExpr}; },
  tbody: 'periods-body',
  companyId: function() { return COMPANY; },
  columns: [
    { field: 'period_name', type: 'text', required: true, width: 110, ro: 'saved' },
    { field: 'start_date', type: 'date', required: true, width: null, filterType: 'date',
      display: function(v) { return v ? esc(FB.util.fmtDate(v)) : '<span class="pe-ro">—</span>'; } },
    { field: 'end_date', type: 'date', required: true, width: null, filterType: 'date',
      display: function(v) { return v ? esc(FB.util.fmtDate(v)) : '<span class="pe-ro">—</span>'; } },
    { field: 'locked', type: 'checkbox', align: 'center',
      display: function(v) { return '<input type="checkbox" disabled' + (v ? ' checked' : '') + '>'; } }
  ],
  blank: function() { return Object.assign({ period_name: '', start_date: '', end_date: '', locked: false }, nextPeriodAfter(periodRows) || {}); },
  isBlank: function(b) { return !b.period_name && !b.start_date && !b.end_date && !b.locked; },
  same: function(b, s) {
    return b.start_date === s.start_date && b.end_date === s.end_date && b.locked === !!s.locked;
  },
  validate: function(d) {
    if (!d.period_name || !d.start_date || !d.end_date) return fbT('Name, start and end required');
    if (d.start_date > d.end_date) return fbT('Start date must be on or before end date');
    return null;
  },
  firstField: function(isNew) { return isNew ? 'period_name' : 'start_date'; },
  track: 'period',
  list: { action: 'period.list',
    map: function(p, i) { if (!i) periodRows = []; var row = { period_id: p.period_id, period_name: p.period_id, start_date: String(p.start_date || '').slice(0, 10), end_date: String(p.end_date || '').slice(0, 10), locked: !!p.locked, _key: p.period_id };
      periodRows.push(row); return row; } },
  save: { action: 'period.upsert',
    body: function(d) { return { period: { period_id: d._isNew ? d.period_name : d._key, period_name: d.period_name, start_date: d.start_date, end_date: d.end_date, locked: !!d.locked } }; },
    // Locked with steps left: say so (the ~ key asks first).
    onSaved: function(d) {
      if (!d.locked) return;
      var id = d._isNew ? d.period_name : d._key;
      leftBeforeLock(id).then(function(left) {
        if (left.length) FB.status.show(fbT('{period} is locked, but not everything is done: {steps}', { period: id, steps: left.map(function(i) { return i.label; }).join(', ') }), true);
      }).catch(function() { /* the lock itself is saved */ });
    },
    focusKey: function(d) { return d._isNew ? d.period_name : d._key; } },
  del: { action: 'period.delete',
    body: function(d) { return { periodId: d._key }; },
    confirm: function(d) { return fbT('Delete period "{name}"?', { name: d.period_name }); } },
  // ~ locks or unlocks the period at once (the app's toggle key); the same key
  // undoes it. Not while a row has unsaved edits: reloading would drop them.
  extraBindings: function(api) {
    return [
      { key: '~', mode: 'NORMAL', hint: 'lock / unlock',
        when: function() { var d = api.focusedRow(); return !!(d && !d._isNew); },
        run: function() {
          var d = api.focusedRow();
          if (!d || d._isNew) return;
          if (FB.list.anyDirty()) { FB.status.show(fbT('Save (w) or undo (u) your changes first.'), true); return; }
          var lock = !d.locked;
          var save = function() { fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'period.upsert', companyId: COMPANY, period: { period_id: d._key, period_name: d._key, start_date: d.start_date, end_date: d.end_date, locked: lock } }) })
            .then(function(r) { return r.json(); })
            .then(function(res) {
              if (res.error) { FB.status.show(res.error, true); return; }
              FB.status.show(lock ? fbT('{period} is locked.', { period: d._key }) : fbT('{period} is unlocked.', { period: d._key }));
              api.load(d._key);
            })
            .catch(function(e) { FB.status.show(e.message, true); }); };
          if (!lock) { save(); return; }
          leftBeforeLock(d._key).then(function(left) {
            if (!left.length) { save(); return; }
            FB.modal.open({ title: fbT('Lock {period} anyway?', { period: esc(d._key) }),
              body: '<p>' + esc(fbT('Not done yet:')) + '</p><ul>' + left.map(function(i) { return '<li>' + esc(i.label) + ' · ' + esc(FB.date.inText(i.detail)) + '</li>'; }).join('') + '</ul><p>' + esc(fbT('Nothing can be booked in a locked year. You can unlock it again.')) + '</p>',
              buttons: [
                { label: fbT('Cancel'), onClick: function(api2) { api2.close(); } },
                { label: fbT('Lock anyway'), primary: true, onClick: function(api2) { api2.close(); save(); } }
              ] });
          }).catch(function(e) { FB.status.show(e.message, true); });
        } }
    ];
  },
  onChrome: function(dirty) { ${opts.onChromeBody || ''} }
});

function loadPeriods(focusKey) { periodsList.load(focusKey); }
`;
}

module.exports = { periodsGridClientJS };
