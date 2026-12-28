// Calendar → Reminders: a foldable section per period, by mouse and keyboard.
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
const CO = 'PAMINN', Y = new Date().getUTCFullYear(), OUT = process.env.SHOT_DIR;
let failed = 0;
const ok = (name, pass, got) => { if (!pass) failed++; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ' — ' + JSON.stringify(got)}`); };
const srv = await startServer();
const act = async (action, body = {}) => { const r = await (await fetch(srv.baseUrl + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: CO, action, ...body }) })).json(); if (r.error) throw new Error(`${action}: ${JSON.stringify(r.error)}`); return r.data; };
const browser = await chromium.launch();
try {
  await act('setup.add_company', { firstPeriod: true, company: { company_id: CO, company_name: 'Exempelbolaget AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });
  for (const y of [Y - 1, Y - 2, Y + 1]) await act('period.upsert', { period: { period_id: `FY${y}`, start_date: `${y}-01-01`, end_date: `${y}-12-31`, locked: false } });
  const list = async (y) => (await act('reminder.list')).reminders.filter((r) => r.period_id === `FY${y}`);
  for (const r of await list(Y - 2)) await act('reminder.set_done', { reminderId: r.reminder_id, done: true });
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  let n = 0; const shot = async (t) => { if (OUT) await p.screenshot({ path: `${OUT}/${++n}-${t}.png` }); };
  const settle = async () => { await p.waitForLoadState('networkidle'); await p.waitForTimeout(400); };
  const open = async () => { await p.goto(`${srv.baseUrl}/${CO}/calendar`); await p.locator('.tab[data-tab="reminders"]').click(); await p.waitForSelector('#reminders-body tr[aria-expanded]'); };
  const head = (t) => p.locator('#reminders-body tr[aria-expanded]', { hasText: t }), isOpen = async (t) => (await head(t).getAttribute('aria-expanded')) === 'true';
  const focused = () => p.locator('#reminders-body tr.nav-row-focus').innerText();
  const toRow = async (t) => { for (let i = 0; i < 40; i++) await p.keyboard.press('k'); for (let i = 0; i < 40; i++) { if ((await focused()).includes(t)) return; await p.keyboard.press('j'); } throw new Error('no row ' + t); };

  await open(); await shot('start');
  const heads = await p.locator('#reminders-body tr[aria-expanded] b').allInnerTexts();
  ok('A section per period, newest first', heads.join() === [Y + 1, Y, Y - 1, Y - 2].map((y) => `FY${y}`).join(), heads);
  ok('All done: folded, and says so', !(await isOpen(`FY${Y - 2}`)) && /All done/.test(await head(`FY${Y - 2}`).innerText()), await head(`FY${Y - 2}`).innerText());
  const today = new Date().toISOString().slice(0, 10), due = (r) => String(r.due_date || '').slice(0, 10);
  const last = await list(Y - 1), late = last.filter((r) => due(r) && due(r) < today).length;
  const text = await head(`FY${Y - 1}`).innerText();
  ok('The heading counts what is left and overdue', text.includes(`${last.length} left`) && (!late || text.includes(`${late} overdue`)), text);
  ok('Overdue: unfolded', !late || await isOpen(`FY${Y - 1}`));
  ok('A year far ahead is folded', !(await isOpen(`FY${Y + 1}`)));
  const body = await p.locator('#tab-reminders').innerText();
  ok('No “Pack” in front of the names', !/\bpack\b/i.test(body), body.slice(0, 300));

  await p.keyboard.press('j'); await p.keyboard.press(' ');
  ok('Space unfolds the period the cursor is on', await isOpen(`FY${Y + 1}`));
  await p.keyboard.press('j'); ok('j goes into it', !(await focused()).includes(`FY${Y + 1}`), await focused());
  await p.keyboard.press(' '); ok('Space on a reminder folds its period, the cursor on the heading', !(await isOpen(`FY${Y + 1}`)) && (await focused()).includes(`FY${Y + 1}`), await focused());
  await head(`FY${Y - 2}`).click(); ok('A click on the heading unfolds', await isOpen(`FY${Y - 2}`)); await shot('done-unfolded');
  await open(); ok('The choice is kept', await isOpen(`FY${Y - 2}`));

  // One of your own: no period, so under Other, marked.
  await p.keyboard.press('n'); await p.locator('#reminder-new-label').fill('Ring banken'); await p.locator('#reminder-new-due').fill(`${Y + 1}-11-20`); await p.locator('[data-act="reminder-add-save"]').click(); await settle();
  const mine = p.locator('#reminders-body tr', { hasText: 'Ring banken' });
  ok('Your own is shown at once, under Other, and marked', await isOpen('Other') && /Added by you/.test(await mine.innerText()) && await p.locator('.rem-own').count() === 1, await p.locator('#reminders-body').innerText()); await shot('own');
  await p.locator('h1').first().click(); await toRow('Ring banken'); await p.keyboard.press('Enter');
  ok('Changing the date starts from the date it has', await mine.locator('input[type="date"]').inputValue() === `${Y + 1}-11-20`);
  await mine.locator('input[type="date"]').fill(`${Y + 1}-11-25`); await p.keyboard.press('Escape'); await settle();
  const saved = async () => due((await act('reminder.list')).reminders.find((r) => r.label === 'Ring banken'));
  ok('Esc leaves the date as it was', await saved() === `${Y + 1}-11-20`, await saved());
  await p.keyboard.press('Enter'); await mine.locator('input[type="date"]').fill(`${Y + 1}-11-25`); await p.keyboard.press('Enter'); await settle();
  ok('Enter saves it', await saved() === `${Y + 1}-11-25`, await saved());
  await p.keyboard.press('~'); await settle();
  ok('~ marks it done: the section says so, and stays open', /All done/.test(await head('Other').innerText()) && await isOpen('Other') && await mine.locator('input[type="checkbox"]').isChecked(), await head('Other').innerText()); await shot('own-done');
  ok('No page errors', !errors.length, errors);
} finally { await browser.close(); await srv.cleanup(); }
process.exit(failed ? 1 : 0);
