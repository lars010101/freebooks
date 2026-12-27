
(function() {
  // ── P0-2 transitional: error-envelope normalizer ─────────────────────────
  // Server now returns failures as HTTP 4xx/5xx with
  //   { ok:false, error:{ code, message, details? } }
  // Legacy handlers expect `res.error` to be a STRING (they assign it to
  // textContent) and read data via `res.data || res`. Rewriting the body here
  // keeps all of them working: error object → message string (details.errors
  // joined when present — that array carried the specific messages pre-P0-2).
  // Pages read `res.error` (text) and `res.errorInfo` (code, English text,
  // details), never `res.error.message`: it is undefined here, and the reason
  // for a refusal was lost that way (2026-12-25, api/test/page-errors.test.js).
  // TRANSITIONAL: remove once all call sites migrate to an envelope-native
  // fbApi helper (roadmap P1-3 shared UI core).
  var _fbOrigFetch = window.fetch.bind(window);
  window.fetch = function(url, opts) {
    var isApi = typeof url === 'string' && (url.indexOf('/api/') === 0 || url === '/api');
    // /api/:company/report?type=... returns HTML (or, for type=sie, a binary
    // attachment) — never the {ok,error} JSON envelope this wrapper exists to
    // normalize. Forcing r.json() on it (below) silently turns the real body
    // into the literal string "null" (JSON.stringify of the failed-parse
    // fallback). ia-restructure-3-spec.md §1's fetch-and-cache report loader
    // (reports-hub.js, accounting.js's Integrity tab, payables.js's Aging/
    // Control tabs) hit exactly this — passthrough it unwrapped.
    var isReportFetch = isApi && url.indexOf('/report?') !== -1;
    if (!isApi || isReportFetch) return _fbOrigFetch(url, opts);
    return _fbOrigFetch(url, opts).then(function(r) {
      // A file (the tax return's .sru) is not the JSON envelope: as it is.
      if (r.ok && !/json/i.test(r.headers.get('content-type') || '')) return r;
      return r.json().catch(function() { return null; }).then(function(body) {
        if (body && body.ok === false && body.error && typeof body.error === 'object') {
          var e = body.error;
          // For code that branches on the kind of error; the text is body.error.
          body.errorInfo = { code: e.code, en: e.en || e.message, details: e.details };
          body.error = (e.details && Array.isArray(e.details.errors) && e.details.errors.length)
            ? e.details.errors.join('; ')
            : (e.message || fbT('Request failed ({status})', { status: r.status }));
        }
        return { ok: r.ok, status: r.status, headers: r.headers,
                 json: function() { return Promise.resolve(body); },
                 text: function() { return Promise.resolve(JSON.stringify(body)); } };
      });
    });
  };

  // ── Theme ──
  // SVG icons, not emoji/dingbat characters (2026-09-10) — the fallback font
  // used for some Unicode symbols (found on the density/theme/download
  // glyphs specifically) rendered 3px lower than the other topbar icons
  // despite identical button CSS; SVGs are immune to that class of bug
  // since they're centered as shapes, not text subject to font metrics.
  var SUN_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="12" cy="12" r="4" stroke="currentColor" stroke-width="1.6"/></svg>';
  var MOON_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M21 12.79A9 9 0 1111.21 3a7 7 0 009.79 9.79z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>';
  function fbApplyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    // Account menu row (the theme lives there, not as its own topbar button).
    var item = document.getElementById('fb-theme-item');
    if (item) item.innerHTML = (t === 'dark' ? SUN_SVG : MOON_SVG) + '<span>' + fbT(t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode') + '</span>';
  }
  window.fbApplyTheme = fbApplyTheme;  // exposed for fbToggleTheme() (the Account menu's theme row)
  window.fbToggleTheme = function() {
    var cur = document.documentElement.getAttribute('data-theme') || 'light';
    var next = cur === 'dark' ? 'light' : 'dark';
    localStorage.setItem('fb-theme', next);
    fbApplyTheme(next);
  };
  fbApplyTheme(localStorage.getItem('fb-theme') || 'light');

  // ── Density (docs/UI.md — compact default, comfortable optional) ──
  // SVG icons, see the theme block above for why (same font-fallback bug).
  var DENSITY_COMPACT_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 5h16M4 10h16M4 15h16M4 20h16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  var DENSITY_COMFORTABLE_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 5h16M4 12h16M4 19h16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  function fbApplyDensity(d) {
    if (d === 'comfortable') document.documentElement.setAttribute('data-density', 'comfortable');
    else document.documentElement.removeAttribute('data-density');
    var item = document.getElementById('fb-density-item');
    if (item) item.innerHTML = (d === 'comfortable' ? DENSITY_COMPACT_SVG : DENSITY_COMFORTABLE_SVG) + '<span>' + fbT(d === 'comfortable' ? 'Switch to compact density' : 'Switch to comfortable density') + '</span>';
  }
  window.fbApplyDensity = fbApplyDensity;  // exposed for fbToggleDensity() (the Account menu's density row)
  window.fbToggleDensity = function() {
    var cur = document.documentElement.getAttribute('data-density') === 'comfortable' ? 'comfortable' : 'compact';
    var next = cur === 'comfortable' ? 'compact' : 'comfortable';
    localStorage.setItem('fb-density', next);
    fbApplyDensity(next);
  };
  fbApplyDensity(localStorage.getItem('fb-density') || 'compact');

  // ── Load company display name ──
  (function() {
    var coId = (document.getElementById('app-shell') || {}).dataset && document.getElementById('app-shell').dataset.company;
    if (!coId) return;
    fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ action:'company.list', companyId: coId }) })
    .then(function(r){ return r.json(); })
    .then(function(res){
      var cos = res.data || res || [];
      if (!Array.isArray(cos)) return;
      var co = cos.find(function(c){ return c.company_id === coId; });
      var name = co && (co.company_name || co.name);
      if (name) {
        var el = document.querySelector('.fb-sl-company');
        if (el) el.textContent = name;
        // Avatar mark (topbar-chrome-spec.md mockup's .tb-mark) — the
        // company's own first letter, same source name, same moment it's
        // known; no separate fetch needed.
        var mark = document.getElementById('tb-company-mark');
        if (mark) mark.textContent = name.trim().charAt(0).toUpperCase();
      }
    })
    .catch(function(){});
  })();

  // ── Company switcher ──
  // onReady(opened) is optional — invoked after the open path completes
  // (sync when already loaded, async after the company.list fetch resolves).
  // `opened` is true when the dropdown is now open, false when it was closed.
  // Used by the C keyboard switcher (fb-core.js) to set the initial
  // highlight once the option rows exist.
  window.fbToggleCompany = function(e, onReady) {
    if (e) e.stopPropagation();
    var dd = document.getElementById('tb-company-dropdown');
    if (!dd) { if (onReady) onReady(false); return; }
    var open = dd.style.display !== 'none';
    dd.style.display = open ? 'none' : '';
    if (open) { if (onReady) onReady(false); return; }
    if (!dd._loaded) {
      dd._loaded = true;
      var coId2 = (document.getElementById('app-shell') || {}).dataset && document.getElementById('app-shell').dataset.company;
      fetch('/api/action', { method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ action:'company.list', companyId: coId2 || '' }) })
      .then(function(r){ return r.json(); })
      .then(function(res){
        var cos = res.data || res || [];
        if (!Array.isArray(cos) || !cos.length) { dd.innerHTML='<div class="tb-company-opt" style="color:var(--text-muted)">' + esc(fbT('No other companies')) + '</div>'; }
        else {
          dd.innerHTML = cos.map(function(c){
            return '<a class="tb-company-opt" href="/'+c.company_id+'">'+(c.company_name||c.name||c.company_id)+'<br><small style="color:var(--text-faint);font-size:0.625rem">'+c.company_id+'</small></a>';
          }).join('');
        }
        // settings-ux-spec §7 item 1 rev 2026-07-27: company creation moved off
        // the (deleted) all-companies grid into the switcher dropdown — a
        // divider + a "+ New company" link at the bottom pointing at the
        // existing /setup/new-company page.
        var div = document.createElement('div');
        div.className = 'tb-company-divider';
        div.style.cssText = 'border-top:1px solid var(--border);margin:6px 0';
        dd.appendChild(div);
        var link = document.createElement('a');
        link.className = 'tb-company-opt';
        link.href = '/setup/new-company' + (coId2 ? '?from=' + encodeURIComponent(coId2) : '');
        link.textContent = '+ ' + fbT('New company');
        link.style.cssText = 'color:var(--accent-text);font-weight:600';
        dd.appendChild(link);
        if (onReady) onReady(true);
      })
      .catch(function(){ dd.innerHTML='<div class="tb-company-opt" style="color:var(--danger)">' + esc(fbT('Error loading')) + '</div>'; if (onReady) onReady(true); });
    } else {
      if (onReady) onReady(true);
    }
  };
  document.addEventListener('click', function() {
    var dd = document.getElementById('tb-company-dropdown');
    if (dd) dd.style.display = 'none';
  });
})();


