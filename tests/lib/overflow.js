// tests/lib/overflow.js — layout check for longer languages (#333), run in
// the page with the pseudo-language qps (every text ~40 % longer).
// Runs in the page: every element with its own text, whose text runs outside
// its box, or overlaps a sibling, or is cut off without a way to read it.
window.__fbOverflow = function () {
  const out = [];
  const seen = new Set();
  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;   // hidden
    const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own.length) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const cs = getComputedStyle(el);
    const range = document.createRange();
    let tl = Infinity, tr = -Infinity;
    for (const n of own) { range.selectNodeContents(n); const b = range.getBoundingClientRect(); if (b.width) { tl = Math.min(tl, b.left); tr = Math.max(tr, b.right); } }
    const padR = parseFloat(cs.paddingRight) || 0, padL = parseFloat(cs.paddingLeft) || 0;
    const label = (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : '')).slice(0, 60);
    const text = own.map((n) => n.textContent.trim()).join(' ').slice(0, 50);
    let why = null;
    if (tr > r.right - padR + 2 || tl < r.left + padL - 2) {
      if (cs.textOverflow === 'ellipsis' || cs.overflow === 'hidden' || cs.overflowX === 'hidden') { if (!el.title && !el.closest('[title]')) why = 'cut off, no way to read the rest'; }
      else why = 'runs out of its box';
    }
    // its own text overlaps one of its own child elements (a filter icon in a heading)
    if (!why) {
      for (const ch of el.children) {
        if (!ch.offsetParent) continue;
        // line by line: an inline link that wraps has one box per line
        const boxes = [...ch.getClientRects()].filter((b) => b.width);
        if (!boxes.length) continue;
        for (const n of own) {
          range.selectNodeContents(n);
          for (const b of range.getClientRects()) {
            for (const s of boxes) {
              const ov = Math.min(b.right, s.right) - Math.max(b.left, s.left), vov = Math.min(b.bottom, s.bottom) - Math.max(b.top, s.top);
              if (ov > 1 && vov > 1) { why = 'text overlaps its ' + ch.tagName.toLowerCase() + (ch.className ? '.' + String(ch.className).split(/\s+/)[0] : ''); break; }
            }
            if (why) break;
          }
          if (why) break;
        }
        if (why) break;
      }
    }
    // overlaps a sibling element (icons, other cells)
    if (!why && el.parentElement) {
      for (const sib of el.parentElement.children) {
        if (sib === el || !sib.offsetParent) continue;
        const s = sib.getBoundingClientRect();
        if (!s.width) continue;
        const ov = Math.min(tr, s.right) - Math.max(tl, s.left);
        const vov = Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top);
        if (ov > 2 && vov > 2 && !sib.contains(el) && !el.contains(sib)) { why = 'overlaps ' + sib.tagName.toLowerCase() + (sib.className ? '.' + String(sib.className).split(/\s+/)[0] : ''); break; }
      }
    }
    if (why) { const k = label + '|' + why; if (!seen.has(k)) { seen.add(k); out.push({ el: label, text, why }); } }
  }
  if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push({ el: 'page', text: '', why: 'scrolls sideways (' + document.documentElement.scrollWidth + ' > ' + window.innerWidth + ')' });
  return out;
};
// Visible text that isn't from the pseudo pack (not in [ … ]) — untranslated
// interface text. Data (table cells, inputs, emails, numbers) is skipped.
window.__fbUntranslated = function () {
  const out = new Set();
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walk.nextNode())) {
    const t = n.textContent.trim();
    if (!t || !/[A-Za-z]{3,}.*\s.*[A-Za-z]{2,}|^[A-Z][a-z]{3,}$/.test(t)) continue;
    if (/[\[\]~]/.test(t)) continue;
    const el = n.parentElement;
    if (!el || !el.offsetParent) continue;
    if (el.closest('td, input, select option, textarea, code, kbd, .tb-company-trigger, script, style')) continue;
    if (/@|^\d/.test(t)) continue;
    out.add(t.slice(0, 70));
  }
  for (const el of document.querySelectorAll('[title], [placeholder], [aria-label]')) {
    if (!el.offsetParent) continue;
    for (const a of ['title', 'placeholder']) { const v = el.getAttribute(a); if (v && /[A-Za-z]{3,}/.test(v) && !/[\[\]~]/.test(v) && !/@/.test(v)) out.add(a + '="' + v.slice(0, 60) + '"'); }
  }
  return [...out];
};
