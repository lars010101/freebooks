/**
 * fb-list.js — FB.list: the ONE editable-list component (P3 consolidation).
 *
 * Every flat list in the app (Settings registers, Vendors, …) is the same
 * machine:
 *   - create with n or the "+ New …" button (tab bar, or a toolbar above
 *     the table); the new row opens for entry at the bottom. (The "+ Add
 *     entry" row was removed 2026-11-30.)
 *   - saved rows overlaid with dirty buffers (merged view, new rows bottom)
 *   - row-level INSERT edit (Enter / click), Esc or Enter on the last field
 *     exits — never saves
 *   - w writes a dirty row, u reverts it, x deletes (confirm for saved rows)
 *   - j/k move between rows (sticky ends); gg/G jump top/bottom
 *   - a shared leave-guard modal when navigating away with unsaved rows
 *
 * A screen declares columns + actions; the framework owns ALL behavior.
 *
 * Config:
 *   keysId     FB.keys registration name ('settings-periods')
 *   active     fn → bool: is this list's tab visible
 *   tbody      element id of the table body
 *   msg        element id for status/error messages (optional)
 *   companyId  fn → company id for /api/action payloads
 *   columns    [{ field, type, width, align, ro, uppercase, step, options,
 *                 nullable, display, attach, filterType, editor }]
 *              field    buffer property name (also data-field + input class)
 *              type     'text' (default) | 'date' | 'number' | 'checkbox' | 'select'
 *              ro       'saved' → read-only when editing a SAVED row (key col)
 *                       'always' → display-only in BOTH modes (badges, source)
 *              options  select values: ['a','b'] or [{value,label}]; '' = '- none -'
 *              nullable select: '' harvests as null
 *              editor   fn(row) → { type?, options?, step?, nullable?, uppercase? }
 *                       — PER-ROW editor override (attribute/value grids: one
 *                       "Value" column edits strings, numbers, booleans and
 *                       choices depending on the row). Resolved in editCell and
 *                       on harvest; column-level props remain the fallback.
 *              display  fn(value, row) → HTML for view mode (default: esc or —)
 *              attach   fn(input, tr) — post-build hook (FB.dropdown, etc.)
 *              filterType 'text' (the DEFAULT for every non-checkbox column) |
 *                       'date' | 'amount' | 'list' | null (opt-out).
 *                       On list init, any column whose filterType is still
 *                       undefined gets 'text' — except checkbox columns,
 *                       which default to null (no boolean filter UI). The
 *                       special types 'list'/'date'/'amount' must be
 *                       declared explicitly; filterType: null opts out.
 *                       Drives the ≡ header dropdown + the '/field:value'
 *                       command-box qualifier for this column (spec §8).
 *              sortable true → this column's header is click-sortable
 *                       (asc → desc → none cycle; `none` restores server /
 *                       `saved` order via re-render, never a re-fetch).
 *                       Default OFF (only Bills declares it). Single-column:
 *                       sorting one column clears any other. Mouse-only (no
 *                       verb); j/k/G/gg operate on the sorted+filtered seq.
 *                       View concern: sorts the filtered set, never mutates
 *                       `saved`; suspended while any row/bill is dirty (same
 *                       doctrine as the filter bypass). Tree: parents are
 *                       sorted, children follow their parent.
 *              label    optional column header label (used by the ≡ tooltip)
 *              hint     'account' | 'vat' | 'partner' | fn(value, row) → text:
 *                       the cell's hover hint (FB.hint, docs/UI.md — Hover
 *                       hints). String kinds load their lookup once and the
 *                       list redraws when it lands. A function hint names the
 *                       lookups it reads in hintLoads: ['vat', 'wht'].
 *              cut      one line, cut with an ellipsis, full value on hover
 *                       (docs/UI.md — Overflow). DEFAULT for text columns
 *                       (type text, text filter, not right-aligned, not
 *                       ro:'always'); cut: false opts out (a cell with its
 *                       own layout), cut: true opts a display-only column in.
 *   blank()    → new-row buffer defaults (omit with canAdd: false)
 *   isBlank(b) → true when a NEW buffer is untouched (vanishes on Esc)
 *   canAdd     false → no create (no `n`, no New button): fixed-row registers (Company attributes)
 *              where every row is critical and create is impossible. Default true.
 *   onNew()    → optional: create (n, the New button, ?new=1) calls this
 *              instead of opening an inline new-row buffer — for lists whose
 *              rows are created on another page (Bills → /bill/new, #312).
 *   same(b, s) → true when buffer matches saved row (dirty dropped)
 *   validate(d)→ error string | null
 *   editable(d)→ bool (default true); false = row never enters edit (ECB rates)
 *   openRow(d) → optional: Enter on a SAVED row calls this instead of the
 *              default (edit; read-only row: no-op). A new (_isNew) or dirty
 *              row keeps the default, so Enter never navigates away from
 *              unsaved work. Bills uses it to open the bill's full page (#299).
 *              Tree: d is the parent row. Enter's hint reads 'open' when set.
 *              Enter never folds — Space is the only fold key (2026-11-30).
 *   canOpen(d) → optional per-row gate for openRow (Inbox: rows with nowhere
 *              to go); false → Enter does nothing on that row.
 *   newHint    → optional `n` hint text; default derives from `label`
 *              ('+ Add bill' → 'new bill'). `n` is bound only when canAdd.
 *   deletable(d)→ bool (default true); false = x is a no-op on that row
 *   rowStyle(d)→ cssText for the <tr> (e.g. opacity for ECB rows)
 *   firstField(isNew) → field to focus when entering edit
 *   track      FB.track.create name for creates (optional)
 *   label      add-row text (default '+ Add entry')
 *   list       { action } | { url } + map(raw) → saved row incl. _key
 *   save       { action, body(d) → payload extras, focusKey(d, res) → key }
 *   del        { action, body(d) → payload extras, confirm(d) → string } | null
 *   onChrome   fn(anyDirty) — tab dot / dirty-tab bookkeeping (optional)
 *   onFocus    fn(tr) — nav focus hook (compat globals; optional)
 *   focusClass nav highlight class (default 'nav-row-focus')
 *   extraBindings fn(api) → [bindings] appended to the NORMAL set (optional)
 *   filter     fn(row, q) → bool (optional; enables setFilter + plain-text box mode)
 *   empty      string | fn() → HTML shown in the table when the list has no
 *              rows (#330): say what to do and give the mouse path, e.g.
 *              'No bills yet — <a …>New bill</a> or press n'. A filter that
 *              hides every row shows 'Nothing matches the filter.' instead.
 *   hint       string — register note rendered in the sidebar under keyboard
 *              help (the only sanctioned location for per-register notes)
 *   actions    [{ key, label, handler(api) }] — list-level verbs; each gets a
 *              NORMAL-mode key binding + a small mouse-parity button above the
 *              table (title shows the key). Must not edit existing rows.
 *   rowVerbs   [{ key, label, hint, when(row)→bool, affordance(row), run(api,row) }]
 *   select     { can(row)→bool, verbs: [{ key, label, run(rows, api) }] } — optional
 *              multi-select (2026-12-10): a checkbox on every row can() accepts,
 *              v toggles the focused row, V selects every visible one,
 *              Shift-click a range, Esc clears. With a selection, each verb's
 *              key (and its button in the bar above the table) runs it on
 *              the selected rows; without one, keys fall through to rowVerbs.
 *              FB.list.bulk() is the shared confirm-and-run for a verb.
 *              — PER-ROW verb predicates (A3j §4.4 queue idiom; framework
 *              contract addition documented in fb-list-ux-spec.md §13). A row
 *              verb is active only on rows whose predicate passes (e.g. y/x
 *              only on `proposed` rows). Each gets a NORMAL-mode key binding
 *              whose `when` resolves the focused row through the predicate,
 *              AND a clickable affordance rendered in the row-actions cell
 *              (mouse parity). The focused row is passed to run(); verbs that
 *              open a modal do so via FB.modal (K2 scope). Read-only registers
 *              (canAdd:false, editable→false) use row verbs as their only row
 *              actions — the queue is the reference screen.
 *   noActions  true: no row-actions cell, for a read-only list without row
 *              buttons (leave the header out too).
 *   rowAffordances(d) → optional chip HTML for the row-actions cell, with no
 *              key binding (the screen binds the keys itself, e.g. Bills y/W).
 *   ── tree mode (opt-in: Inbox, Periods) ──
 *   tree       boolean — enable parent/child rows + fold state (default false).
 *   children(row) → child rows for a parent (may fetch; framework caches per-_key).
 *   foldKey(row)/isFolded(row)/fold(row,open) — fold-state hooks (default _key).
 *   childRowHtml(parent, child, idx) — view-mode HTML for a child <tr> (Task 2).
 *              Tree lists are READ-ONLY (#315): rows never enter edit; Enter
 *              opens (cfg.openRow) or folds, Space folds, x deletes the parent
 *              via cfg.del (Bills drafts). Tree inline editing (whole-bill
 *              INSERT, child-line edit hooks, edit footer, the `a` verb) was
 *              removed with the Bills inline editor, #312/#315.
 *
 * Instance: { load, render, anyDirty, mounted, writeAllDirty, discardAll,
 *            setFilter, nav }
 */