(function() {
  // Leave-veto chokepoint (owner review 2026-07-28): EVERY soft navigation
  // consults the dirty-guard hook here — g-map navigation, palette rows, and
  // palette navigate rows all funnel through fbNavigate, so wiring the veto
  // at this level closes the g-map/palette bypass for good. Guard-confirmed
  // continuations pass { force: true } to skip the re-check (the modal's
  // save/discard already ran).
  var here = window.location.pathname + window.location.search;
  window.fbNavigate = function(url, opts) {
    if (!(opts && opts.force) && typeof window.fbBeforeTabSwitch === 'function'
        && window.fbBeforeTabSwitch(url) === false) return;
    // topbar-chrome-spec §3: instant dismiss of status banner on navigation
    if (window.FB && FB.status && FB.status.dismiss) FB.status.dismiss();
    fetch(url)
      .then(function(r) { return r.text(); })
      .then(function(html) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var newMain = doc.getElementById('page-main');
        var oldMain = document.getElementById('page-main');
        if (!newMain || !oldMain) { window.location.href = url; return; }

        // Swap <head> page-specific styles
        document.querySelectorAll('head style').forEach(function(s) { s.remove(); });
        doc.querySelectorAll('head style').forEach(function(s) {
          var ns = document.createElement('style');
          ns.textContent = s.textContent;
          document.head.appendChild(ns);
        });

        // Swap page-main content
        oldMain.innerHTML = newMain.innerHTML;

        // Push history BEFORE re-executing page scripts (owner 2026-07-28):
        // arriving pages read window.location.search at script time (?tab=
        // deep-links on bank/settings/payables) — pushing after re-execution
        // left them reading the DEPARTED page's query, silently no-op'ing
        // every soft-nav deep-link.
        history.pushState({ fbUrl: url }, '', url);
        here = url;

        // K3c: reset FB.keys page state so the departing page's key sets and
        // document listeners don't own dispatch on the arriving page. Must
        // happen AFTER the content swap (teardown callbacks may inspect the
        // DOM) and BEFORE re-executing scripts (the arriving page registers
        // fresh sets).
        if (window.FB && FB.keys && FB.keys.resetPage) FB.keys.resetPage();
        // Unified download icon (ia-restructure-3-spec.md §6.3): clear the
        // departing page's CSV/PDF hooks so a soft-nav to a page/tab with
        // nothing to export doesn't keep showing stale menu rows from the
        // page you just left. SIE isn't cleared — it's company/period
        // scoped, not page scoped.
        window.__fbDownloadCsv = null;
        window.__fbDownloadPdfUrl = null;
        window.__fbNew = null; // page-local `n` hook (fb-core.js)
        window.fbPageInit = null; // the arriving page sets its own

        // Re-execute inline scripts inside #page-main
        oldMain.querySelectorAll('script').forEach(function(s) {
          var ns = document.createElement('script');
          ns.nonce = window.fbNonce ? window.fbNonce() : '';   // #350
          ns.textContent = s.textContent;
          s.replaceWith(ns);
        });

        // Re-execute body-level inline scripts outside #page-main (e.g. reports-hub)
        doc.querySelectorAll('body script').forEach(function(s) {
          if (s.src) return; // skip external scripts like common.js
          if (newMain && newMain.contains(s)) return; // already handled above
          var ns = document.createElement('script');
          ns.nonce = window.fbNonce ? window.fbNonce() : '';   // #350
          ns.textContent = s.textContent;
          document.body.appendChild(ns);
          ns.remove();
        });

        // topbar-chrome-spec: topbar is identical across pages — skip the .tb-right
        // swap to preserve event listeners on search, +, bell, theme, help buttons.
        // Close any open dropdowns on navigation.
        var _nd = document.getElementById('tb-notif-dropdown'); if (_nd) _nd.hidden = true;
        var _nmd = document.getElementById('tb-new-dropdown'); if (_nmd) _nmd.hidden = true;
        // Track the arrival as a visit
        if (window.FB && FB.track && typeof fbSectionOfPath === 'function') FB.track.visit(fbSectionOfPath(url));

        // Call page-specific init if registered
        if (typeof window.fbPageInit === 'function') window.fbPageInit();
      })
      .catch(function() { window.location.href = url; });
  };

  // An ordinary link asks the same way (2026-12-26: only the browser's own
  // question came before). Not one that leaves the page where it is.
  window.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if ((a.target && a.target !== '_self') || a.hasAttribute('download') || a.origin !== window.location.origin) return;
    if (/^(#|javascript:)/i.test(a.getAttribute('href')) || /^\/(api|db)\//.test(a.pathname)) return;
    if (typeof window.fbBeforeTabSwitch === 'function' && window.fbBeforeTabSwitch(a.pathname + a.search + a.hash) === false) {
      e.preventDefault(); e.stopPropagation();
    }
  }, true);

  // Handle browser back/forward
  window.addEventListener('popstate', function(e) {
    var target = (e.state && e.state.fbUrl) || window.location.pathname + window.location.search;
    // The address has changed already: put it back while the question is open.
    if (typeof window.fbBeforeTabSwitch === 'function' && window.fbBeforeTabSwitch(target) === false) { history.pushState({ fbUrl: here }, '', here); return; }
    window.fbNavigate(target, { force: true });
  });

  // ── P2: usage tracking + dynamic topbar slots ────────────────────────────
  // FB.track: all-time counters in localStorage (no decay — user can clear cache).
  //   visit:<section>   — page loads (and soft-nav arrivals) per section
  //   create:<action>   — successful create executions (screen-level, tracked on save)
  // Dynamic topbar: [+][screen₁] [+][screen₂] ranked by visits, current section
  // skipped (sub-screens count as parent: bill-edit/detail → payables).
  // Each pair = create shortcut (the object's create route) + screen nav chip.
  (function() {
    var LS_KEY = 'fb-usage';
    function read() { try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (e) { return {}; } }
    function write(d) { try { localStorage.setItem(LS_KEY, JSON.stringify(d)); } catch (e) {} }

    // section of a path: /co/bill/edit → payables; /co/journal/voucher → journal-voucher
    // A bare /:company (no further segment) is the Inbox root route (Dashboard
    // was dropped 2026-08-03) — was stale as 'dashboard' until this fix.
    window.fbSectionOfPath = function (path) {
      var m = String(path || '').match(/^\/[^/]+\/([^/?]+)/);
      if (!m) return 'inbox';
      var seg = m[1];
      if (seg === 'bill') return 'payables';
      if (seg === 'journal') return 'journal-voucher';
      return seg; // payables, reports, settings, journal-voucher
    };
    function sectionOf(path) { return window.fbSectionOfPath(path); }

    window.FB = window.FB || {};
    FB.track = {
      visit: function (section) { var d = read(); var k = 'visit:' + section; d[k] = (d[k] || 0) + 1; write(d); },
      create: function (action) { var d = read(); var k = 'create:' + action; d[k] = (d[k] || 0) + 1; write(d); },
      _all: read
    };

        // Track initial load
        FB.track.visit(sectionOf(location.pathname));
      })();

})();

