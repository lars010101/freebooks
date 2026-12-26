// tests/new-company-ux.mjs — creating a company, in a browser (2026-12-24).
//
// First launch and from the switcher; the three steps by mouse and by
// keyboard; a message appearing must not swallow the click that caused it;
// VAT has no preselected answer; dark mode; Cancel; each way of starting.
//   Run: node tests/new-company-ux.mjs   (skips without Chromium)
//   SHOTS=<folder> also saves screenshots.
import { startServer, apiPost } from './lib/test-server.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const LIB = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'overflow.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗ FAIL:', name, detail !== undefined ? `— ${JSON.stringify(detail)}` : ''); } };

async function run(chromium, BASE) {
  const browser = await chromium.launch();
  const errors = [];
  const shot = (p, n) => (process.env.SHOTS ? p.screenshot({ path: path.join(process.env.SHOTS, n + '.png'), fullPage: true }) : null);
  const open = async (url, { width = 1280, lang = 'en', theme } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    await ctx.addCookies([{ name: 'fb_lang', value: lang, url: BASE }]);
    await ctx.addInitScript(LIB);
    if (theme) await ctx.addInitScript((th) => localStorage.setItem('fb-theme', th), theme);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    p.dialogs = 0; p.on('dialog', (d) => { p.dialogs++; d.accept(); });
    await p.goto(BASE + url, { waitUntil: 'networkidle' });
    return p;
  };
  const choice = (p, group, value) => p.locator(`[data-choice="${group}"] [data-value="${value}"]`);
  const checked = (p, group) => p.evaluate((g) => { const b = document.querySelector(`[data-choice="${g}"] [aria-checked="true"]`); return b ? b.dataset.value : ''; }, group);
  const now = (p) => p.locator('.nc-step:not([hidden])').getAttribute('data-step');
  // A person's click: press and release with a moment between.
  const slowClick = async (p, loc) => { const b = await loc.boundingBox(); await p.mouse.move(b.x + b.width / 2, b.y + 4); await p.mouse.down(); await p.waitForTimeout(60); await p.mouse.up(); };

  // ── First launch: mouse ──
  let p = await open('/');
  ok('no company yet: the first launch opens this page', p.url().endsWith('/setup/new-company'), p.url());
  ok('it welcomes, with no Cancel and no top bar', (await p.innerText('h1')) === 'Welcome to freeBooks' && await p.locator('#btn-back').isHidden() && await p.locator('#top-bar').count() === 0);
  await shot(p, 'n1-first');
  await p.click('#btn-next');
  ok('no name: the message is on the field, and the cursor in it', (await p.innerText('#nc-name-msg')) !== '' && (await p.getAttribute('#nc-name', 'aria-invalid')) === 'true' && await p.evaluate(() => document.activeElement.id) === 'nc-name');
  await p.keyboard.type('Åkes Bygg AB');
  ok('typing clears the message', (await p.innerText('#nc-name-msg')) === '' && (await p.getAttribute('#nc-name', 'aria-invalid')) === null);
  await p.click('#nc-taxid'); await p.keyboard.type('123');
  await slowClick(p, p.locator('#btn-next'));
  ok('an unusual organisation number doesn’t swallow the click on Next', (await now(p)) === '2');
  await p.click('#btn-back');
  ok('Back returns with the answers and the note kept', (await now(p)) === '1' && (await p.inputValue('#nc-name')) === 'Åkes Bygg AB' && /Unusual format/.test(await p.innerText('#nc-taxid-msg')));
  await p.fill('#nc-taxid', '5566778899'); await p.click('#btn-next'); await p.click('#btn-back');
  ok('ten digits get their dash', (await p.inputValue('#nc-taxid')) === '556677-8899');
  await p.click('#btn-next');
  ok('VAT is one list with no preselected answer', (await p.inputValue('#nc-vat')) === '' && (await p.locator('#nc-vat option').count()) === 5);
  await p.click('#btn-next');
  ok('…and must be answered', (await now(p)) === '2' && (await p.innerText('#nc-vat-msg')) !== '');
  await p.fill('#nc-fy-end', '2035-12-31'); await p.click('#btn-next');
  ok('a first year over 18 months is stopped', /at most 18 months/.test(await p.innerText('#nc-fy-msg')), await p.innerText('#nc-fy-msg'));
  await p.fill('#nc-fy-start', '2026-07-01'); await p.fill('#nc-fy-end', '2027-12-31');
  await p.selectOption('#nc-vat', 'quarterly');
  ok('answering clears its message', (await p.innerText('#nc-vat-msg')) === '');
  await shot(p, 'n2-year');
  await p.click('#btn-next');
  const sum = await p.innerText('#nc-sum');
  ok('the last step sums up what is created', (await now(p)) === '3' && /Åkes Bygg AB \(556677-8899\)/.test(sum) && /quarterly/.test(sum) && /BAS, SEK/.test(sum), sum);
  await p.click('#btn-next');
  ok('how you start must be answered', (await p.innerText('#nc-start-msg')) !== '');
  await choice(p, 'start', 'balances').click();
  await shot(p, 'n3-start');
  await p.click('#btn-next'); await p.waitForURL('**/akes_bygg_se/start?how=balances'); await p.waitForLoadState('networkidle');
  ok('created: opening balances open, the import card doesn’t', await p.locator('#st-fresh').isVisible() && await p.locator('#st-imp').isHidden());
  ok('nothing asked about unsaved answers', p.dialogs === 0);
  const per = await apiPost(BASE, 'period.list', 'akes_bygg_se', {}, 'nc-per').catch((e) => String(e));
  ok('with its fiscal year', /FY2026\/27/.test(JSON.stringify(per)), per);
  const vat = await apiPost(BASE, 'vat.codes.list', 'akes_bygg_se', {}, 'nc-vat');
  ok('and VAT codes', JSON.stringify(vat).includes('vat_code'));

  // ── Get your books in: account search, skip, import ──
  await p.locator('#st-ob-body tr:nth-child(3) .acct').click(); await p.keyboard.type('kapital');
  await p.waitForTimeout(100);
  ok('accounts are found by name', await p.locator('.fb-dd-item').count() > 0);
  await shot(p, 'n4-balances');
  await p.keyboard.press('Enter');
  ok('and picked by number', /^2\d{3}$/.test(await p.locator('#st-ob-body tr:nth-child(3) .acct').inputValue()));
  await p.click('#st-other'); await p.waitForURL('**/start?how=import'); await p.waitForLoadState('networkidle');
  await shot(p, 'n5-import');
  await p.evaluate(() => { const dt = new DataTransfer(); dt.items.add(new File(['not a SIE file'], 'x.se')); document.getElementById('st-drop').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); });
  await p.waitForFunction(() => /err|ok/.test(document.getElementById('st-imp-msg').className) || !document.getElementById('st-preview').hidden);
  ok('a dropped file is checked at once', (await p.innerText('#st-file-name')) === 'x.se');
  await p.click('#st-leave'); await p.waitForURL((u) => /akes_bygg_se(\/inbox)?$/.test(u.pathname));
  ok('Skip for now leads into the app', true);

  // ── From the switcher: keyboard only, dark ──
  p = await open('/akes_bygg_se/inbox', { theme: 'dark' });
  await p.click('.tb-company-trigger'); await p.click('a[href^="/setup/new-company"]'); await p.waitForLoadState('networkidle');
  ok('the switcher opens it with the company’s top bar', await p.locator('#top-bar').isVisible() && (await p.innerText('h1')) === 'New company');
  ok('in the person’s theme', (await p.getAttribute('html', 'data-theme')) === 'dark');
  await shot(p, 'n6-dark');
  const list = await p.evaluate(() => {
    const lum = (c) => { const v = c.match(/[\d.]+/g).map(Number); if (v[3] === 0) return null; const f = v.slice(0, 3).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
    return { scheme: getComputedStyle(document.documentElement).colorScheme, contrast: [...document.querySelectorAll('.nc-card option')].map((o) => { const s = getComputedStyle(o), a = lum(s.color), b = lum(s.backgroundColor); return b === null ? 0 : (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); }) };
  });
  ok('open lists are readable in dark mode', list.scheme === 'dark' && list.contrast.length > 5 && list.contrast.every((c) => c >= 4.5), list);
  await p.keyboard.type('Ny Firma');
  ok('typing goes straight into the name', (await p.inputValue('#nc-name')) === 'Ny Firma');
  for (const k of ['Enter', 'Enter']) await p.keyboard.press(k);
  ok('Enter moves on, past the country list', await p.evaluate(() => document.activeElement.id) === 'nc-taxid', await p.evaluate(() => document.activeElement.id));
  await p.keyboard.press('Escape'); await p.keyboard.press('w');
  ok('w goes to the next step', (await now(p)) === '2');
  for (const k of ['j', 'Enter', 'j', 'Enter']) await p.keyboard.press(k);
  ok('the VAT list is answered with j and Enter', (await p.inputValue('#nc-vat')) === 'no', await p.inputValue('#nc-vat'));
  await p.keyboard.press('l'); await p.keyboard.press('Enter');
  ok('and the cursor moves on: l, Enter choose the cash method', (await checked(p, 'method')) === 'cash', await checked(p, 'method'));
  await p.keyboard.press('w'); await p.keyboard.press('Escape');
  ok('Esc goes one step back', (await now(p)) === '2');
  await p.keyboard.press('w');
  await choice(p, 'start', 'empty').click(); await p.keyboard.press('w');
  await p.waitForURL((u) => /^\/ny_firma_se(\/inbox)?$/.test(u.pathname));
  ok('Start empty goes to the app', true);

  // ── Keys only: j/k reach every answer, Enter alone gets through ──
  const cursor = (p) => p.evaluate(() => { const e = document.querySelector('.fb-form-cursor,.fb-form-cursor-btn'); return e ? e.id || e.dataset.value || e.className : ''; });
  const press = async (p, ...keys) => { const seen = []; for (const k of keys) { await p.keyboard.press(k); await p.waitForTimeout(20); seen.push(await cursor(p)); } return seen.join(' '); };
  p = await open('/setup/new-company?from=akes_bygg_se');
  await p.keyboard.type('Tangent AB');
  let seen = await press(p, 'Enter', 'Enter', 'Enter');
  ok('Enter goes field by field to Next, past Advanced', seen === 'nc-country nc-taxid btn-next', seen);
  await press(p, 'Enter');
  seen = await press(p, 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp');
  ok('arrows go through the questions, onto the chosen answer, then Next', seen === 'nc-vat accrual K2 btn-next K2', seen);
  await press(p, 'k', 'k', 'Enter', 'j', 'j', 'Tab');
  ok('a list left with Tab keeps the option it shows', (await p.inputValue('#nc-vat')) === 'monthly' && await p.evaluate(() => picked.vatPeriod) === 'monthly');
  ok('…and the page’s keys work right after', (await press(p, 'j')) === 'K2');
  await press(p, 'k', 'k', 'Enter', 'j', 'Escape');
  ok('a list left with Esc goes back to the old option', (await p.inputValue('#nc-vat')) === 'monthly');
  await press(p, 'w');
  seen = await press(p, 'j', 'j', 'j', 'k', 'k');
  ok('j/k go through the ways of starting', seen === 'balances empty btn-next empty balances', seen);
  seen = await press(p, 'Enter');
  ok('Enter takes the answer and moves to Create company', seen === 'btn-next' && (await checked(p, 'start')) === 'balances', seen);
  await p.keyboard.press('Enter'); await p.waitForURL('**/tangent_se/start?how=balances'); await p.waitForLoadState('networkidle');
  ok('opening balances: ready to type the bank balance', await p.evaluate(() => document.activeElement.matches('#st-ob-body tr:first-child .dr')));
  await p.keyboard.type('25000');
  await press(p, 'Escape', 'j', 'l', 'Enter'); await p.keyboard.type('25000'); await press(p, 'Escape');
  const lines = () => p.locator('#st-ob-body tr').count();
  await press(p, 'n'); ok('n adds a line', (await lines()) === 4);
  await press(p, 'Escape', 'x'); ok('x deletes it', (await lines()) === 3);
  await press(p, 'G'); ok('the buttons are reached too', /^st-(leave|other)$/.test(await cursor(p)), await cursor(p));
  await press(p, 'w'); await p.waitForFunction(() => document.getElementById('st-ob-msg').className.includes('ok'));
  ok('w posts the opening balances', (await p.innerText('#st-leave')) === 'Go to the Inbox');

  // ── Cancel ──
  p = await open('/setup/new-company?from=akes_bygg_se');
  await p.click('#btn-back'); await p.waitForURL((u) => u.pathname.startsWith('/akes_bygg_se'));
  ok('Cancel goes back to the company, unasked when nothing was typed', p.dialogs === 0);
  p = await open('/setup/new-company?from=akes_bygg_se');
  await p.keyboard.type('X'); await p.click('#btn-back');
  const q = p.locator('.fb-modal-overlay'), said = await q.innerText(); await q.locator('button', { hasText: 'Discard' }).click(); await p.waitForURL((u) => u.pathname.startsWith('/akes_bygg_se'));
  ok('and asks first when something was, in our own dialog', p.dialogs === 0 && /Discard unsaved/.test(said), [p.dialogs, said]);
  p = await open('/setup/new-company?from=' + encodeURIComponent('"><img src=x>'));
  ok('an unknown company in the address is ignored', await p.locator('#top-bar').count() === 0 && await p.locator('img[src="x"]').count() === 0);

  // ── Languages and widths ──
  p = await open('/setup/new-company', { lang: 'sv' });
  const sv = await p.innerText('.nc-card');
  ok('Swedish throughout', /Organisationsnummer/.test(sv) && /Sverige/.test(sv) && !/Organisation number|Sweden|Moms\?/.test(sv), sv);
  for (const width of [1280, 390]) {
    p = await open('/setup/new-company', { lang: 'qps', width });
    for (const n of ['1', '2', '3']) {
      if (n === '2') { await p.fill('#nc-name', 'L'); await p.click('#btn-next'); }
      if (n === '3') { await p.selectOption('#nc-vat', 'annual'); await p.click('#btn-next'); }
      const found = await p.evaluate(() => window.__fbOverflow());
      ok(`step ${n} at ${width}px: nothing clipped in a longer language`, (await now(p)) === n && found.length === 0, found);
      if (width === 390) await shot(p, 'n7-narrow-' + n);
    }
  }
  ok('no page errors', errors.length === 0, errors);
  await browser.close();
  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
  console.log(fail ? 'NEW COMPANY UX REGRESSION: FAIL' : 'NEW COMPANY UX REGRESSION: PASS');
  if (fail) process.exitCode = 1;
}

(async () => {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); }
  catch { console.log('=== New company UX regression — SKIP ==='); process.exit(0); }
  const srv = await startServer();
  try {
    console.log('=== New company UX regression ===');
    await run(chromium, srv.baseUrl);
  } catch (e) {
    const msg = String(e && e.message || e);
    if (msg.includes('Executable doesn\'t exist') || msg.includes('browserType.launch')) console.log('=== New company UX regression — SKIP ===');
    else { console.error('New company UX test error:', e); process.exitCode = 1; }
  } finally {
    await srv.cleanup();
    process.exit(process.exitCode || 0);
  }
})();