(function () {
  'use strict';

  // Row-count threshold for list screens (threshold spec §4).
  // The ONE definition — list.body() reads this and sends it with every request;
  // the backend never has its own copy (§3). Past this, the list renders a block
  // message instead of rows, and the user narrows the date range to get under it.
  var LIST_THRESHOLD = 1500;

  var instances = []; // live lists — the shared leave-guard consults these

  function el(id) { return document.getElementById(id); }
  // The ONE status channel (2026-07-23): topbar slot via FB.status — per-screen
  // msg spans are retired; cfg.msg is accepted for back-compat but unused.
  function showMsg(id, text, isErr) { if (window.FB && FB.status) FB.status.show(text, isErr); }

  function create(cfg) {
    // Replace any prior instance with the same keysId (soft-nav re-execution).
    for (var z = instances.length - 1; z >= 0; z--) {
      if (instances[z].keysId === cfg.keysId) instances.splice(z, 1);
    }

    // Sensible default: every column is filterable by default. Columns with
    // no declared filterType get 'text' (the substring dropdown); checkbox
    // columns default to null — the framework has no boolean filter UI yet,
    // so a text box against a checkbox would be noise. Screens opt out of an
    // individual column by declaring filterType: null (the existing
    // truthiness checks throughout this module honor it). Only the special
    // types ('list'/'date'/'amount') need an explicit declaration. (2026-07-24)
    cfg.columns.forEach(function (c) {
      if (c.filterType === undefined) {
        c.filterType = c.type === 'checkbox' ? null : 'text';
      }
    });

    // Hover hints: load each declared lookup once; redraw when it lands
    // (bare render keeps the cursor; skipped while a row is being edited,
    // and once this instance has been replaced by a soft navigation).
    var hintKinds = {};
    var hasRendered = false;
    var loadedOnce = false; // empty-state message only after a real load (#330)
    cfg.columns.forEach(function (c) {
      if (typeof c.hint === 'string') hintKinds[c.hint] = true;
      (c.hintLoads || []).forEach(function (k) { hintKinds[k] = true; });
    });
    if (window.FB && FB.hint && Object.keys(hintKinds).length) {
      Object.keys(hintKinds).forEach(function (k) { FB.hint.load(k); });
      FB.hint.onReady(function (kind) {
        if (hintKinds[kind] && hasRendered && editIdx < 0 && instances.indexOf(api) >= 0 && tbody()) render();
      });
    }

    // ── Tree mode opt-in (2026-07-24, Bills → FB.list) ──
    // tree: true enables parent/child rows: merged() flattens parents + open
    // children; fold state is keyed by row._key; childRowHtml renders children.
    // Flat lists (tree falsy) are untouched — the default.
    cfg.tree = !!cfg.tree;

    // ── groupKey opt-in (2026-08-30, Journal Line Listing) — flat-list-only ──
    // A flat list (cfg.tree falsy) where cfg.groupKey identifies which rows
    // belong to the same logical group (e.g. all lines of one journal batch)
    // gets two changes to filter/sort, applied only when groupKey is set:
    //   - Filtering (free-text + column ≡ dropdowns): if ANY row in a group
    //     matches, the WHOLE group is kept — a filter can never split a
    //     group's rows apart, even though fb-list's normal per-row filter
    //     machinery (colMatches/cfg.filter) only ever tests a row's OWN
    //     field values. This is the flat-list equivalent of tree mode's
    //     "children follow their parent," generalized to groups with no
    //     parent/child DOM distinction and no fold state — for reports that
    //     want every row permanently visible (tree mode's default collapsed
    //     folding is wrong for them) while still keeping filter-atomicity.
    //   - Sorting: rows sort as contiguous blocks by group (a block's
    //     position is decided by its FIRST row's value for the sort column,
    //     same rule as applyViewSortTree's parent-decides-block-order), so a
    //     group's rows stay adjacent under any column sort, not just filter.
    // Accepts either a field name string or a function(row) → key.
    if (cfg.groupKey && typeof cfg.groupKey === 'string') {
      var _gkField = cfg.groupKey;
      cfg.groupKey = function (r) { return r[_gkField]; };
    }
    // canAdd: false → fixed-row register (Company attributes): no New button,
    // no create verb — every row is critical and rows are never added/removed.
    var canAdd = cfg.canAdd !== false;
    if (cfg.tree) {
      // children(row) → child rows for a parent (may fetch; framework caches
      // per-_key). Default: no children (a tree with only parents = flat).
      if (!cfg.children) cfg.children = function (row) { return []; };
      // Fold-state hooks — default: a `_key`-keyed map storing OPEN state
      // (truthy = unfolded; absent key = FOLDED — collapsed-by-default, so a
      // fresh list renders parents only and children lazy-fetch on first
      // unfold). fold(row, open) takes OPEN semantics and stores it directly.
      if (!cfg.foldKey) cfg.foldKey = function (row) { return row._key; };
      if (!cfg.isFolded) cfg.isFolded = function (row) { return !folded[cfg.foldKey(row)]; };
      if (!cfg.fold) cfg.fold = function (row, open) { folded[cfg.foldKey(row)] = !!open; };
    }

    var saved = [];
    var dirty = {};
    var editIdx = -1;
    var editKey = null; // _key of the in-edit row — filters must never hide it (2026-07-23)
    var newN = 0;
    var autoNewFired = false; // ?new=1 triggers newRow() on first load only
    var filterQ = '';
    var nav = null;
    var ADD_ROW = '_add_row'; // render(focusKey) sentinel: focus the last row (where a dropped new row was)
    var folded = {}; // tree: foldKey → open-state (truthy=unfolded; absent=folded — collapsed-by-default); flat lists never read this
    var sortState = { field: null, dir: null }; // Task 5b: single-col sort; dir 'asc'|'desc'|null (none = server order)

    function tbody() { return el(cfg.tbody); }
    function rows() { return Array.from(tbody().querySelectorAll('tr:not(.fb-empty-row)')); }
    function navRows() { return Array.from(tbody().querySelectorAll('tr:not(.fb-empty-row)')); }
    function msg(t, e) { showMsg(cfg.msg, t, e); }

    function post(action, extra) {
      return fetch('/api/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ action: action, companyId: cfg.companyId() }, extra || {}))
      }).then(function (r) { return r.json(); });
    }

    // ── Model ────────────────────────────────────────────────────────────
    // Saved rows overlaid with their dirty buffers; dirty-new appended at the
    // bottom (the add-row slot — new entries grow from the bottom).
    // Tree mode (cfg.tree): parents + their OPEN children flattened in sequence;
    // folded parents emit no children. Each child carries `_childOf` (parent
    // _key) and inherits the parent's `_dirty` so a dirty bill's children stay
    // amber and bypass filters as a unit. Children are produced by
    // cfg.children(row) — lazy fetch + caching is the screen's responsibility
    // (Bills caches bill.lines per _key); the framework calls it per render.
    function baseRows() {
      var out = saved.map(function (s) {
        var d = dirty[s._key];
        if (d) return Object.assign({}, d, { _dirty: true, _key: s._key, _isNew: false });
        return Object.assign({}, s, { _dirty: false, _key: s._key, _isNew: false });
      });
      Object.keys(dirty).forEach(function (k) {
        var d = dirty[k];
        if (d && d.isNew) out.push(Object.assign({}, d, { _dirty: true, _key: k, _isNew: true }));
      });
      return out;
    }
    function rowByKey(key) {
      for (var i = 0; i < saved.length; i++) {
        if (saved[i]._key === key) {
          var d = dirty[key];
          return d ? Object.assign({}, saved[i], d, { _key: key, _isNew: false, _dirty: true }) : saved[i];
        }
      }
      if (dirty[key] && dirty[key].isNew) return Object.assign({}, dirty[key], { _key: key, _isNew: true, _dirty: true });
      return null;
    }
    function childrenOf(r) {
      if (!cfg.tree) return [];
      var kids = cfg.children(r) || [];
      return Array.isArray(kids) ? kids : [];
    }
    function merged() {
      var base = baseRows();
      var out;
      if (cfg.tree) {
        out = [];
        base.forEach(function (r) {
          out.push(r);
          if (!cfg.isFolded(r)) {
            var kids = childrenOf(r);
            for (var ci = 0; ci < kids.length; ci++) {
              out.push(Object.assign({}, kids[ci], { _childOf: r._key, _dirty: r._dirty }));
            }
          }
        });
      } else {
        out = base;
      }
      // Edit/dirty rows ALWAYS bypass filters (2026-07-23): a row in edit
      // mode — including the freshly created add-entry row — must never be
      // hidden by the active filter. After w it re-submits to the filter.
      function keepRow(r) { return r._dirty || (editKey !== null && r._key === editKey); }
      if (cfg.tree) {
        // ── Tree filter semantics (Task 5) ──
        // Column filters (≡ dropdowns) + the topbar query evaluate on PARENT
        // rows ONLY — parents carry the column fields; children don't. A child
        // follows its parent's visibility: it is kept iff its parent survived
        // filtering. The flatten above guarantees parents precede their
        // children in `out`, so parentOk is already settled by the time we
        // reach a child. Fold state is untouched by filtering. (Tree
        // lists are read-only since #315, so no parent is ever dirty/editing.) Because the flatten only
        // emits children of parents present in `out`, a parent the filter drops
        // takes its children with it; no stale child rows leak into the DOM
        // (render() rebuilds tbody from this list). colMatches / the box-expr
        // grammar are unchanged — they already operate on a row's column fields;
        // in tree mode they are only ever called on parents (below).
        function keepBill(r) {
          if (r._dirty) return true;                       // dirty bill (parent OR its children)
          if (editKey !== null && (r._key === editKey || r._childOf === editKey)) return true;
          return false;
        }
        if (filterQ || hasColFilters()) {
          var parentOk = {}; // parent _key → true when the parent survived
          out = out.filter(function (r) {
            if (r._childOf) return !!parentOk[r._childOf] || keepBill(r); // child follows parent
            if (keepBill(r)) { parentOk[r._key] = true; return true; }    // unit bypass
            var pass = true;
            if (filterQ && cfg.filter) pass = !!cfg.filter(r, filterQ);
            else if (filterQ) {
              // spec §8 auto default: cross-column substring; terms AND-combine.
              var terms = filterQ.toLowerCase().split(/\s+/).filter(Boolean);
              pass = terms.every(function (t) {
                return cfg.columns.some(function (c) {
                  var v = r[c.field];
                  return v !== null && v !== undefined && String(v).toLowerCase().indexOf(t) >= 0;
                });
              });
            }
            if (pass && hasColFilters()) pass = applyColFilters(r); // parents only
            if (pass) parentOk[r._key] = true;
            return pass;
          });
        }
      } else if (cfg.groupKey && (filterQ || hasColFilters())) {
        // ── groupKey filter expansion (2026-08-30) ── Evaluate the normal
        // per-row predicate first (same rules as the plain flat branch
        // below), then expand: a group is entirely kept if ANY of its rows
        // individually passed. Order is preserved (rows already sit in
        // group-contiguous order — the report seeds them that way).
        function rowPasses(r) {
          if (keepRow(r)) return true;
          var pass = true;
          if (filterQ && cfg.filter) pass = !!cfg.filter(r, filterQ);
          else if (filterQ) {
            var terms = filterQ.toLowerCase().split(/\s+/).filter(Boolean);
            pass = terms.every(function (t) {
              return cfg.columns.some(function (c) {
                var v = r[c.field];
                return v !== null && v !== undefined && String(v).toLowerCase().indexOf(t) >= 0;
              });
            });
          }
          if (pass && hasColFilters()) pass = applyColFilters(r);
          return pass;
        }
        var groupOk = {};
        out.forEach(function (r) { if (rowPasses(r)) groupOk[cfg.groupKey(r)] = true; });
        out = out.filter(function (r) { return keepRow(r) || !!groupOk[cfg.groupKey(r)]; });
      } else {
        if (filterQ && cfg.filter) out = out.filter(function (r) { return keepRow(r) || cfg.filter(r, filterQ); });
        else if (filterQ) {
          // spec §8 auto default: no screen predicate → case-insensitive
          // cross-column substring; whitespace terms AND-combine.
          var terms = filterQ.toLowerCase().split(/\s+/).filter(Boolean);
          out = out.filter(function (r) {
            if (keepRow(r)) return true;
            return terms.every(function (t) {
              return cfg.columns.some(function (c) {
                var v = r[c.field];
                return v !== null && v !== undefined && String(v).toLowerCase().indexOf(t) >= 0;
              });
            });
          });
        }
        if (hasColFilters()) out = out.filter(function (r) { return keepRow(r) || applyColFilters(r); });
      }
      // ── View sort (Task 5b) — optional per-column `sortable`. Composes with
      // filters (sorts the filtered set); never mutates `saved`. Suspended
      // while any row/bill is dirty (same doctrine as the filter bypass —
      // dirty data is never reordered out from under the user). Single-key
      // (one column at a time). Tree: parents sorted, children follow.
      if (sortState.field && sortState.dir && !anyDirty()) {
        out = cfg.tree ? applyViewSortTree(out) : (cfg.groupKey ? applyViewSortGrouped(out) : applyViewSort(out));
      }
      return out;
    }
    function anyDirty() { return editIdx >= 0 || Object.keys(dirty).length > 0; }
    function mounted() { return !!tbody(); }
    function syncChrome() { if (cfg.onChrome) cfg.onChrome(anyDirty()); }

    // ── Fold (tree) ──
    // toggleFold flips a parent's fold state and re-renders. On unfold, if the
    // screen's cfg.children fetches lazily (Bills: bill.lines), the fetch fires
    // inside merged()→childrenOf on the re-render; the screen re-renders again
    // when data resolves. Space (Task 4) and the ▸/▾ caret (mouse parity) both
    // route through here.
    function toggleFold(row) {
      if (!cfg.tree || !row) return;
      // open-intent: new open = current CLOSED state (isFolded). Passing
      // !isFolded re-stores the current state and the toggle is a no-op.
      cfg.fold(row, !!cfg.isFolded(row));
      render(row._key);
    }

    // ── Tree parent resolution ──
    // A child row resolves to its parent (Enter/open, fold, x-delete act on
    // the parent). Returns { parent: <row>, parentIdx: <int> } or null.
    function billParentOf(d) {
      if (!cfg.tree || !d) return null;
      var parent, m, i;
      if (d._childOf) {
        parent = rowByKey(d._childOf);
        if (!parent) return null;
      } else {
        parent = d;
      }
      m = merged();
      for (i = 0; i < m.length; i++) {
        if (m[i]._key === parent._key && !m[i]._childOf) return { parent: parent, parentIdx: i };
      }
      return null;
    }
    // DOM: the open child <tr>s that follow a parent <tr> (data-child-of match).
    function childTrsFor(parentTr, parentKey) {
      var out = [], sib = parentTr && parentTr.nextElementSibling;
      while (sib) {
        if (sib.dataset && sib.dataset.childOf === String(parentKey)) out.push(sib);
        else break; // a non-child row ends this bill's block
        sib = sib.nextElementSibling;
      }
      return out;
    }

    // ── Column filters (spec §8) ─────────────────────────────────────────
    // One filter state, two views: per-column ≡ dropdowns (mouse) and the
    // topbar '/…' expression (keyboard) render the SAME state. `colFilters`
    // maps a column field → { op, value }; `filterQ` is the plain-text
    // cross-column query. Both are AND-combined in merged(); edit/dirty rows
    // always bypass (never hidden while edited).
    var colFilters = {};
    var toolbarEl = null;
    var headersWired = false;
    var ddEl = null;
    // Drop any stray dropdown left by a prior instance on soft-nav re-exec.
    Array.prototype.forEach.call(document.querySelectorAll('.fb-col-filter-dd'), function (e) { e.remove(); });

    function colByName(field) {
      for (var i = 0; i < cfg.columns.length; i++) if (cfg.columns[i].field === field) return cfg.columns[i];
      return null;
    }
    function filterableCols() { return cfg.columns.filter(function (c) { return c.filterType; }); }
    function hasFilterSurface() { return !!cfg.filter || filterableCols().length > 0; }
    function hasColFilters() { return Object.keys(colFilters).length > 0; }
    function anyFilterActive() { return !!filterQ || hasColFilters(); }

    // ── Predicates ──
    function colMatches(row, col, f) {
      var v = row[col.field];
      if (col.filterType === 'text') {
        return String(v == null ? '' : v).toLowerCase().indexOf(String(f.value).toLowerCase()) !== -1;
      }
      if (col.filterType === 'list') {
        return String(v == null ? '' : v) === String(f.value);
      }
      if (col.filterType === 'date') {
        var dv = String(v == null ? '' : v).slice(0, 10);
        var fv = String(f.value).slice(0, 10);
        if (!dv || !fv) return false;
        if (f.op === '<') return dv < fv;
        if (f.op === '>') return dv > fv;
        if (f.op === '<=') return dv <= fv;
        if (f.op === '>=') return dv >= fv;
        return dv === fv; // 'on'
      }
      if (col.filterType === 'amount') {
        var nv = Number(v);
        if (!isFinite(nv)) return false;
        var av = Number(f.value);
        if (!isFinite(av)) return false;
        switch (f.op) {
          case '>': return nv > av;
          case '<': return nv < av;
          case '=': return nv === av;
          case '>=': return nv >= av;
          case '<=': return nv <= av;
        }
        return false;
      }
      return true;
    }
    function applyColFilters(row) {
      for (var f in colFilters) {
        var col = colByName(f);
        if (col && !colMatches(row, col, colFilters[f])) return false;
      }
      return true;
    }

    // ── Box expression <-> state ──
    // Plain tokens (no field:) join into filterQ; `field:value` qualifiers map
    // to colFilters. Operator syntax: amount:>100, amount:<=50, date:<2026-07,
    // date:>=2026-01-01. Quoted values keep spaces: partner_name:"Acme Corp".
    function tokenize(str) {
      var out = [], i = 0, s = String(str || ''), n = s.length, cur = '';
      function push() { if (cur) { out.push(cur); cur = ''; } }
      while (i < n) {
        var ch = s[i];
        if (ch === '"') { i++; while (i < n && s[i] !== '"') { cur += s[i]; i++; } i++; continue; }
        if (/\s/.test(ch)) { push(); while (i < n && /\s/.test(s[i])) i++; continue; }
        cur += ch; i++;
      }
      push();
      return out;
    }
    function buildBoxExpr() {
      var parts = [];
      if (filterQ) parts.push(filterQ);
      Object.keys(colFilters).forEach(function (f) {
        var cf = colFilters[f], col = colByName(f);
        if (!col || !cf) return;
        if (col.filterType === 'text' || col.filterType === 'list') parts.push(f + ':' + cf.value);
        else parts.push(f + ':' + cf.op + cf.value);
      });
      return parts.join(' ');
    }
    function parseBoxExpr(str) {
      colFilters = {};
      var plain = [];
      tokenize(str).forEach(function (tok) {
        var ci = tok.indexOf(':');
        if (ci <= 0) { plain.push(tok); return; }
        var field = tok.slice(0, ci), rest = tok.slice(ci + 1);
        var col = colByName(field);
        if (!col || !col.filterType || col.filterType === 'screen') { plain.push(tok); return; }
        if (col.filterType === 'amount') {
          var m = rest.match(/^([<>]=?|=)(.+)$/);
          if (!m) { plain.push(tok); return; }
          var v = Number(m[2]);
          if (!isFinite(v)) { plain.push(tok); return; }
          colFilters[field] = { op: m[1], value: v };
        } else if (col.filterType === 'date') {
          var dm = rest.match(/^(<=|>=|<|>)(.+)$/);
          colFilters[field] = { op: dm ? dm[1] : '=', value: dm ? dm[2] : rest };
        } else {
          colFilters[field] = { op: col.filterType === 'list' ? '=' : '~', value: rest };
        }
      });
      filterQ = plain.join(' ');
    }

    // ── Header ≡ buttons ──
    function wireHeaders() {
      if (headersWired) return;
      var table = tbody() && tbody().closest('table');
      if (!table) return;
      var ths = table.querySelectorAll('thead th');
      for (var i = 0; i < cfg.columns.length && i < ths.length; i++) {
        var col = cfg.columns[i], th = ths[i];
        th.setAttribute('data-field', col.field); // canonical field ref (sort + filter)
        // required: true — a * by the heading while a row is being edited.
        if (col.required && !th.querySelector('.fb-star')) th.insertAdjacentHTML('beforeend', '<span class="fb-star-col">&nbsp;' + FB.util.reqStar() + '</span>');
        // Sortable header (Task 5b): ensure a .th-sort arrow span exists AFTER
        // the label and wire the asc→desc→none cycle. Guarded by class so a
        // re-wire on persistent ths doesn't stack handlers / duplicate spans.
        if (col.sortable && !th.classList.contains('fb-th-sortable')) {
          th.classList.add('fb-th-sortable');
          if (!th.querySelector('.th-sort')) {
            var sp = document.createElement('span');
            sp.className = 'th-sort';
            th.appendChild(sp); // appended after the label; collapses when empty
          }
          (function (thEl, field) {
            thEl.addEventListener('click', function (e) {
              if (e.target.closest && e.target.closest('.fb-filter-btn')) return; // filter btn owns its clicks
              if (editIdx >= 0) exitEdit(); // never lose a dirty buffer to a mouse sort
              cycleSort(field);
            });
          })(th, col.field);
        }
        if (!col.filterType || th.querySelector('.fb-filter-btn')) continue;
        th.classList.add('fb-th-filterable');
        th.setAttribute('tabindex', '0');
        (function (thEl, field, label) {
          var btn = document.createElement('span');
          btn.className = 'fb-filter-btn';
          btn.innerHTML = '&#8801;';
          btn.setAttribute('role', 'button');
          btn.setAttribute('title', fbT('Filter by {column}', { column: fbT(label) }));
          btn.addEventListener('click', function (e) {
            e.stopPropagation(); e.preventDefault();
            if (editIdx >= 0) exitEdit(); // never lose a dirty buffer to a mouse filter
            openColDropdown(thEl, field);
          });
          // Right beside the heading, the same in every column (common.css).
          var side = col.align === 'right' ? 'right' : getComputedStyle(thEl).textAlign;
          var lab = document.createElement('span'), wrap = document.createElement('span');
          lab.className = 'fb-th-label'; wrap.className = 'fb-th-wrap';
          while (thEl.firstChild) lab.appendChild(thEl.firstChild);
          wrap.appendChild(lab); wrap.appendChild(btn);
          if (/right|end/.test(side)) { wrap.style.justifyContent = 'flex-end'; thEl.classList.add('fb-th-right'); }
          else if (/center/.test(side)) wrap.style.justifyContent = 'center';
          thEl.appendChild(wrap);
          thEl.classList.add('fb-th-inline');
        })(th, col.field, col.label || col.field);
      }
      headersWired = true;
      syncHeaderState();
      syncSortHeaders();
    }
    function filterSummary(col, cf) {
      if (col.filterType === 'text' || col.filterType === 'list') return String(cf.value);
      return cf.op + ' ' + cf.value;
    }
    function syncHeaderState() {
      var table = tbody() && tbody().closest('table');
      if (!table) return;
      cfg.columns.forEach(function (col) {
        var th = table.querySelector('thead th[data-field="' + col.field + '"]');
        if (!th) return;
        var screenVal = col.filterType === 'screen' ? col.screenFilter.value() : '';
        var active = !!(colFilters[col.field] || screenVal);
        th.classList.toggle('fb-col-filtered', active);
        var btn = th.querySelector('.fb-filter-btn');
        if (btn) {
          btn.classList.toggle('fb-filter-active', active);
          btn.setAttribute('title', active
            ? (screenVal ? fbT('Show all') : fbT(col.label || col.field) + ': ' + filterSummary(col, colFilters[col.field]))
            : fbT('Filter by {column}', { column: fbT(col.label || col.field) }));
        }
      });
    }

    // ── Per-column sort (Task 5b) ──
    // Optional, per-column `sortable: true`. Single-key sort: clicking a
    // sortable header cycles asc → desc → none; `none` clears the sort and
    // restores server (`saved`) order — a re-render, NEVER a re-fetch. The
    // ▲/▼ arrow renders AFTER the label in a `.th-sort` span and collapses
    // when inactive (`.th-sort:empty{display:none}`). Mouse-only (no verb);
    // j/k/G/gg operate on the sorted+filtered sequence. Sort is a VIEW
    // concern: it composes with filters (sorts the filtered set), never
    // mutates `saved`, and is suspended while any row/bill is dirty (same
    // doctrine as the filter bypass — dirty data is never reordered out from
    // under the user). Tree: parents are sorted; children follow their parent.
    function syncSortHeaders() {
      var table = tbody() && tbody().closest('table');
      if (!table) return;
      cfg.columns.forEach(function (col) {
        if (!col.sortable) return;
        var th = table.querySelector('thead th[data-field="' + col.field + '"]');
        if (!th) return;
        var ic = th.querySelector('.th-sort');
        if (!ic) return;
        ic.textContent = (sortState.field === col.field && sortState.dir)
          ? (sortState.dir === 'asc' ? '\u25B2' : '\u25BC') : ''; // ▲ / ▼ / '' (collapses)
      });
    }
    function cycleSort(field) {
      if (sortState.field !== field) { sortState.field = field; sortState.dir = 'asc'; }
      else if (sortState.dir === 'asc') sortState.dir = 'desc';
      else { sortState.field = null; sortState.dir = null; } // none → restore server order
      syncSortHeaders();
      render();
    }
    function sortCmp(col, dir, a, b) {
      var av = a[col.field], bv = b[col.field];
      if (col.type === 'number') { av = Number(av); bv = Number(bv); }
      else { av = String(av == null ? '' : av).toLowerCase(); bv = String(bv == null ? '' : bv).toLowerCase(); }
      if (av < bv) return -dir;
      if (av > bv) return dir;
      return 0;
    }
    function applyViewSort(arr) {
      var col = colByName(sortState.field);
      if (!col) return arr;
      var dir = sortState.dir === 'desc' ? -1 : 1;
      var indexed = arr.map(function (r, i) { return [r, i]; });
      indexed.sort(function (a, b) {
        var c = sortCmp(col, dir, a[0], b[0]);
        return c !== 0 ? c : (a[1] - b[1]); // stable tiebreak (ES5 safety)
      });
      return indexed.map(function (p) { return p[0]; });
    }
    function applyViewSortTree(arr) {
      var col = colByName(sortState.field);
      if (!col) return arr;
      var dir = sortState.dir === 'desc' ? -1 : 1;
      // Group the flat sequence into parent-blocks (a parent + its trailing
      // children); sort blocks by the PARENT's key; children stay attached to
      // their parent (order within a block unchanged).
      var blocks = [], cur = null;
      for (var i = 0; i < arr.length; i++) {
        var r = arr[i];
        if (!r._childOf) { cur = { parent: r, kids: [] }; blocks.push(cur); }
        else if (cur) cur.kids.push(r);
      }
      var ib = blocks.map(function (b, i) { return [b, i]; });
      ib.sort(function (a, b) {
        var c = sortCmp(col, dir, a[0].parent, b[0].parent);
        return c !== 0 ? c : (a[1] - b[1]);
      });
      var out = [];
      ib.forEach(function (p) { out.push(p[0].parent); p[0].kids.forEach(function (k) { out.push(k); }); });
      return out;
    }

    // groupKey sort (2026-08-30): the flat-list analog of applyViewSortTree —
    // rows sort as contiguous blocks by group, a block's position decided by
    // its FIRST row's value for the sort column (mirrors "parent decides
    // block order"), intra-block order unchanged. Requires the incoming
    // array to already be group-contiguous (the report seeds it that way).
    function applyViewSortGrouped(arr) {
      var col = colByName(sortState.field);
      if (!col) return arr;
      var dir = sortState.dir === 'desc' ? -1 : 1;
      var blocks = [], curKey, cur = null;
      for (var i = 0; i < arr.length; i++) {
        var r = arr[i], k = cfg.groupKey(r);
        if (cur === null || k !== curKey) { cur = { first: r, rows: [] }; blocks.push(cur); curKey = k; }
        cur.rows.push(r);
      }
      var ib = blocks.map(function (b, i) { return [b, i]; });
      ib.sort(function (a, b) {
        var c = sortCmp(col, dir, a[0].first, b[0].first);
        return c !== 0 ? c : (a[1] - b[1]);
      });
      var out = [];
      ib.forEach(function (p) { p[0].rows.forEach(function (r) { out.push(r); }); });
      return out;
    }

    // ── Column filter dropdown (mouse path) ──
    // filterType 'screen': the screen does the filtering itself, because it
    // changes more than which rows show (the General Ledger's balances).
    // col.screenFilter = { choices(): [{value, label}], value(): current or '',
    // apply(value) } — '' clears.
    function closeColDropdown() {
      if (ddEl) { ddEl.remove(); ddEl = null; }
      document.removeEventListener('mousedown', onDdOutside, true);
    }
    function onDdOutside(e) { if (ddEl && !ddEl.contains(e.target)) closeColDropdown(); }
    function openColDropdown(th, field) {
      closeColDropdown();
      var col = colByName(field);
      if (!col) return;
      // Clicking ≡ on an already-filtered column clears it (bills UX).
      if (colFilters[field]) { delete colFilters[field]; onFilterChanged(); return; }
      if (col.filterType === 'screen' && col.screenFilter.value()) { col.screenFilter.apply(''); return; }
      var dd = document.createElement('div');
      dd.className = 'fb-col-filter-dd';
      dd.dataset.field = field;
      var ft = col.filterType;

      if (ft === 'text') {
        var inp = document.createElement('input');
        inp.type = 'text'; inp.placeholder = fbT('Type to filter…'); inp.className = 'fb-cf-input';
        function textApply() {
          var v = inp.value.trim();
          if (v) colFilters[field] = { op: '~', value: v };
          closeColDropdown(); onFilterChanged();
        }
        inp.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); textApply(); } // not also the row under the cursor
          else if (e.key === 'Escape') { e.stopPropagation(); closeColDropdown(); }
        });
        dd.appendChild(inp);
        setTimeout(function () { inp.focus(); }, 10);

      } else if (ft === 'date') {
        var opSel = document.createElement('select');
        opSel.className = 'fb-cf-op';
        opSel.innerHTML = '<option value="=">on</option><option value="<">before</option><option value=">">after</option>';
        var dInp = document.createElement('input');
        dInp.type = 'date'; dInp.className = 'fb-cf-input';
        function dateApply() {
          if (dInp.value) colFilters[field] = { op: opSel.value, value: dInp.value };
          closeColDropdown(); onFilterChanged();
        }
        dInp.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); dateApply(); } // not also the row under the cursor
          else if (e.key === 'Escape') { e.stopPropagation(); closeColDropdown(); }
        });
        dInp.addEventListener('change', dateApply);
        dd.appendChild(opSel); dd.appendChild(dInp);
        setTimeout(function () { dInp.focus(); if (dInp.showPicker) dInp.showPicker(); }, 10);

      } else if (ft === 'amount') {
        var aOp = document.createElement('select');
        aOp.className = 'fb-cf-op';
        aOp.innerHTML = '<option value=">">&gt;</option><option value="<">&lt;</option><option value="=">=</option><option value=">=">&ge;</option><option value="<=">&le;</option>';
        var aInp = document.createElement('input');
        aInp.type = 'number'; aInp.step = '0.01'; aInp.placeholder = FB.util.fmtAmt(0); aInp.className = 'fb-cf-input';
        function amtApply() {
          if (aInp.value !== '') {
            var v = Number(aInp.value);
            if (isFinite(v)) colFilters[field] = { op: aOp.value, value: v };
          }
          closeColDropdown(); onFilterChanged();
        }
        aInp.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); amtApply(); } // not also the row under the cursor
          else if (e.key === 'Escape') { e.stopPropagation(); closeColDropdown(); }
        });
        dd.appendChild(aOp); dd.appendChild(aInp);
        setTimeout(function () { aInp.focus(); }, 10);

      } else if (ft === 'screen') {
        var sWrap = document.createElement('div');
        sWrap.className = 'fb-cf-list';
        col.screenFilter.choices().forEach(function (o) {
          var si = document.createElement('div');
          si.className = 'fb-cf-item';
          si.textContent = o.label;
          si.addEventListener('click', function () { closeColDropdown(); col.screenFilter.apply(o.value); });
          sWrap.appendChild(si);
        });
        dd.appendChild(sWrap);

      } else if (ft === 'list') {
        var vals = [];
        saved.forEach(function (r) {
          var v = r[col.field];
          if (v == null || v === '') return;
          v = String(v);
          if (vals.indexOf(v) === -1) vals.push(v);
        });
        vals.sort();
        var wrap = document.createElement('div');
        wrap.className = 'fb-cf-list';
        var clear = document.createElement('div');
        clear.className = 'fb-cf-item fb-cf-clear';
        clear.textContent = 'All (clear filter)';
        clear.addEventListener('click', function () { delete colFilters[field]; closeColDropdown(); onFilterChanged(); });
        wrap.appendChild(clear);
        vals.forEach(function (v) {
          var it = document.createElement('div');
          it.className = 'fb-cf-item';
          it.textContent = v;
          it.addEventListener('click', function () {
            colFilters[field] = { op: '=', value: v };
            closeColDropdown(); onFilterChanged();
          });
          wrap.appendChild(it);
        });
        dd.appendChild(wrap);
      }

      var rect = th.getBoundingClientRect();
      dd.style.position = 'fixed';
      dd.style.top = (rect.bottom + 4) + 'px';
      dd.style.left = Math.max(4, th.classList.contains('fb-th-right') ? rect.right - 220 : Math.min(rect.left, window.innerWidth - 240)) + 'px';
      document.body.appendChild(dd);
      ddEl = dd;
      setTimeout(function () { document.addEventListener('mousedown', onDdOutside, true); }, 0);
    }

    // ── Actions bar (list-level verbs, spec §8) ──
    function ensureToolbar() {
      var table = tbody() && tbody().closest('table');
      if (!table || !table.parentNode || !cfg.actions || !cfg.actions.length) return;
      if (toolbarEl) return;
      // Re-exec safety: drop a stale toolbar left immediately before this table.
      var prev = table.previousElementSibling;
      if (prev && prev.classList.contains('fb-list-toolbar')) prev.remove();
      toolbarEl = document.createElement('div');
      toolbarEl.className = 'fb-list-toolbar';
      var acts = document.createElement('div');
      acts.className = 'fb-list-actions';
      cfg.actions.forEach(function (a) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'fb-list-action-btn';
        b.textContent = a.label;
        b.title = a.label + ' (' + a.key + ')';
        b.addEventListener('click', function () { if (editIdx >= 0) exitEdit(); a.handler(api); });
        acts.appendChild(b);
      });
      toolbarEl.appendChild(acts);
      table.parentNode.insertBefore(toolbarEl, table);
    }

    // ── Topbar mirror (spec §8, unified-search model 2026-07-23) ──
    // The topbar global search is THE one filter input: a value starting with
    // '/' is a screen-limited filter expression for the visible FB.list. This
    // mirrors filter state into it (when the user is not typing in it) so the
    // ≡ dropdowns and the topbar are two views of the same state.
    function syncTopbar() {
      var gs = document.getElementById('tb-global-search');
      if (!gs || document.activeElement === gs) return;
      if (anyFilterActive()) gs.value = '/' + buildBoxExpr();
      else if (gs.value.charAt(0) === '/') gs.value = '';
    }
    function clearAllFilters() {
      colFilters = {}; filterQ = '';
      onFilterChanged();
    }
    function onFilterChanged() { render(); syncHeaderState(); syncSortHeaders(); syncTopbar(); }

    // ── Render ───────────────────────────────────────────────────────────
    // Threshold spec §4: replaces data rows with a spanning message row when
    // the backend reports tooMany. Creating still works (n / the New button) —
    // creating a record shouldn't require seeing existing ones.
    function renderTooMany(total) {
      var tb = tbody();
      if (!tb) return;
      var msg = cfg.list.tooManyMessage
        ? cfg.list.tooManyMessage(total)
        : fbT('{n} rows — too many to display. Apply a filter to narrow this down.', { n: total.toLocaleString() });
      tb.innerHTML = '<tr class="fb-toomany-row"><td colspan="' + (cfg.columns.length + 1) + '">'
        + esc(msg) + '</td></tr>';
    }
    // A rejected load() must not leave the server-rendered "Loading…" row (or
    // stale prior rows) sitting there forever with only a toast as evidence —
    // the toast is easy to miss and nothing else tells the viewer the table
    // never resolved. Same <tr><td colspan> pattern as renderTooMany.
    function renderLoadError(message) {
      var tb = tbody();
      if (!tb) return;
      tb.innerHTML = '<tr class="fb-toomany-row"><td colspan="' + (cfg.columns.length + 1) + '">'
        + esc(message) + '</td></tr>';
    }
    // ── New button (2026-11-30; replaced the "+ Add entry" row) ──────────
    // The mouse way to create: "+ New account" at the right end of the
    // page's tab bar when this list lives in a tab panel (shown only while
    // that panel is active), else on a small toolbar above the table. Same
    // path as `n`. One button per list (Settings → Access shows two).
    var newBtnEl = null;
    function ensureNewButton() {
      if (!canAdd) return;
      var tb = tbody();
      var table = tb && tb.closest('table');
      if (!table) return;
      if (newBtnEl && document.body.contains(newBtnEl)) return;
      var old = document.querySelector('.fb-new-btn[data-list="' + cfg.keysId + '"]');
      if (old) old.remove();
      newBtnEl = document.createElement('button');
      newBtnEl.type = 'button';
      newBtnEl.className = 'btn-sm fb-new-btn';
      newBtnEl.setAttribute('data-list', cfg.keysId);
      var h = newHint();
      h = fbT(h);   // #333
      newBtnEl.textContent = '+ ' + h.charAt(0).toUpperCase() + h.slice(1);
      newBtnEl.addEventListener('click', function () {
        if (window.FB && FB.keys && FB.keys.setFocus) FB.keys.setFocus(cfg.keysId);
        if (editIdx >= 0) exitEdit();
        newRow();
      });
      var panel = table.closest('.tab-panel');
      var tabs = panel && document.querySelector('#page-main .tabs, .tabs');
      if (panel && tabs) {
        var group = tabs.querySelector('.fb-new-btns');
        if (!group) { group = document.createElement('div'); group.className = 'fb-new-btns'; tabs.appendChild(group); }
        group.appendChild(newBtnEl);
        var sync = function () { newBtnEl.hidden = !panel.classList.contains('active'); };
        sync();
        if (window.MutationObserver) new MutationObserver(sync).observe(panel, { attributes: true, attributeFilter: ['class'] });
        return;
      }
      var bar = toolbarEl;
      if (!bar) {
        var prev = table.previousElementSibling;
        if (prev && prev.classList.contains('fb-list-toolbar')) bar = prev;
        else { bar = document.createElement('div'); bar.className = 'fb-list-toolbar'; table.parentNode.insertBefore(bar, table); }
      }
      bar.appendChild(newBtnEl);
    }
    function defaultDisplay(v, c) {
      if (v === null || v === undefined || v === '') return '<span class="pe-ro">—</span>';
      // A date column with no display of its own shows the user's date
      // style, short form, full ISO on hover (docs/UI.md — Dates).
      if (c && (c.type === 'date' || c.filterType === 'date') && /^\d{4}-\d{2}-\d{2}/.test(String(v))) {
        return '<span style="white-space:nowrap" title="' + esc(String(v).slice(0, 10)) + '">' + esc(FB.util.fmtDateShort(v)) + '</span>';
      }
      return esc(String(v));
    }
    // cellHint: one-line cut + hover text (docs/UI.md — Overflow, Hover hints).
    function cutDefault(c) {
      if (c.cut === true) return true;
      if (c.cut === false || c.ro === 'always' || c.align) return false;
      return (!c.type || c.type === 'text') && c.filterType === 'text';
    }
    function cellHint(c, raw, d, html) {
      var cut = cutDefault(c);
      var tip = '';
      if (c.hint) {
        tip = typeof c.hint === 'function' ? c.hint(raw, d) : (window.FB && FB.hint ? FB.hint.byKind(c.hint, raw, d) : '');
      } else if (cut && raw != null && raw !== '' && (typeof raw === 'string' || typeof raw === 'number')) {
        tip = String(raw);
      }
      // No hover on a cell that shows nothing (GL's account column on
      // transaction rows carries the code but displays blank).
      if (tip && !String(html).replace(/<[^>]*>/g, '').trim()) tip = '';
      var t = tip ? ' title="' + esc(tip) + '"' : '';
      if (cut) return '<span class="fb-cut"' + t + '>' + html + '</span>';
      return t ? '<span' + t + '>' + html + '</span>' : html;
    }
    // ── Selection (cfg.select, 2026-12-10) ─────────────────────────────
    var sel = {}, selAnchor = null, selBar = null;
    function selCan(d) { return !!(cfg.select && d && !d._childOf && !d._isNew && (!cfg.select.can || cfg.select.can(d))); }
    function selCount() { return Object.keys(sel).length; }
    function selRows() { return merged().filter(function (d) { return sel[d._key] && selCan(d); }); }
    function selBox(d) {
      // A row that can't be selected keeps an empty slot the checkbox's
      // size, so the first column lines up on every row (2026-12-10: the
      // checkbox on draft bills only pushed those rows sideways).
      if (!selCan(d)) return (cfg.select && d && !d._childOf) ? '<span class="fb-sel-slot" aria-hidden="true"></span>' : '';
      return '<input type="checkbox" class="fb-sel" data-sel-key="' + esc(String(d._key)) + '"' + (sel[d._key] ? ' checked' : '')
        + ' title="' + esc(fbT('Select (v) — Shift-click selects a range')) + '" aria-label="' + esc(fbT('Select')) + '" tabindex="-1">';
    }
    function ensureSelBar() {
      if (!cfg.select || selBar) return;
      var tb = tbody(); var table = tb && tb.closest('table');
      if (!table || !table.parentNode) return;
      selBar = document.createElement('div');
      selBar.className = 'fb-sel-bar';
      selBar.hidden = true;
      selBar.innerHTML = '<b class="fb-sel-count"></b>'
        + (cfg.select.verbs || []).map(function (v) {
          return '<a class="fb-tag" data-sel-verb="' + esc(v.key) + '" title="' + esc(fbT('{verb} the selected rows ({key})', { verb: fbT(v.label), key: v.key })) + '">' + esc(fbT('{verb} selected', { verb: fbT(v.label) })) + '</a>';
        }).join('')
        + '<a class="fb-tag" data-sel-clear="1" title="' + esc(fbT('Clear the selection (Esc)')) + '">' + esc(fbT('Clear selection')) + '</a>';
      table.parentNode.insertBefore(selBar, table);
      selBar.addEventListener('click', function (e) {
        var b = e.target.closest('[data-sel-verb]');
        if (b) { var v = (cfg.select.verbs || []).filter(function (x) { return x.key === b.dataset.selVerb; })[0]; if (v) runSelVerb(v); return; }
        if (e.target.closest('[data-sel-clear]')) clearSel();
      });
    }
    function syncSel() {
      if (!cfg.select) return;
      ensureSelBar();
      var n = selCount();
      if (selBar) { selBar.hidden = n === 0; selBar.querySelector('.fb-sel-count').textContent = n + ' selected'; }
      var tb = tbody();
      if (tb) Array.from(tb.querySelectorAll('input.fb-sel')).forEach(function (cb) { cb.checked = !!sel[cb.dataset.selKey]; });
    }
    function toggleSel(key) { if (sel[key]) delete sel[key]; else sel[key] = true; selAnchor = key; syncSel(); }
    function clearSel() { sel = {}; selAnchor = null; syncSel(); }
    function selectAll() { merged().forEach(function (d) { if (selCan(d)) sel[d._key] = true; }); syncSel(); }
    function selectRange(fromKey, toKey, on) {
      var keys = merged().filter(selCan).map(function (d) { return String(d._key); });
      var a = keys.indexOf(String(fromKey)), z = keys.indexOf(String(toKey));
      if (a < 0 || z < 0) { toggleSel(toKey); return; }
      keys.slice(Math.min(a, z), Math.max(a, z) + 1).forEach(function (k) { if (on) sel[k] = true; else delete sel[k]; });
      selAnchor = toKey;
      syncSel();
    }
    function pruneSel() {
      Object.keys(sel).forEach(function (k) { var d = rowByKey(k); if (!selCan(d)) delete sel[k]; });
      syncSel();
    }
    function runSelVerb(v) {
      var rs = selRows();
      if (!rs.length) { if (window.FB && FB.status) FB.status.show(fbT('Nothing selected.'), true); return; }
      if (editIdx >= 0) exitEdit();
      v.run(rs, api);
    }
    function selSelVerb(key) { return cfg.select && selCount() ? (cfg.select.verbs || []).filter(function (v) { return v.key === key; })[0] : null; }
    if (cfg.select) {
      // Checkbox clicks (capture: ahead of the row's own click, which would
      // move the cursor or enter edit). Only this list's live instance acts —
      // a soft-nav re-create replaces it in `instances`.
      document.addEventListener('mousedown', function (e) {
        if (e.shiftKey && e.target.closest && e.target.closest('input.fb-sel') && tbody() && tbody().contains(e.target)) e.preventDefault(); // no text selection
      }, true);
      document.addEventListener('click', function (e) {
        var cb = e.target.closest && e.target.closest('input.fb-sel');
        if (!cb || !tbody() || !tbody().contains(cb) || instances.indexOf(api) < 0) return;
        e.stopPropagation();
        var key = cb.dataset.selKey;
        if (e.shiftKey && selAnchor !== null && String(selAnchor) !== key) selectRange(selAnchor, key, !sel[key]);
        else toggleSel(key);
        setTimeout(function () { cb.blur(); }, 0);
      }, true);
      // Esc clears a selection first (window capture: before the page's own Esc).
      window.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape' || !selCount() || instances.indexOf(api) < 0) return;
        if (cfg.active && !cfg.active()) return;
        if (document.querySelector('.fb-modal-overlay') || editIdx >= 0) return;
        var a = document.activeElement;
        if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && !a.classList.contains('fb-sel')) return;
        e.preventDefault(); e.stopPropagation();
        clearSel();
      }, true);
    }

    function rowHtml(d, i) {
      // Tree: a child row delegates its cell layout to cfg.childRowHtml. The
      // framework owns the <tr> shell (data-idx for nav, data-child-of, dirty
      // class) so the screen only writes cell HTML. Children render a different
      // layout from parents (Bills: description / expense-account / amount /
      // VAT-code / GST-amount) per the ratified contract.
      if (cfg.tree && d._childOf) {
        var parent = rowByKey(d._childOf);
        var inner = cfg.childRowHtml ? cfg.childRowHtml(parent, d, i) : '';
        return '<tr data-idx="' + i + '" data-child-of="' + esc(String(d._childOf)) + '"'
          + (d._dirty ? ' class="row-dirty"' : '') + '>' + inner + '</tr>';
      }
      var cells = cfg.columns.map(function (c, ci) {
        var raw = d[c.field];
        var v = c.display ? c.display(raw, d) : defaultDisplay(raw, c);
        v = cellHint(c, raw, d, v);
        if (d._dirty) v = '<span class="dirty-val">' + v + '</span>';
        // Tree: fold caret leads the first cell (▸ folded / ▾ open). Mouse
        // parity for Space.
        var caret = (cfg.tree && ci === 0)
          ? '<span class="fb-fold" data-fold="1" title="' + esc(fbT('Toggle fold')) + '" aria-label="' + esc(fbT('Toggle fold')) + '">' + (cfg.isFolded(d) ? '&#9656;' : '&#9662;') + '</span>'
          : '';
        return '<td data-field="' + c.field + '"' + (c.align ? ' style="text-align:' + c.align + '"' : '') + '>' + caret + (ci === 0 ? selBox(d) : '') + v + '</td>';
      }).join('');
      var actions = d._dirty
        ? '<a class="chip chip-ok" title="' + esc(fbT('Save')) + '" aria-label="' + esc(fbT('Save')) + '" data-act="write">✓</a> <a class="chip chip-cancel" title="' + esc(fbT('Revert')) + '" aria-label="' + esc(fbT('Revert')) + '" data-act="revert">✕</a>'
        : '';
      // rowVerbs (A3j §4.4): per-row verb affordances — rendered only on rows
      // whose predicate passes (mouse parity for the key bindings registered
      // in registerKeys). The screen's affordance(d) returns chip HTML tagged
      // data-act="verb:<key>"; wireChips resolves it back to the verb.
      if (!d._dirty && cfg.rowVerbs) {
        cfg.rowVerbs.forEach(function (v) {
          if (v.when(d)) actions += (actions ? ' ' : '') + v.affordance(d);
        });
      }
      // rowAffordances(d): screen-owned mouse chips whose keys the screen
      // already binds itself (Bills' ✓ pay / ≈ write off) — rendered in the
      // Actions cell like rowVerbs, but with no framework key binding.
      if (!d._dirty && cfg.rowAffordances) {
        var ra = cfg.rowAffordances(d);
        if (ra) actions += (actions ? ' ' : '') + ra;
      }
      return '<tr' + (d._dirty ? ' class="row-dirty"' : '') + ' data-idx="' + i + '" data-key="' + esc(String(d._key)) + '"'
        + (cfg.rowStyle ? ' style="' + cfg.rowStyle(d) + '"' : '') + '>'
        + cells + (cfg.noActions ? '' : '<td class="row-actions">' + actions + '</td>') + '</tr>';
    }
    function wireChips(tb) {
      Array.from(tb.querySelectorAll('[data-act]')).forEach(function (a) {
        a.addEventListener('click', function (e) {
          e.stopPropagation();
          var tr = a.closest('tr');
          var i = +tr.dataset.idx;
          if (a.dataset.act === 'write') writeAt(i);
          else if (a.dataset.act === 'revert') revertAt(i);
          else if (a.dataset.act === 'exit') exitEdit();
          else if (a.dataset.act.indexOf('verb:') === 0) {
            // rowVerbs affordance click (A3j §4.4): resolve the verb by key,
            // re-check its predicate against the clicked row, then run it.
            // Two rowVerbs entries may share a key (row-kind-gated, e.g.
            // Inbox's proposal 'x' vs orphan 'x') — pick the one whose
            // predicate actually matches the clicked row, not just the first
            // entry with that key.
            var vkey = a.dataset.act.slice(5);
            var sv = selSelVerb(vkey);
            if (sv) { runSelVerb(sv); return; }   // a selection: the chip acts on it
            var row = merged()[i];
            var verb = (cfg.rowVerbs || []).filter(function (v) { return v.key === vkey && row && v.when(row); })[0];
            if (verb) { if (editIdx >= 0) exitEdit(); verb.run(api, row); }
          }
        });
      });
    }
    // A list that rendered in a hidden tab has its cursor placed but not drawn
    // (render() is quiet when FB.keys isn't on this list). Draw it when the tab
    // opens, or no row looks selected and the first j goes to row 2.
    var watchedTable = null;
    function drawCursorWhenShown(tb) {
      var table = tb.closest('table');
      if (!table || table === watchedTable || !window.ResizeObserver) return;
      watchedTable = table;
      var shown = !!tb.offsetParent;
      new ResizeObserver(function () {
        var was = shown; shown = !!tb.offsetParent;
        if (was || !shown || !nav || !(window.FB && FB.keys && FB.keys.isFocused(cfg.keysId))) return;
        var cur = nav.current();
        if (!cur || !cur.classList.contains(cfg.focusClass || 'nav-row-focus')) nav.set(cur || navRows()[0] || null);
      }).observe(table);
    }

    function render(focusKey) {
      var tb = tbody();
      if (!tb) return;
      drawCursorWhenShown(tb);
      // Cursor preservation (2026-07-24, owner): a BARE render() — async
      // child-fetch resolution, chrome refresh — must not move the cursor.
      // Capture the focused row's key BEFORE the rebuild destroys the <tr>;
      // a dropped new row lands on the last row (ADD_ROW). Explicit focusKey
      // callers (save/revert/nav) are untouched.
      var preserveKey = null;
      if (focusKey == null) {
        var curTr = tb.querySelector('tr.' + (cfg.focusClass || 'nav-row-focus'));
        if (curTr && curTr.dataset && curTr.dataset.key != null) preserveKey = curTr.dataset.key;
      }
      wireHeaders();
      if (cfg.actions) ensureToolbar();
      ensureNewButton();
      var m = merged();
      tb.innerHTML = m.map(rowHtml).join('');
      // Empty state (#330): an empty list says what to do (cfg.empty), and
      // a filter that hides every row says so instead of a blank table.
      if (!m.length && loadedOnce) {
        // Only when there ARE rows the filter hides (a default filter on an
        // empty list still gets the what-to-do message).
        var filtered = !!(filterQ || hasColFilters()) && saved.length > 0;
        var emptyHtml = filtered ? esc(fbT('Nothing matches the filter.'))
          : (typeof cfg.empty === 'function' ? cfg.empty() : (cfg.empty || ''));
        if (emptyHtml) tb.innerHTML = '<tr class="fb-empty-row"><td colspan="' + (cfg.columns.length + 2) + '">' + emptyHtml + '</td></tr>';
      }
      if (cfg.select) syncSel();
      // Stray caret (2026-10-04): destroying the edit <input> (Esc, write,
      // revert) leaves a collapsed selection parked in the cell the input
      // used to occupy — activeElement is BODY, mode NORMAL, yet the browser
      // draws a blinking text caret in the read-only cell. Normal mode must
      // never show a caret, so drop a collapsed selection that landed inside
      // this tbody. Scoped to tbody + collapsed so a deliberate text
      // selection (copying a cell) or one elsewhere on the page is untouched.
      try {
        var sel = window.getSelection && window.getSelection();
        if (sel && sel.rangeCount && sel.isCollapsed && sel.anchorNode && tb.contains(sel.anchorNode)) sel.removeAllRanges();
      } catch (e) {}
      rows().forEach(function (tr) {
        tr.addEventListener('click', function (e) {
          // Tree: ▸/▾ caret toggles fold (mouse parity for Space). Stops
          // propagation so the same click does not also enter edit.
          if (cfg.tree && e.target.closest && e.target.closest('.fb-fold')) {
            e.stopPropagation();
            var fd = merged()[+tr.dataset.idx];
            if (fd) toggleFold(fd);
            return;
          }
          if (nav) nav.set(tr);
          // Multi-region focus (2026-09-16): a click into this list should
          // also redirect the NEXT keypress here, not just move this list's
          // own cursor — otherwise clicking a row in a second simultaneously-
          // active list (e.g. Settings/Access's API Tokens grid, stacked
          // under the grants list) visibly focuses that row but j/k still
          // moves the OTHER list, since dispatch order hadn't changed.
          if (window.FB && FB.keys && FB.keys.setFocus) FB.keys.setFocus(cfg.keysId);
          var td = e.target.closest('td');
          if (!td || td.classList.contains('row-actions')) return;
          var d = merged()[+tr.dataset.idx];
          if (cfg.tree) return; // tree lists are read-only (#315)
          if (cfg.editable && d && !cfg.editable(d)) return; // read-only row
          enterEdit(+tr.dataset.idx, td.dataset.field || undefined);
        });
      });
      wireChips(tb);
      if (nav) {
        var effKey = focusKey != null ? focusKey : preserveKey;
        // ADD_ROW (a discarded or vanished new row): the cursor goes to the
        // last row, where the new row was.
        var target = focusKey === ADD_ROW ? (navRows().slice(-1)[0] || null)
          : (effKey != null ? tb.querySelector('tr[data-key="' + effKey + '"]') : null);
        // Multi-region focus (2026-09-16): every list auto-selects its own
        // first row on render regardless of which list FB.keys is actually
        // dispatching to — quiet (no visible highlight) unless this IS that
        // list, so two simultaneously-active lists on one screen (Settings/
        // Access's grants + API Tokens grids) don't both show a highlighted
        // row before anything has actually moved focus between them.
        var isFocused = !(window.FB && FB.keys && FB.keys.isFocused) || FB.keys.isFocused(cfg.keysId);
        nav.set(target || navRows()[0] || null, !isFocused); // vanished row → first row
      }
      // onChrome also fires per-render (filter changes re-render): screens
      // with render-dependent chrome (Bills' single-ccy column) stay correct.
      syncChrome();
    }

    // ── Edit ─────────────────────────────────────────────────────────────
    // Per-row editor resolution (attribute/value grids): a column's `editor`
    // fn returns the editor props for THIS row (type/options/step/nullable/
    // uppercase); column-level props are the fallback. Used by editCell and
    // every harvest site so a "Value" column can switch between text, number,
    // checkbox and select per row.
    function colEditor(c, d) {
      var ov = c.editor ? (c.editor(d) || {}) : {};
      return {
        type: ov.type || c.type,
        options: ov.options !== undefined ? ov.options : c.options,
        step: ov.step !== undefined ? ov.step : c.step,
        nullable: ov.nullable !== undefined ? ov.nullable : c.nullable,
        uppercase: ov.uppercase !== undefined ? ov.uppercase : c.uppercase
      };
    }
    function editCell(c, d) {
      var val = d[c.field];
      if (c.ro === 'always') return c.display ? c.display(val, d) : defaultDisplay(val, c);
      if (c.ro === 'saved' && !d._isNew) {
        return '<span class="pe-ro">' + esc(val == null ? '' : String(val)) + '</span>';
      }
      var ed = colEditor(c, d);
      var cls = 'fb-e-' + c.field;
      var w = c.width ? ' style="width:' + c.width + 'px"' : '';
      if (ed.type === 'checkbox') {
        return '<input type="checkbox" class="' + cls + '"' + (val ? ' checked' : '') + '>';
      }
      if (ed.type === 'date') {
        return '<input type="date" class="' + cls + '" value="' + esc(val || '') + '"' + w + '>';
      }
      if (ed.type === 'time') {
        return '<input type="time" class="' + cls + '" value="' + esc(val || '') + '"' + w + '>';
      }
      if (ed.type === 'number') {
        return '<input type="number" data-plain class="' + cls + '" value="' + (val != null ? val : 0) + '"'
          + (ed.step ? ' step="' + ed.step + '"' : '') + w + '>';
      }
      if (ed.type === 'select') {
        // options may be a function (a list that loads later — 2026-12-10:
        // the array was assumed and the edit row threw "map is not a function").
        var optSrc = typeof ed.options === 'function' ? ed.options() : ed.options;
        var opts = (optSrc || []).map(function (o) {
          var v = typeof o === 'string' ? o : o.value;
          var label = typeof o === 'string' ? (o || '- none -') : o.label;
          return '<option value="' + esc(v) + '"' + (v === (val || '') ? ' selected' : '') + '>' + esc(label) + '</option>';
        }).join('');
        return '<select class="' + cls + '"' + w + '>' + opts + '</select>';
      }
      return '<input type="text" class="' + cls + '" value="' + esc(val == null ? '' : String(val)) + '"' + w
        + (ed.uppercase ? ' data-oninput="fbUpper(this)"' : '') + '>';
    }
    function harvestCell(c, d, tr, buf) {
      var inp = tr.querySelector('.fb-e-' + c.field);
      if (!inp) { buf[c.field] = d[c.field]; return; } // ro column: keep
      var ed = colEditor(c, d);
      if (ed.type === 'checkbox') buf[c.field] = inp.checked;
      else if (ed.type === 'number') buf[c.field] = parseFloat(inp.value) || 0;
      else if (ed.type === 'select') buf[c.field] = ed.nullable ? (inp.value || null) : inp.value;
      else { var v = inp.value.trim(); buf[c.field] = ed.uppercase ? v.toUpperCase() : v; }
    }
    function editable(c, d) { return !(c.ro === 'saved' && !d._isNew) && c.ro !== 'always'; }

    function markEditing() {
      var table = tbody() && tbody().closest('table');
      if (table) table.classList.toggle('fb-editing', editIdx >= 0);
    }
    function enterEdit(idx, field) {
      if (cfg.tree) return; // tree lists are read-only (#315)
      if (editIdx === idx) return;
      var d0 = merged()[idx];
      if (!d0) return;
      if (cfg.editable && !cfg.editable(d0)) return; // read-only row (e.g. ECB rate)
      if (editIdx >= 0) exitEdit(); // click-away: exit, dirty buffer kept
      var d = merged()[idx];
      var tr = rows()[idx];
      if (!d || !tr) return;
      editIdx = idx;
      editKey = d._key;
      markEditing();
      tr.innerHTML = cfg.columns.map(function (c) {
        return '<td data-field="' + c.field + '"' + (c.align ? ' style="text-align:' + c.align + '"' : '') + '>' + editCell(c, d) + '</td>';
      }).join('')
        + '<td class="row-actions"><a class="chip chip-ok" title="' + esc(fbT('Save')) + '" aria-label="' + esc(fbT('Save')) + '" data-act="write">✓</a> '
        + '<a class="chip chip-cancel" title="' + esc(fbT('Cancel')) + '" aria-label="' + esc(fbT('Cancel')) + '" data-act="exit">✕</a></td>';
      wireChips(tbody());
      tr.classList.add('row-editing');
      cfg.columns.forEach(function (c) {
        if (c.attach && editable(c, d)) {
          var inp = tr.querySelector('.fb-e-' + c.field);
          if (inp) c.attach(inp, tr);
        }
      });
      // j / k move through an open choice (select) like ↓ / ↑, as they move
      // through lists everywhere else (2026-12-13). Other letters still jump
      // to the option that starts with them.
      Array.prototype.forEach.call(tr.querySelectorAll('select'), function (sel) {
        sel.addEventListener('keydown', function (e) {
          if (e.ctrlKey || e.metaKey || e.altKey || (e.key !== 'j' && e.key !== 'k')) return;
          e.preventDefault();
          e.stopPropagation();
          var i = sel.selectedIndex + (e.key === 'j' ? 1 : -1);
          if (i < 0 || i >= sel.options.length) return;
          sel.selectedIndex = i;
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        });
      });
      if (window.FB && FB.mode) FB.mode.set('INSERT');
      window.fbEditActive = true;
      var f = (field && cfg.columns.some(function (c) { return c.field === field && editable(c, d); }))
        ? field : cfg.firstField(d._isNew);
      var target = tr.querySelector('.fb-e-' + f) || tr.querySelector('input,select');
      if (target) { target.focus(); if (target.select) target.select(); }
      syncChrome();
    }

    // Esc: harvest inputs into the dirty buffer — NEVER saves. An untouched
    // new row vanishes; a saved row restored to its values drops its buffer.
    function exitEdit() {
      if (editIdx < 0) return;
      var d = merged()[editIdx];
      var tr = rows()[editIdx];
      var vanished = false; // untouched new row discarded → cursor to the last row
      if (d && tr) {
        // Seed the buffer with the row's own props FIRST (per-row editor
        // shapes, readonly, server display strings) so a dirty row keeps its
        // identity — then harvest the editable column inputs over it.
        var buf = Object.assign({}, d);
        cfg.columns.forEach(function (c) { harvestCell(c, d, tr, buf); });
        if (d._isNew) {
          if (!cfg.isBlank(buf)) dirty[d._key] = Object.assign(buf, { isNew: true });
          else { delete dirty[d._key]; vanished = true; } // nothing from nothing
        } else {
          var s = null;
          for (var i = 0; i < saved.length; i++) if (saved[i]._key === d._key) s = saved[i];
          if (s && cfg.same(buf, s)) delete dirty[d._key];
          else dirty[d._key] = Object.assign(buf, { isNew: false });
        }
      }
      var key = d ? d._key : null;
      editIdx = -1;
      editKey = null;
      markEditing();
      if (window.FB && FB.mode) FB.mode.set('NORMAL');
      window.fbEditActive = false;
      render(vanished ? ADD_ROW : key);
      syncChrome();
    }

    // ── Write / revert / delete / new ────────────────────────────────────
    function writeAt(idx) {
      if (editIdx >= 0) exitEdit();
      var d = merged()[idx];
      if (!d || !d._dirty) return Promise.resolve(true);
      var err = cfg.validate(d);
      if (err) { msg(err, true); return Promise.resolve(false); }
      // Optional pre-save hook (e.g. show "Downloading FX rates..." in the
      // status bar before a potentially long blocking save round-trip).
      if (typeof cfg.save.onSaveStart === 'function') {
        try { cfg.save.onSaveStart(d); } catch (e) { /* non-fatal */ }
      }
      // cfg.save.run(d): a screen-owned save (a per-browser preference that
      // never reaches the server) — a promise of the same { data } / { error }.
      var saving = typeof cfg.save.run === 'function' ? Promise.resolve(cfg.save.run(d)) : post(cfg.save.action, cfg.save.body(d));
      return saving.then(function (res) {
        var dd = res.data || res;
        if ((dd && dd.error) || res.error) { msg(dd.error || res.error, true); return false; } // stays dirty
        delete dirty[d._key];
        // Optional post-save hook: receives the server response and may
        // return a custom status message; otherwise default to 'Saved'.
        if (typeof cfg.save.onSaved === 'function') {
          var custom = cfg.save.onSaved(d, res);
          msg(custom || 'Saved', false);
        } else {
          msg('Saved', false);
        }
        load(cfg.save.focusKey ? cfg.save.focusKey(d, dd) : d._key);
        return true;
      }).catch(function (e) { msg(e.message, true); return false; });
    }

    function revertAt(idx) {
      if (editIdx >= 0) exitEdit();
      var d = merged()[idx];
      if (!d || !d._dirty) return;
      delete dirty[d._key];
      render(d._isNew ? ADD_ROW : d._key); // discarded new row → cursor to the last row
      syncChrome();
    }

    function deleteFocused() {
      var idx = focusedIdx();
      if (idx < 0) return;
      var d = merged()[idx];
      if (!d) return;
      // Tree: x on any row deletes the parent via cfg.del (Bills drafts).
      if (cfg.tree) {
        var res = billParentOf(d);
        if (!res) return;
        var parent = res.parent;
        if (parent._isNew) { delete dirty[parent._key]; render(ADD_ROW); syncChrome(); return; }
        if (!cfg.del) return;
        if (cfg.deletable && !cfg.deletable(parent)) return;
        FB.modal.open({
          title: cfg.del.confirm(parent),
          buttons: [
            { label: 'Cancel', onClick: function (api) { api.close(); } },
            { label: 'Delete', danger: true, onClick: function (api) {
                api.close();
                post(cfg.del.action, cfg.del.body(parent)).then(function (r2) {
                  var dd = r2.data || r2;
                  if ((dd && dd.error) || r2.error) { msg(dd.error || r2.error, true); return; }
                  delete dirty[parent._key];
                  msg(typeof cfg.del.deleted === 'function' ? cfg.del.deleted(parent) : (cfg.del.deleted || 'Deleted'), false);
                  load();
                }).catch(function (e) { msg(e.message, true); });
              } }
          ]
        });
        return;
      }
      if (d._isNew) { delete dirty[d._key]; render(ADD_ROW); syncChrome(); return; }
      if (!cfg.del) return;
      if (cfg.deletable && !cfg.deletable(d)) return; // read-only row (e.g. ECB rate)
      FB.modal.open({
        title: cfg.del.confirm(d),
        buttons: [
          { label: 'Cancel', onClick: function (api) { api.close(); } },
          { label: 'Delete', danger: true, onClick: function (api) {
              api.close();
              post(cfg.del.action, cfg.del.body(d)).then(function (res) {
                var dd = res.data || res;
                if ((dd && dd.error) || res.error) { msg(dd.error || res.error, true); return; } // verbatim (INVALID_STATE etc.)
                delete dirty[d._key];
                msg(typeof cfg.del.deleted === 'function' ? cfg.del.deleted(d) : (cfg.del.deleted || 'Deleted'), false);
                load();
              }).catch(function (e) { msg(e.message, true); });
            } }
        ]
      });
    }

    function newRow() {
      if (!canAdd) return; // fixed-row register (canAdd: false) — create is impossible
      if (cfg.onNew) { cfg.onNew(); return; } // create happens elsewhere (Bills → /bill/new)
      if (editIdx >= 0) exitEdit();
      var key = '_new_' + (++newN);
      dirty[key] = Object.assign(cfg.blank(), { isNew: true });
      render(key);
      // New rows append at the bottom. Look the
      // index up by key — an active filter could otherwise mis-target row 0.
      var m = merged(), idx = -1;
      for (var i = 0; i < m.length; i++) if (m[i]._key === key && !m[i]._childOf) { idx = i; break; }
      if (idx >= 0) enterEdit(idx, cfg.firstField(true));
      if (window.FB && FB.track && cfg.track) FB.track.create(cfg.track);
    }

    // ── Load ─────────────────────────────────────────────────────────────
    function load(focusKey) {
      if (!tbody()) return Promise.resolve();
      // cfg.list.fetch (A3j §4.4): a screen-owned promise of raw rows — for
      // registers that merge multiple action calls (Journal: proposals +
      // posted batches). Takes precedence over url/action.
      var p = cfg.list.fetch
        ? cfg.list.fetch()
        : cfg.list.url
        ? fetch(cfg.list.url()).then(function (r) { return r.json(); })
        : post(cfg.list.action, cfg.list.body ? cfg.list.body() : {});
      return p.then(function (rowsRaw) {
        // The API wrapper returns { ok: true, data: <handler_result> }.
        // Unwrap to the handler result first — it's either a bare array (old
        // screens) or { data: [...], total, tooMany? } (threshold-enabled screens).
        var res = (rowsRaw && rowsRaw.data != null && typeof rowsRaw.data === 'object' && !Array.isArray(rowsRaw.data))
          ? rowsRaw.data   // { data, total, tooMany? }
          : rowsRaw;       // bare array or other
        // Threshold spec §4: if the backend reports tooMany, render the block
        // message instead of rows. saved = [] so nothing can be dirty.
        if (res && res.tooMany) {
          saved = [];
          renderTooMany(res.total);
          syncChrome();
          if (cfg.onLoaded) cfg.onLoaded(saved);
          return;
        }
        var rowsData = res.data || res;
        saved = (Array.isArray(rowsData) ? rowsData : []).map(cfg.list.map);
        loadedOnce = true;
        render(focusKey);
        if (cfg.select) pruneSel();
        hasRendered = true;
        syncChrome();
        if (cfg.onLoaded) cfg.onLoaded(saved);
        // ?new=1 auto-activate: on first load, if the URL carries new=1 and
        // this list can add rows, call newRow() to enter the add-entry flow.
        // The param is consumed (removed from URL) so only the first list
        // that loads — the deep-linked tab — gets it.
        if (!autoNewFired && canAdd) {
          try {
            var sp = new URLSearchParams(window.location.search);
            if (sp.get('new') === '1') {
              autoNewFired = true;
              sp.delete('new');
              var qs = sp.toString();
              history.replaceState(history.state, '', qs ? '?' + qs : location.pathname);
              newRow();
            }
          } catch (e2) {}
        }
      }).catch(function (e) {
        // Never fail silently: an unreachable backend must not read as an
        // empty register (owner 2026-07-27 — "COA shows no accounts" was a
        // dead API server, not missing data). One status channel, like saves.
        console.error('FB.list load:', e);
        var text = fbT('Load failed: {reason}', { reason: e && e.message ? e.message : fbT('server unreachable') });
        msg(text, true);
        // The toast alone can be missed — and without this, a rejected fetch
        // leaves the server-rendered "Loading…" row (or stale prior rows)
        // sitting there forever, indistinguishable from a slow request.
        renderLoadError(text);
      });
    }

    // ── Cursor + field movement ──────────────────────────────────────────
    function focusedIdx() {
      var tr = nav && nav.current();
      if (!tr) return -1;
      var i = +tr.dataset.idx;
      return isNaN(i) ? -1 : i;
    }
    // Does Enter edit the focused row? Tree lists
    // are read-only (#315); otherwise cfg.editable decides per row.
    function canEditFocused() {
      var tr = nav && nav.current();
      if (cfg.tree) return false;
      var d = focusedRow();
      return !!d && (!cfg.editable || !!cfg.editable(d));
    }
    // The focused row's drill link, if any: the row's data-href, else the
    // first anchor in it.
    function focusedLink() {
      var tr = nav && nav.current();
      if (!tr) return null;
      var h = tr.getAttribute('data-href');
      if (h) return h;
      var a = tr.querySelector('a[href]');
      return a ? a.getAttribute('href') : null;
    }
    // Does x delete something on the focused row? (Tree: the parent.)
    function canDeleteFocused() {
      if (!cfg.del) return false;
      var d = focusedRow();
      if (!d) return false;
      if (cfg.tree && d._childOf) d = rowByKey(d._childOf);
      if (!d) return false;
      if (d._isNew) return true;
      return !cfg.deletable || !!cfg.deletable(d);
    }
    function focusedDirty() {
      var idx = focusedIdx();
      var d = idx >= 0 ? merged()[idx] : null;
      return !!(d && d._dirty);
    }
    // Local focusedRow (Task 4): the focused merged() row, or null on the add
    // row / empty list. Tree bindings (Space fold, `a` add-child) resolve the
    // focused bill through this.
    function focusedRow() { var i = focusedIdx(); return i >= 0 ? merged()[i] : null; }
    // "n" hint: cfg.newHint, else derived from the add-row label
    // ('+ Add bill' → 'new bill').
    function newHint() {
      if (cfg.newHint) return cfg.newHint;
      var l = String(cfg.label || '').replace(/^\+\s*/, '').replace(/^add\s+/i, '').trim();
      return l ? 'new ' + l.toLowerCase() : 'new';
    }
    // Does Enter open something on the focused row? (cfg.openRow, gated per
    // row by cfg.canOpen.) Tree rows open their parent's destination.
    function canOpenFocused() {
      if (!cfg.openRow) return false;
      var d = focusedRow();
      if (!d) return false;
      if (cfg.tree) { var res = billParentOf(d); d = res ? res.parent : null; }
      return !!d && !d._isNew && !d._dirty && (!cfg.canOpen || !!cfg.canOpen(d));
    }
    // Enter = OPEN (A3j §4.4) or edit. Enter never folds (2026-11-30): Space
    // is the only fold key, so on a tree row with no destination Enter does
    // nothing rather than meaning "fold" on some lists and "open" on others.
    function openFocused() {
      var tr = nav && nav.current();
      var idx = focusedIdx();
      var d = idx >= 0 ? merged()[idx] : null;
      if (cfg.tree) {
        if (canOpenFocused()) cfg.openRow(billParentOf(d).parent);
        return;
      }
      if (canOpenFocused()) { cfg.openRow(d); return; }
      if (d && cfg.editable && !cfg.editable(d)) return;
      enterEdit(idx >= 0 ? idx : 0);
    }
    // Enter: the next field; on the last one it ends editing, like Esc.
    function advanceField() {
      var tr = rows()[editIdx];
      if (!tr) return;
      var inputs = Array.from(tr.querySelectorAll('input,select')).filter(function (el) { return !el.disabled && el.type !== 'hidden'; });
      var i = inputs.indexOf(document.activeElement);
      if (i >= 0 && i < inputs.length - 1) { inputs[i + 1].focus(); if (inputs[i + 1].select) inputs[i + 1].select(); }
      else exitEdit();
    }
    function tabSticky(e) {
      var tr = rows()[editIdx];
      if (!tr) return false;
      var inputs = Array.from(tr.querySelectorAll('input,select'));
      if (!inputs.length) return false;
      var i = inputs.indexOf(document.activeElement);
      return e.shiftKey ? i === 0 : i === inputs.length - 1;
    }

    // ── Keys ─────────────────────────────────────────────────────────────
    function firstEditInput() {
      var tr = rows()[editIdx];
      return tr ? tr.querySelector('input,select') : null;
    }
    function lastEditInput() {
      var tr = rows()[editIdx];
      if (!tr) return null;
      var inputs = tr.querySelectorAll('input,select');
      return inputs.length ? inputs[inputs.length - 1] : null;
    }
    var ddOpen = function () { return !!(window.FB && FB.dropdown && FB.dropdown.isOpen()); };
    var bindings = [
      // A search box that is part of the page, not of a row being edited (the
      // Inbox's partner rows): the list is in NORMAL, but the open menu comes
      // first (fb-form parity).
      { key: 'ArrowDown', mode: 'NORMAL', when: ddOpen, run: function () { FB.dropdown.move(1); } },
      { key: 'ArrowUp', mode: 'NORMAL', when: ddOpen, run: function () { FB.dropdown.move(-1); } },
      { key: 'Enter', mode: 'NORMAL', when: ddOpen, run: function () { FB.dropdown.pick(); } },
      { key: 'Tab', mode: 'NORMAL', when: ddOpen, swallow: false, preventDefault: false, run: function () { FB.dropdown.pick(); } },
      { key: 'Escape', mode: 'NORMAL', when: ddOpen, run: function () { FB.dropdown.close(); } },
      // Auto-continue at the boundary (2026-09-16): nav.move() returns false
      // when this list's cursor was already at the top/bottom row — that's
      // the cue to hand off to whichever OTHER active list is next in that
      // direction (FB.keys.advanceRegion), rather than the key silently
      // doing nothing. A single-list screen never has anywhere to hand off
      // to (advanceRegion no-ops), so this is a no-behavior-change there.
      // When BOTH decline, this really is the top/bottom of every navigable
      // region on the page — force the real scroll container the rest of
      // the way (nav.scrollToTop/Bottom) so the page's own header/KPI-strip/
      // tabs come back too, not just the column headers (already guaranteed
      // separately by common.css's sticky-<thead> rule regardless of scroll
      // position — the two fixes are complementary, not alternatives).
      { key: 'j', mode: 'NORMAL', hint: 'navigate', paletteEligible: false,
        run: function () {
          if (nav.move(1)) return;
          if (window.FB && FB.keys && FB.keys.advanceRegion && FB.keys.advanceRegion(1)) return;
          if (nav.scrollToBottom) nav.scrollToBottom();
        } },
      { key: 'k', mode: 'NORMAL', hint: 'navigate', paletteEligible: false,
        run: function () {
          if (nav.move(-1)) return;
          if (window.FB && FB.keys && FB.keys.advanceRegion && FB.keys.advanceRegion(-1)) return;
          if (nav.scrollToTop) nav.scrollToTop();
        } },
      // Enter (2026-11-23, i retired 2026-11-30): the hinted bindings carry a
      // `when` that says whether the key does something on the focused row
      // RIGHT NOW (the help overlay lists only bindings whose `when` passes).
      // It ends in an unhinted catch-all with the same run, so a key whose
      // guard fails is still swallowed here instead of reaching common.js.
      { key: 'Enter', mode: 'NORMAL', hint: 'open', paletteEligible: false,
        when: canOpenFocused, run: openFocused },
      { key: 'Enter', mode: 'NORMAL', hint: 'edit', paletteEligible: false, when: canEditFocused, run: openFocused },
      // A read-only row that carries a link (report registers: data-href or a
      // doc-link anchor) opens it, so Enter drills like a click (ia-spec §10).
      { key: 'Enter', mode: 'NORMAL', hint: 'open', paletteEligible: false,
        when: function () { return !cfg.tree && !cfg.openRow && !canEditFocused() && !!focusedLink(); },
        run: function () { var h = focusedLink(); if (window.fbNavigate) fbNavigate(h); else window.location.href = h; } },
      { key: 'Enter', mode: 'NORMAL', paletteEligible: false, run: openFocused },
      { key: 'w', mode: 'NORMAL', hint: 'write', when: focusedDirty, run: function () { var i = focusedIdx(); if (i >= 0) writeAt(i); } },
      { key: 'u', mode: 'NORMAL', hint: 'undo', when: focusedDirty, run: function () { var i = focusedIdx(); if (i >= 0) revertAt(i); } },
      // G/gg: cursor to bottom/top AND page to absolute bottom/top (Bills parity —
      // scrollIntoView 'nearest' alone under-scrolls long lists in #page-main).
      // G stays here (cursor to last row + scroll #page-main to bottom). The
      // gg sequence (top + first row) is now owned by fb-core.js's unified
      // g-prefix state machine (K1): fb-list registers its first-row behavior
      // via FB.nav.onGG below, so fb-core's `gg` calls nav.first() on whichever
      // list is visible. The old per-instance _gPending is deleted.
      { key: 'G', mode: 'NORMAL', paletteEligible: false, run: function () {
          nav.last();
          // Absolute bottom on BOTH scroll containers, next frame — the row
          // paint's scrollIntoView must not cancel the page scroll (owner
          // K1 review 2026-07-28).
          requestAnimationFrame(function () {
            var pm = document.getElementById('page-main');
            if (pm) pm.scrollTo(0, pm.scrollHeight);
            window.scrollTo(0, document.documentElement.scrollHeight);
          });
        } },
      // ── INSERT: dropdown open (dropdown-specific bindings precede general ones —
      // FB.keys takes the FIRST binding whose key+mode+when match) ──
      { key: 'ArrowDown', mode: 'INSERT', when: ddOpen, run: function () { FB.dropdown.move(1); } },
      { key: 'ArrowUp', mode: 'INSERT', when: ddOpen, run: function () { FB.dropdown.move(-1); } },
      { key: 'Enter', mode: 'INSERT', when: ddOpen, run: function () { FB.dropdown.pick(); } },
      { key: 'Tab', mode: 'INSERT', when: ddOpen, swallow: false, preventDefault: false,
        run: function (e) {
          FB.dropdown.pick();
          if (e.shiftKey ? document.activeElement === firstEditInput() : document.activeElement === lastEditInput()) e.preventDefault();
        } },
      { key: 'Escape', mode: 'INSERT', when: ddOpen, run: function () { FB.dropdown.close(); } },
      // ── INSERT: dropdown closed — ArrowDown on a dropdown field opens the list ──
      { key: 'ArrowDown', mode: 'INSERT', when: function (e) { return !ddOpen() && FB.dropdown && FB.dropdown.attachable(e.target); },
        run: function (e) { FB.dropdown.openFull(e.target); } },
      // ── INSERT: general ──
      { key: 'Escape', mode: 'INSERT', hint: 'exit edit', paletteEligible: false, run: exitEdit },
      { key: 'Enter', mode: 'INSERT', run: advanceField },
      { key: 'Tab', mode: 'INSERT', when: tabSticky, run: function () {} },
      { key: 'Tab', mode: 'INSERT', swallow: false, preventDefault: false, run: function () {} }
    ];
    // n = new (2026-11-30): same create path as the New button (or
    // cfg.onNew). Only bound when the list can add, so a fixed-row register
    // leaves `n` to the page-level fallback (fb-core.js _pageNew).
    if (canAdd) {
      bindings.push({ key: 'n', mode: 'NORMAL', hint: newHint(), paletteEligible: false,
        run: function () { if (editIdx >= 0) exitEdit(); newRow(); } });
    }
    if (cfg.del) {
      bindings.splice(4, 0, { key: 'x', mode: 'NORMAL', hint: 'delete', when: canDeleteFocused, run: deleteFocused });
    }
    if (hasFilterSurface()) {
      // Esc peels one layer at a time (never writes): open filter dropdown →
      // close it; active filters → clear them; otherwise inert (falls through).
      // Esc is the only clear-filters key ('c' was retired 2026-11-24).
      bindings.push({ key: 'Escape', mode: 'NORMAL', paletteEligible: false, when: function () { return !!ddEl; }, run: closeColDropdown });
      bindings.push({ key: 'Escape', mode: 'NORMAL', hint: 'clear filters', paletteEligible: false, when: anyFilterActive, run: clearAllFilters });
    }
    if (cfg.actions) {
      cfg.actions.forEach(function (a) {
        bindings.push({ key: a.key, mode: 'NORMAL', hint: a.label, run: function () { if (editIdx >= 0) exitEdit(); a.handler(api); } });
      });
    }
    if (cfg.tree) {
      // Space = EXPAND/COLLAPSE (vim fold semantics, Task 4): toggles the bill
      // under the cursor — on a parent folds that bill, on a child folds its
      // parent. Mouse
      // parity is the ▸/▾ caret in rowHtml. Enter never folds (2026-11-30): it
      // opens the parent's destination (cfg.openRow) or does nothing.
      // ~ is a silent alias for Space when no ~ binding exists on the page
      // ( Partners ~ toggle-active, Reports ~ comparison, etc.). The alias is
      // NOT shown in the help overlay — Space is the documented key.
      bindings.push({ key: ' ', mode: 'NORMAL', hint: 'Expand/Collapse',
        when: function () { return !!focusedRow(); },
        run: function () {
          var d = focusedRow();
          if (d) toggleFold(d._childOf ? rowByKey(d._childOf) : d);
        } });
      // Silent ~ alias for expand/collapse — only fires if no page-level ~
      // binding matched first (extraBindings are prepended, so page verbs
      // win in _matchBinding's first-match order). No hint → not in overlay.
      bindings.push({ key: '~', mode: 'NORMAL', paletteEligible: false,
        when: function () { return !!focusedRow(); },
        run: function () {
          var d = focusedRow();
          if (d) toggleFold(d._childOf ? rowByKey(d._childOf) : d);
        } });
    }
    function registerKeys() {
      if (!(window.FB && FB.keys)) return;
      nav = FB.nav.create({ rows: navRows, focusClass: cfg.focusClass || 'nav-row-focus', onFocus: cfg.onFocus || undefined });
      // K1: register this instance's gg first-row behavior with fb-core's
      // unified g-prefix machine. Guard: hidden tab panels (settings mounts
      // six FB.list instances) must no-op — offsetParent is null under
      // display:none.
      if (FB.nav.onGG) FB.nav.onGG(function () {
        var tb = tbody();
        if (!tb || !tb.offsetParent) return;
        nav.first();
      });
      if (FB.keys.unregister) FB.keys.unregister(cfg.keysId);
      var all = bindings.slice();
      // rowVerbs (A3j §4.4): per-row verb predicates — each gets a NORMAL-mode
      // binding that resolves the FOCUSED row through the predicate; a declined
      // predicate falls through to any built-in on the same key. Prepend ahead
      // of built-ins; screen extraBindings still prepend these (screens win).
      if (cfg.rowVerbs) {
        var rvb = cfg.rowVerbs.map(function (v) {
          return { key: v.key, mode: 'NORMAL', hint: v.label,
            paletteEligible: v.paletteEligible !== undefined ? v.paletteEligible : true,
            when: function () { var d = focusedRow(); return !!(d && v.when(d)); },
            run: function () {
              var d = focusedRow();
              if (!d || !v.when(d)) return;
              if (editIdx >= 0) exitEdit();
              v.run(api, d);
            } };
        });
        all = rvb.concat(all);
      }
      // Screen bindings PREPEND the built-ins (Task 6f): FB.keys takes the
      // first key+mode+when match, so screen verbs (Bills' p/x/I, pay-row
      // Enter/Esc) override same-key built-ins; built-ins remain the fallback
      // when a screen binding's `when` guard declines. Non-overlapping screen
      // keys (Vendors ~, FX f) are unaffected.
      if (cfg.extraBindings) all = cfg.extraBindings(api).concat(all);
      // Selection (cfg.select): v / V, and each verb's key while something is
      // selected — ahead of everything, so with a selection y means "approve
      // the selection"; with none, the key falls through to the row verb.
      if (cfg.select) {
        var sb = [
          { key: 'v', mode: 'NORMAL', hint: 'select', when: function () { return selCan(focusedRow()); },
            run: function () { var d = focusedRow(); if (selCan(d)) toggleSel(d._key); } },
          { key: 'V', mode: 'NORMAL', hint: 'select all', when: function () { return merged().some(selCan); }, run: selectAll },
        ];
        (cfg.select.verbs || []).forEach(function (v) {
          sb.push({ key: v.key, mode: 'NORMAL', hint: v.label.toLowerCase() + ' selected', paletteEligible: false,
            when: function () { return selCount() > 0; }, run: function () { runSelVerb(v); } });
        });
        all = sb.concat(all);
      }
      FB.keys.register(cfg.keysId, {
        active: cfg.active,
        // spec §8: a list's note (cfg.hint) — shown in the ? overlay under
        // this list's keys (it went to the removed sidebar until 2026-12-01).
        note: cfg.hint || '',
        // Anything editable here right now? (? overlay's "While editing".)
        // Tree lists are read-only; a list that creates elsewhere (onNew)
        // only counts its own editable rows.
        editsSomething: function () {
          if (cfg.tree) return false;
          if (canAdd && !cfg.onNew) return true;
          return merged().some(function (d) { return !cfg.editable || cfg.editable(d); });
        },
        getMode: function () { return editIdx >= 0 ? 'INSERT' : 'NORMAL'; },
        bindings: all,
        // Multi-region focus (2026-09-16): called by FB.keys.advanceRegion
        // when a neighboring active list hands off focus to this one after
        // running out of rows in the direction the user was moving — dir>0
        // (was moving down/forward) selects this list's FIRST row so the
        // hand-off continues in the same direction instead of jumping to
        // wherever this list's cursor was last left; dir<0 selects the LAST.
        focusEdge: function (dir) {
          var rs = navRows();
          if (!rs.length || !nav) return;
          nav.set(dir > 0 ? rs[0] : rs[rs.length - 1]);
        },
        // Multi-region focus (2026-09-16): called when this list LOSES
        // focus to another active region (FB.keys.setFocus/advanceRegion) —
        // undraws the highlight without moving the cursor, so a list that
        // isn't the current keyboard target doesn't keep showing one
        // alongside the region that actually is.
        unfocus: function () { if (nav) nav.blur(); }
      });
    }
    wireLeaveGuard();

    var api = {
      keysId: cfg.keysId,
      load: load,
      render: render,
      anyDirty: anyDirty,
      mounted: mounted,
      clearFilters: clearAllFilters,
      hasFilterSurface: hasFilterSurface,
      anyFilterActive: anyFilterActive,
      visible: function () { var t = tbody(); return !!(t && t.offsetParent); },
      // Topbar-routed filter expression (unified-search model): parse + apply
      // without touching the topbar input the user is typing in.
      applyFilterExpr: function (str) {
        parseBoxExpr(str || '');
        render();
        syncHeaderState();
      },
      filterExpr: function () { return buildBoxExpr(); },
      setFilter: function (q) {
        filterQ = q || ''; // plain-text portion only — column filters are preserved
        if (editIdx >= 0) { editIdx = -1; editKey = null; markEditing(); if (window.FB && FB.mode) FB.mode.set('NORMAL'); window.fbEditActive = false; }
        render();
        syncHeaderState();
        syncTopbar();
        syncChrome();
      },
      nav: function () { return nav; },
      focusedRow: focusedRow,
      selected: selRows,           // cfg.select: the selected rows
      clearSelection: function () { clearSel(); },
      rowByKey: rowByKey, // tree: resolve _childOf → parent row (screen verbs)
      writeFocused: function () { var i = focusedIdx(); return i >= 0 ? writeAt(i) : Promise.resolve(false); },
      writeAllDirty: writeAllDirty,
      discardAll: discardAll
    };
    registerKeys();
    // Toolbar + New button up front, so they show even while the list sits in
    // a setup/empty state that never renders rows (Exchange Rates with no
    // currency, Bills with no periods). Toolbar first: ensureToolbar drops a
    // stray toolbar before the table, which would take the button with it.
    try { if (cfg.actions) ensureToolbar(); ensureNewButton(); } catch (e) {}

    // K5: register a page-level coverage provider returning the list's root
    // table element (the <table> wrapping cfg.tbody). Page-level — cleared by
    // resetPage on soft-nav. The table is the coverage root for every button,
    // select and input rendered by FB.list inside it.
    if (window.FB && FB.coverage) FB.coverage.addProvider(function () {
      try {
        var tb = tbody();
        return tb ? [tb.closest('table') || tb] : [];
      } catch (e) { return []; }
    });

    instances.push(api);
    return api;

    // Write every dirty row in sequence (leave-guard Save). Resolves true
    // only when ALL writes succeeded.
    function writeAllDirty() {
      var keys = Object.keys(dirty);
      var chain = Promise.resolve(true);
      keys.forEach(function (k) {
        chain = chain.then(function (ok) {
          if (!ok) return false;
          var m = merged();
          for (var i = 0; i < m.length; i++) if (m[i]._key === k) return writeAt(i);
          return true;
        });
      });
      return chain;
    }

    function discardAll() {
      if (editIdx >= 0) { editIdx = -1; editKey = null; markEditing(); if (window.FB && FB.mode) FB.mode.set('NORMAL'); window.fbEditActive = false; }
      dirty = {};
      render();
      syncChrome();
    }
  }

  // ── Shared leave-guard (spec §4): one modal for every FB.list on the page ──
  // K2: rendered through FB.modal (keyboard contract §7 — Esc = Stay, never
  // saves; w = write & leave; u = undo & leave — the w/u keys mirror the
  // list's own write/undo doctrine, button keys show in the buttons).
  var leaveWired = false;
  function dirtyInstances() {
    return instances.filter(function (i) { return i.mounted() && i.anyDirty(); });
  }
  function openLeaveModal(proceed) {
    FB.modal.open({
      title: fbT('Unsaved changes'),
      body: fbT('Rows have unsaved changes.'),
      onCancel: function () { /* Stay — navigation cancelled, buffers kept */ },
      buttons: [
        { label: 'Save', primary: true, key: 'w', hint: 'write & leave', onClick: function (api) {
            var chain = Promise.resolve(true);
            dirtyInstances().forEach(function (i) {
              chain = chain.then(function (ok) { return ok ? i.writeAllDirty() : false; });
            });
            chain.then(function (ok) {
              if (ok) { api.close(); proceed(); }
              else api.error(fbT('Some rows could not be saved — fix them or Discard.'));
            });
          } },
        { label: 'Discard', danger: true, key: 'u', hint: 'undo & leave', onClick: function (api) {
            dirtyInstances().forEach(function (i) { i.discardAll(); });
            api.close();
            proceed();
          } },
        { label: fbT('Keep editing'), onClick: function (api) { api.close(); } }
      ]
    });
  }
  function wireLeaveGuard() {
    if (leaveWired) return;
    leaveWired = true;
    // Leave-veto for {/} page navigation (common.js consults this before fbNavigate).
    window.fbBeforeTabSwitch = function (href) {
      if (!dirtyInstances().length) return true;
      openLeaveModal(function () { fbNavigate(href, { force: true }); });
      return false;
    };
    // Links come the same way (common.js). Closing or reloading the tab is the
    // browser's own question.
    window.addEventListener('beforeunload', function (e) { if (dirtyInstances().length) { e.preventDefault(); e.returnValue = ''; } });
  }

  // Shared confirm-and-run for a selection verb (2026-12-10): one dialog
  // listing what will happen, then each row in turn, then one status line
  // saying how many went through and why any didn't.
  //   opts.rows, opts.verb ('Approve'), opts.past ('Approved'), opts.noun
  //   ('suggestion'), opts.itemText(row), opts.note ({ required, label,
  //   placeholder } | null), opts.danger, opts.extraHtml, opts.collect() →
  //   extra (read before the dialog closes), opts.run(row, { note, extra }) →
  //   Promise of the action's response ({ ok, error }), opts.done(okRows, failed).
  function bulk(opts) {
    var rows = opts.rows || [];
    if (!rows.length) { FB.status.show(fbT('Nothing selected.'), true); return; }
    // #333: whole sentences with placeholders (no verb+"ing", no noun+"s"):
    // they translate. The tab says what kind of rows these are.
    var n = rows.length, verb = fbT(opts.verb), past = fbT(opts.past || opts.verb);
    var list = rows.slice(0, 15).map(function (r) { return '<div>' + esc(opts.itemText ? opts.itemText(r) : (r.description || r.name || '')) + '</div>'; }).join('')
      + (n > 15 ? '<div>' + esc(fbT('… and {n} more', { n: n - 15 })) + '</div>' : '');
    FB.modal.open({
      title: fbTn('{verb} {n} selected row?|{verb} {n} selected rows?', n, { verb: verb }),
      body: '<div style="font-size:0.8125rem;line-height:1.6;max-height:300px;overflow:auto">' + list + '</div>' + (opts.extraHtml || ''),
      noteInput: opts.note || undefined,
      buttons: [
        { label: fbT('{verb} all', { verb: verb }), primary: !opts.danger, danger: !!opts.danger, requiresConfirm: true, key: 'Enter',
          onClick: function (mapi) {
            var note = opts.note ? ((mapi.confirmValue() || '').trim() || undefined) : undefined;
            var extra = opts.collect ? opts.collect() : undefined;
            mapi.close();
            var okRows = [], failed = [];
            (function step(i) {
              if (i >= n) {
                FB.status.show(failed.length
                  ? fbT('{past}: {ok} of {n} — {failed} failed: {first}', { past: past, ok: okRows.length, n: n, failed: failed.length, first: failed[0] })
                  : fbT('{past}: {ok} of {n}', { past: past, ok: okRows.length, n: n }), failed.length > 0);
                if (opts.done) opts.done(okRows, failed);
                return;
              }
              var r = rows[i];
              FB.status.show(fbT('Working… {i} of {n}', { i: i + 1, n: n }));
              Promise.resolve().then(function () { return opts.run(r, { note: note, extra: extra }); })
                .then(function (res) {
                  if (!res || res.ok === false || res.error) failed.push((opts.itemText ? opts.itemText(r) : '') + ': ' + ((res && res.error) || fbT('failed')));
                  else okRows.push(r);
                })
                .catch(function (e) { failed.push((opts.itemText ? opts.itemText(r) : '') + ': ' + (e && e.message || e)); })
                .then(function () { step(i + 1); });
            })(0);
          } },
        { label: fbT('Cancel'), onClick: function (mapi) { mapi.close(); } }
      ],
      onCancel: function () {}
    });
  }

  window.FB = window.FB || {};
  FB.list = {
    create: create,
    bulk: bulk,
    // Threshold spec §4: the shared constant — page-level list.body() reads this
    // and includes it in every request so the backend has no copy of its own (§3).
    threshold: LIST_THRESHOLD,
    // Page-level guard API: in-page tab switches use the same modal as page nav.
    anyDirty: function () { return dirtyInstances().length > 0; },
    guard: function (proceed) { openLeaveModal(proceed); },
    // Unified-search routing (2026-07-23): the topbar global search routes
    // '/…' expressions to the currently visible filterable list instance.
    visible: function () {
      for (var i = 0; i < instances.length; i++) {
        var inst = instances[i];
        if (inst.mounted() && inst.visible() && inst.hasFilterSurface()) return inst;
      }
      return null;
    }
  };
})();