(function() {
  // ── Vim-modal keyboard navigation ──
  // Modes: normal (default) | insert (typing in a field)
  // Escape        → Normal mode (blur)
  // i             → Insert mode (focus first input in page-main)
  // h / l         → horizontal submenu tab prev/next
  // j / k         → table row prev/next (with visual focus)
  // Enter         → activate focused row (follow link or click)
  // e             → reserved (was edit; use i instead)
  // /             → focus global search
  // gg            → scroll to top
  // G             → scroll to bottom

  // P1-3: the mode indicator reads FB.mode (the single mode store, fb-core.js).
  // fbSetVimMode is kept as the legacy entry point for unmigrated pages.
  window.fbSetVimMode = function(mode) {
    if (window.FB) FB.mode.set(mode);
  };
  if (window.FB) {
    FB.mode.onChange(function(m) {
      // Top-bar pill: shown only while typing (2026-12-09).
      var el = document.getElementById('fb-vim-mode');
      if (!el) return;
      el.hidden = m !== 'INSERT';
    });
  }

  // Auto-track mode on focus in/out — legacy behavior for unmigrated pages.
  // Suspended when a live FB.keys set keeps its own mode (lists and forms; focus tracking would fight cursor.mode).
  document.addEventListener('focusin', function(e) {
    if (window.FB && FB.keys.ownsMode()) return;
    var tag = (e.target || {}).tagName || '';
    var type = ((e.target || {}).type || '').toLowerCase();
    var textInput = tag === 'TEXTAREA' ||
      (tag === 'INPUT' && type !== 'checkbox' && type !== 'radio' &&
       type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'file');
    if (textInput) fbSetVimMode('insert');
  });
  document.addEventListener('focusout', function(e) {
    if (window.FB && FB.keys.ownsMode()) return;
    var tag = (e.target || {}).tagName || '';
    var type = ((e.target || {}).type || '').toLowerCase();
    var textInput = tag === 'TEXTAREA' ||
      (tag === 'INPUT' && type !== 'checkbox' && type !== 'radio' &&
       type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'file');
    if (textInput) {
      setTimeout(function() {
        var ae = document.activeElement;
        var aeTag = (ae || {}).tagName || '';
        var aeType = ((ae || {}).type || '').toLowerCase();
        var aeTextInput = aeTag === 'TEXTAREA' ||
          (aeTag === 'INPUT' && aeType !== 'checkbox' && aeType !== 'radio' &&
           aeType !== 'button' && aeType !== 'submit' && aeType !== 'reset' && aeType !== 'file');
        if (!aeTextInput) fbSetVimMode('normal');
      }, 50);
    }
  });

  // gg and G scroll are now owned by fb-core.js (K1 g-prefix unification):
  // fb-core's capture-phase handler runs first and claims `g` (gg = top,
  // g<letter> = go-to map). G (Shift+G) scroll-to-bottom stays here as the
  // bubble-phase fallback for pages without an FB.list set (which owns G on
  // list pages). The legacy _gPending state is deleted — one pending state
  // lives in fb-core now.

  document.addEventListener('keydown', function(e) {
    var ae = document.activeElement || {};
    var tag = (ae.tagName || '').toUpperCase();
    var inInput = tag === 'INPUT' || tag === 'TEXTAREA' || ae.isContentEditable;

    // ── Escape: exit to Normal mode ──
    if (e.key === 'Escape') {
      // On FB.keys-migrated pages the active binding set owns Escape semantics
      // and the FB.nav cursor — do NOT strip row highlights behind its back
      // (stripping left an invisible cursor; boundary-sticky j/k then looked dead).
      if (!(window.FB && FB.keys.hasActive && FB.keys.hasActive())) {
        document.querySelectorAll('tr.nav-row-focus').forEach(function(r) { r.classList.remove('nav-row-focus'); });
      }
      if (inInput) {
        ae.blur();
        fbSetVimMode('normal');
      }
      return;
    }

    // ── / → global search ──
    // Bug fix: preventDefault blocks the '/' char from being typed, so we
    // must set the value ourselves via FB.search.enter() (analogous to
    // palette.enterCommand for ':'). Falls back to focus-only if the search
    // module isn't loaded.
    if (inInput && window.FB && FB.keys.tickBoxLetter(e)) inInput = false;
    if (!inInput && e.key === '/') {
      e.preventDefault();
      if (window.FB && FB.search) FB.search.enter();
      else { var s = document.getElementById('tb-global-search'); if (s) s.focus(); }
      return;
    }

    // ── Normal-mode-only keys below ──
    if (inInput) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    // gg / g-prefix go-to map: owned by fb-core.js (capture phase, K1).
    // `g` is swallowed there before reaching this bubble handler, so it never
    // arrives here. G (Shift+G) scroll-to-bottom stays below as the fallback.

    // ── G → scroll to bottom ──
    if (e.shiftKey && e.key === 'G') {
      e.preventDefault();
      var pm = document.getElementById('page-main');
      if (pm) pm.scrollTo({ top: pm.scrollHeight, behavior: 'smooth' });
      else window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
      return;
    }

    // ── Edit-active guard (the settings-ux spec §2) ─────────────────────
    // While any page has a row edit open (window.fbEditActive), ALL read-mode
    // verbs are inert — regardless of focus. Closes the checkbox/select-focus
    // hole the text-input guard cannot see (e.g. Locked checkbox mid-edit).
    // Arrow keys = h/j/k/l here too (2026-12-09): the central dispatcher
    // (fb-core.js) aliases arrows for FB.keys bindings, but tab switching
    // (h/l) and legacy row nav (j/k) live in this fallback handler, so an
    // unclaimed arrow reaching it is read as its vim key.
    var vk = ({ ArrowLeft: 'h', ArrowRight: 'l', ArrowDown: 'j', ArrowUp: 'k' })[e.key] || e.key;
    if (window.fbEditActive && (vk === 'Enter' || vk === 'h' || vk === 'l' || vk === 'j' || vk === 'k')) {
      e.preventDefault();
      return;
    }

    // ── h / l → horizontal submenu tab navigation ──
    if (vk === 'h' || vk === 'l') {
      // Hidden tabs (display:none — e.g. relevance-flag-gated Settings tabs)
      // are skipped: invisible means not navigable.
      var tabs = Array.from(document.querySelectorAll('.tabs .tab')).filter(function(t){ return t.offsetParent !== null || getComputedStyle(t).display !== 'none'; });
      var tabActiveIdx = -1;
      tabs.forEach(function(t, i) { if (t.classList.contains('active')) tabActiveIdx = i; });
      var tabNewIdx = vk === 'l' ? tabActiveIdx + 1 : tabActiveIdx - 1;
      if (tabNewIdx >= 0 && tabNewIdx < tabs.length) { e.preventDefault(); tabs[tabNewIdx].click(); }
      return;
    }

    // ── j / k → table row navigation ──
    if (vk === 'j' || vk === 'k') {
      // Partner cell nav owns j/k when active
      var partnerPanelJK = document.getElementById('pay-panel-partners');
      if (partnerPanelJK && partnerPanelJK.style.display !== 'none' && typeof window.fbPartnerSelRow !== 'undefined' && window.fbPartnerSelRow >= 0) {
        return;
      }
      var rows = Array.from(document.querySelectorAll('table tbody tr'));
      if (!rows.length) return;
      var focusedIdx = rows.findIndex(function(r) { return r.classList.contains('nav-row-focus'); });
      var rowNewIdx;
      if (focusedIdx === -1) {
        rowNewIdx = vk === 'j' ? 0 : rows.length - 1;
      } else {
        rowNewIdx = vk === 'j' ? focusedIdx + 1 : focusedIdx - 1;
      }
      rowNewIdx = Math.max(0, Math.min(rows.length - 1, rowNewIdx));
      e.preventDefault();
      rows.forEach(function(r) { r.classList.remove('nav-row-focus'); });
      rows[rowNewIdx].classList.add('nav-row-focus');
      if (rowNewIdx === 0) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        rows[rowNewIdx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      return;
    }

    // ── Enter → activate focused row; with no row focused, step into the
    // page's first field (pages with no list/form key set: New Payment,
    // Documents, Chat). This replaced the `i` fallback (retired 2026-11-30 —
    // Enter is the one open/edit key).
    if (e.key === 'Enter') {
      var focusedRow = document.querySelector('tr.nav-row-focus');
      if (focusedRow) {
        e.preventDefault();
        var link = focusedRow.querySelector('a[href]');
        if (link) { fbNavigate(link.getAttribute('href')); }
        else { focusedRow.click(); }
        return;
      }
      if (tag === 'BUTTON' || tag === 'A' || tag === 'SELECT' || tag === 'SUMMARY') return; // native Enter
      var first = document.querySelector('#page-main input:not([type=hidden]):not([disabled]), #page-main textarea:not([disabled])');
      if (first && first.offsetParent !== null) { e.preventDefault(); first.focus(); fbSetVimMode('insert'); }
      return;
    }

    // ── e, i → reserved (both were edit once; Enter is the edit key) ──
    if (e.key === 'e' || e.key === 'i') { return; }
  });

  // tb-global-search: Enter blurs, Escape clears+blurs in SEARCH mode.
  // Filtering itself is each page's oninput handler.
  document.addEventListener('DOMContentLoaded', function() {
    var gs = document.getElementById('tb-global-search');
    if (gs) {
      if (window.FB && FB.search) FB.search.wire(gs);
      // `/` global search (global-search-spec.md): FB.search always claims
      // a `/`-prefixed value — it owns the dropdown (global results grouped
      // by entity type, with a synthetic "Filter current page" row first when
      // a FB.list is visible). Non-`/` input is ignored here (no-op).
      gs.addEventListener('input', function() {
        if (window.FB && FB.search && FB.search.onInput(gs.value)) return;
        // Non-`/` input: nothing to do (page-level filters are now applied
        // only via the "Filter current page" dropdown row, not live typing).
      });
      gs.addEventListener('keydown', function(e) {
        // §4: search-mode owns Arrow/Enter/Esc when its dropdown is open.
        if (window.FB && FB.search && FB.search.onKeydown(e)) return;
        if (e.key === 'Escape') {
          gs.value = ''; gs.blur();
          if (window.FB && FB.list && FB.list.visible) {
            var inst = FB.list.visible();
            if (inst && inst.anyFilterActive()) inst.clearFilters();
          }
        }
        if (e.key === 'Enter') {
          // Safety net: if search mode isn't active yet but the value looks
          // like ours (an explicit scope prefix, or a legacy '/'-typed
          // shortcut — global-search-spec.md §7), force a global search via
          // submit() (bypasses debounce, auto-selects first result).
          // Normally onKeydown already handled Enter — this covers the
          // brief window before activation.
          if (window.FB && FB.search && FB.search.looksLikeSearch(gs.value)) {
            e.preventDefault();
            FB.search.submit();
          } else {
            gs.blur();
          }
        }
      });
    }

    // Account menu: display settings (theme, density) always; with sign-in
    // on (docs/sign-in-spec.md §9) also who is signed in, Change password,
    // Two-step sign-in and Sign out. Theme and density were their own topbar
    // buttons until 2026-12-22 — set-once switches, so they moved in here.
    var userBtn = document.getElementById('tb-user-btn');
    var userDd = document.getElementById('tb-user-dropdown');
    if (userBtn && userDd && !userBtn.dataset.wired) {
      userBtn.dataset.wired = '1';
      var esc = function (t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
      var renderUserMenu = function (me) {
        var signedIn = !!(me && me.auth === 'session' && me.email);
        var html = '';
        if (signedIn) {
          userBtn.title = fbT('Signed in as {email}', { email: me.email });
          html += '<div class="tb-user-who">' + esc(fbT('Signed in as')) + '<br><strong>' + esc(me.email) + '</strong></div>'
            + '<a class="tb-user-item" href="/change-password">' + esc(fbT('Change password')) + '</a>'
            + '<a class="tb-user-item" href="/two-step">' + esc(fbT('Two-step sign-in')) + '</a>'
            + '<div class="tb-user-sep"></div>';
        }
        html += '<button type="button" class="tb-user-item tb-user-setting" id="fb-theme-item"></button>'
          + '<button type="button" class="tb-user-item tb-user-setting" id="fb-density-item"></button>';
        if (signedIn) {
          html += '<div class="tb-user-sep"></div>'
            + '<form method="post" action="/logout"><button type="submit" class="tb-user-item">' + esc(fbT('Sign out')) + '</button></form>';
        }
        userDd.innerHTML = html;
        fbApplyTheme(document.documentElement.getAttribute('data-theme') || 'light');
        fbApplyDensity(document.documentElement.getAttribute('data-density') === 'comfortable' ? 'comfortable' : 'compact');
        // Toggling keeps the menu open, so the change can be seen and undone.
        document.getElementById('fb-theme-item').addEventListener('click', function (e) { e.stopPropagation(); window.fbToggleTheme(); });
        document.getElementById('fb-density-item').addEventListener('click', function (e) { e.stopPropagation(); window.fbToggleDensity(); });
      };
      renderUserMenu(null);
      fetch('/api/me').then(function (r) { return r.json(); })
        .then(function (r) { if (r && r.data && r.data.auth === 'session') renderUserMenu(r.data); })
        .catch(function () { /* display settings only */ });
      userBtn.addEventListener('click', function (e) { e.stopPropagation(); userDd.hidden = !userDd.hidden; });
      document.addEventListener('click', function (e) { if (!userDd.hidden && !userDd.contains(e.target)) userDd.hidden = true; });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') userDd.hidden = true; });
    }

    // Topbar `?` button — mouse parity for the `?` keyboard overlay (P1-6).
    // No-op on pages without an FB.keys binding set (help.toggle returns
    // false silently there).
    var helpBtn = document.getElementById('tb-help-btn');
    if (helpBtn) {
      helpBtn.addEventListener('click', function() {
        if (window.FB && FB.keys && FB.keys.help) FB.keys.help.toggle();
      });
    }
  });

  // K5: core-baseline coverage provider — attachment panels/queues and any
  // open FB.dropdown menu. common.js is an external script loaded once (not
  // re-executed on soft-nav), so this provider is registered once and
  // survives resetPage (it falls within the lazy baseline captured on the
  // first resetPage call). The attach markup classes span every page that
  // renders attachments: .attach-row (bill-detail), .fb-attach-row
  // (journal-voucher staged queue), .be-attach-row (bill-edit). The provider
  // returns the PARENT containers so every interactive control inside an
  // attachment panel is covered. The open .fb-dd dropdown element is also a
  // coverage root (its items are keyboard-managed via FB.dropdown).
  if (window.FB && FB.coverage) {
    FB.coverage.addProvider(function () {
      var out = [];
      try {
        document.querySelectorAll('.attach-row, .fb-attach-row, .be-attach-row').forEach(function (r) {
          var p = r.parentElement;
          if (p && out.indexOf(p) === -1) out.push(p);
        });
      } catch (e) { /* attach markup absent — no-op */ }
      try {
        var dd = document.querySelector('.fb-dd');
        if (dd && out.indexOf(dd) === -1) out.push(dd);
      } catch (e) { /* dropdown absent — no-op */ }
      return out;
    }, { core: true });
  }
})();

// #333: a table heading cut short (… in a fixed-layout table, or a longer
// language) can always be read in full: its own text is its tooltip.
(function () {
  function thTitles() {
    var ths = document.querySelectorAll('thead th');
    for (var i = 0; i < ths.length; i++) {
      var th = ths[i];
      if (th.hasAttribute('title')) continue;
      var txt = (th.textContent || '').replace(/[≡▲▼]/g, '').trim();
      if (txt) th.setAttribute('title', txt);
    }
  }
  window.fbThTitles = thTitles;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', thTitles); else thTitles();
  // pages swapped in by fbNavigate, and headings drawn later by lists
  var queued = false;
  new MutationObserver(function () {
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () { queued = false; thTitles(); });   // once per frame, however many changes
  }).observe(document.body, { childList: true, subtree: true });
})();
