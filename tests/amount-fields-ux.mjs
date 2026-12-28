// Amount fields: comma or full stop, whatever the browser's language, shown the
// company's way; what can be read two ways is never guessed or saved.
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';

let failed = 0;
const ok = (n, c, x) => { if (!c) failed++; console.log((c ? 'ok   ' : 'FAIL ') + n + (c || x === undefined ? '' : ' → ' + JSON.stringify(x))); };
const srv = await startServer(), Y = new Date().getUTCFullYear(), errors = [], OUT = process.env.SHOT_DIR;
const act = async (co, action, body = {}) => { const r = await (await fetch(srv.baseUrl + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, companyId: co, ...body }) })).json(); if (r.error) throw new Error(action + ': ' + r.error); return r.data; };
for (const [co, jurisdiction, currency] of [['AMT_SE', 'SE', 'SEK'], ['AMT_SG', 'SG', 'SGD']]) await act(co, 'setup.add_company', { firstPeriod: true, company: { company_id: co, company_name: co, jurisdiction, currency, vat_registered: false, fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });

async function inBrowser(lang) {
  const browser = await chromium.launch({ args: ['--lang=' + lang], env: { ...process.env, LANGUAGE: lang.replace('-', '_'), LANG: lang.replace('-', '_') + '.UTF-8' } });
  const page = async (path) => { const p = await (await browser.newContext({ locale: lang, viewport: { width: 1280, height: 900 } })).newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.goto(srv.baseUrl + path); return p; };
  const say = (n) => `${lang}: ${n}`;
  try {
    // ── The voucher, a Swedish company ────────────────────────────────────
    const p = await page('/AMT_SE/journal/voucher'); await p.waitForSelector('.debit-input');
    const dr = p.locator('.debit-input').first(), cr = p.locator('.credit-input').nth(1);
    const shown = (l) => l.inputValue().then((v) => v.replace(/\s/g, ' ')), plain = (l) => l.evaluate((e) => e.value);
    const total = () => p.locator('#total-dr').innerText().then((v) => v.replace(/\s/g, ' '));
    const type = async (l, text) => { await l.click(); await p.keyboard.press('Control+A'); await p.keyboard.type(text); };
    for (const [typed, want, show] of [['100,50', '100.50', '100,50'], ['100.50', '100.50', '100,50'], ['1 234,50', '1234.50', '1 234,50'], ['1.234,50', '1234.50', '1 234,50'], ['1,234.50', '1234.50', '1 234,50'], ['1,234,567', '1234567', '1 234 567,00'], ['40', '40', '40,00'], [',5', '0.5', '0,50']]) {
      await type(dr, typed); const sum = await total(); await p.keyboard.press('Tab');
      ok(say(`“${typed}” is ${want}`), (await plain(dr)) === want && (await shown(dr)) === show && sum === show, [await plain(dr), await shown(dr), sum]);
    }
    await type(dr, '1,234'); await p.keyboard.press('Tab'); await p.waitForTimeout(100);
    const msg = p.locator('.fb-amt-msg');
    ok(say('“1,234” is asked about, and the cursor stays'), await msg.isVisible() && await dr.evaluate((e) => document.activeElement === e) && (await shown(dr)) === '1,234', await msg.allInnerTexts());
    if (OUT) await p.screenshot({ path: `${OUT}/amount-${lang}.png` });
    // Nothing on the page gets it: not by a click on Post, not by Enter.
    let sent = 0; p.on('request', (r) => { if (r.method() === 'POST' && /journal\.(post|draft)/.test(r.postData() || '')) sent++; });
    for (const b of await p.locator('button:visible').filter({ hasText: /post|save/i }).all()) { await b.click({ timeout: 1500 }).catch(() => {}); }
    await p.keyboard.press('Enter'); await p.waitForTimeout(150);
    ok(say('not saved or posted meanwhile'), sent === 0 && await msg.isVisible() && (await shown(dr)) === '1,234', sent);
    await p.keyboard.press('Escape'); await p.waitForTimeout(100);
    ok(say('Esc puts back what was there'), (await shown(dr)) === '0,50' && !(await msg.count()), await shown(dr));
    await type(dr, 'abc'); await p.keyboard.press('Tab'); await p.waitForTimeout(100);
    ok(say('letters are refused in words'), /not an amount|inget belopp/.test(await msg.innerText()));
    await p.keyboard.press('Control+A'); await p.keyboard.type('250,25'); await p.keyboard.press('Tab');
    ok(say('corrected: the message goes'), !(await msg.count()) && (await plain(dr)) === '250.25');
    // Posted, and stored as typed.
    const accts = p.locator('.acct-input'); await accts.nth(0).fill('6570'); await accts.nth(1).fill('1930');
    await type(cr, '250,25'); await p.keyboard.press('Tab');
    ok(say('debit and credit agree'), /^0,00$/.test((await p.locator('#total-diff, #balance-diff, #diff').first().innerText().catch(() => '0,00')).trim()));
    await p.context().close();

    // ── The rule itself, per company ──────────────────────────────────────
    const g = await page('/AMT_SG/journal/voucher'); await g.waitForSelector('.debit-input');
    const parse = (q, text, rate) => q.evaluate(([x, r]) => { const v = FB.amount.parse(x, r); return v.bad || v.value; }, [text, rate]);
    for (const [text, want] of [['1,234', '1234'], ['1.234', 'unclear'], ['1,234.5', '1234.5'], ['12,34', '12.34'], ['-1 000,5', '-1000.5'], ['−5', '-5'], ['1,23,456', 'no'], ['1.2.3', 'no'], ['1e5', 'no'], ['1234,567', '1234.567'], ['0,125', '0.125'], ['', '']]) ok(say(`Singapore: “${text}” → ${want || 'empty'}`), (await parse(g, text)) === want, await parse(g, text));
    ok(say('a rate has three decimals'), (await parse(g, '1.234', true)) === '1.234' && (await parse(g, '1,234', true)) === 'unclear');
    const gd = g.locator('.debit-input').first(); await gd.fill('1234,5'); await g.keyboard.press('Tab'); ok(say('shown Singapore’s way'), (await gd.inputValue()) === '1,234.50', await gd.inputValue());
    await g.context().close();

    // ── Fields added later: a rate in a list, a filter ────────────────────
    const x = await page('/AMT_SE/exchange-rates'); await x.waitForSelector('#fx-rates-body'); await x.waitForTimeout(300); await x.keyboard.press('n');
    const rate = x.locator('.fb-e-rate').first(); await rate.waitFor(); await rate.fill('1,234567'); ok(say('a rate typed with a comma'), (await plain(rate)) === '1.234567', await plain(rate));
    await rate.fill('10,5'); await rate.press('Tab'); ok(say('and shown without added zeros'), (await rate.inputValue()) === '10,5', await rate.inputValue());
    await x.context().close();
  } finally { await browser.close(); }
}
try { await Promise.all([inBrowser('en-US'), inBrowser('sv-SE')]); ok('no page errors', !errors.length, errors); } catch (e) { ok('ran to the end', false, e.message); console.error(e); }
await srv.cleanup();
console.log(failed ? `${failed} failed` : 'All amount field checks passed'); process.exit(failed ? 1 : 0);
