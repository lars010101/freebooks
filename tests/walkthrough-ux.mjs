/** Payables, payments, reconciliation, Inbox and vouchers as a person meets them:
 *  one company with a part-paid bill, a foreign bill, a credit note and proposals. */
import { chromium } from 'playwright-core';
import { startServer } from './lib/test-server.mjs';
import { session, ok, done } from './lib/roundtrip.mjs';

const srv = await startServer(), browser = await chromium.launch(), CO = 'WALK';
const s = await session(browser, srv, CO), { act, sql } = s;
const Y = new Date().getFullYear(), day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
// Bills dated this year whatever the day the test runs.
const inYear = (n) => { const d = day(n); return d < `${Y}-01-01` ? `${Y}-01-01` : d; };
await act('setup.add_company', { company: { company_id: CO, company_name: 'Walk AB', jurisdiction: 'SE', vat_registered: true, fx_tracking: true, fy_start: `${Y}-01-01`, fy_end: `${Y}-12-31` } });
await act('period.upsert', { period: { period_id: `FY${Y}`, start_date: `${Y}-01-01`, end_date: `${Y}-12-31` } });
await act('period.upsert', { period: { period_id: `FY${Y - 1}`, start_date: `${Y - 1}-01-01`, end_date: `${Y - 1}-12-31` } });
await act('partner.upsert', { partner: { name: 'Kvarnen AB', default_expense_account: '5010', default_ap_account: '2440' } });
await sql(`INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('agent@walk', '${CO}', 'agent', now(), 'test')`);
const bill = async (ref, amount, more = {}, body = {}) => (await act('bill.create', { ...body, bill: { partner_name: 'Kvarnen AB', vendor_ref: ref, date: inYear(-40), due_date: day(-10), ap_account: '2440', currency: 'SEK', lines: [{ description: 'Rent', expense_account: '5010', amount }], ...more } })).billId;
const k1 = await bill('K-1', 13000);
await act('payment.record', { billId: k1, date: day(0), bankAccount: '1930', amount: 5000 });
const k2 = await bill('K-2', 1000, { due_date: day(3) });
await bill('C-1', 120, { partner_name: 'Cloud Inc', currency: 'USD', fx_rate: 10.5, due_date: day(20) });
const kr = await bill('KR-1', 500, { doc_type: 'credit_note', due_date: day(-20) });

const p = await s.open();
const text = (sel) => p.locator(sel).first().innerText();
const plain = (x) => String(x).replace(/[\s\u00a0\u202f]/g, ' ').trim();
const banner = async () => { await p.waitForSelector('#fb-status-banner.fb-banner-visible'); return plain(await text('#tb-status-msg')); };
const range = `dateFrom=${Y - 1}-01-01&dateTo=${Y}-12-31`;
const list = async () => { await p.go(`/payables?tab=bills&${range}`); await p.waitForSelector('#bills-tbody tr[data-key]'); };
const row = (ref) => p.locator('#bills-tbody tr[data-key]', { hasText: ref }).first();

// ── 1, 5, 8: the bills list ──
await list();
const kpi = async (k) => plain(await text('#kpi-' + k));
ok('Outstanding: what is left, credit notes off, foreign at its own rate', (await kpi('outstanding')) === '9 760,00', await kpi('outstanding')); // 8000 + 1000 + 1260 − 500
ok('Overdue counts only what is left of the overdue bill', (await kpi('overdue')) === '8 000,00', await kpi('overdue'));
ok('Next 7 days', (await kpi('upcoming')) === '1 000,00', await kpi('upcoming'));
ok('a credit note is not overdue, a late bill is', !(await row('KR-1').locator('.overdue-date').count()) && (await row('K-1').locator('.overdue-date').count()) === 1);
await p.mouse.move(5, 5);
ok('Pay is there without the mouse', await row('K-2').locator('.row-afford').first().isVisible());

// ── 15: Aging ──
await p.go(`/payables?tab=aging&asOf=${day(0)}`); await p.waitForSelector('#ap-foot td');
await p.waitForSelector('#ap-body tr td[data-field="total"], #ap-body tr td');
const align = await p.evaluate(() => {
const edge = (td) => getComputedStyle(td).textAlign + Math.round(td.getBoundingClientRect().right - parseFloat(getComputedStyle(td).paddingRight));
  const foot = [...document.querySelectorAll('#ap-foot td')].slice(1).map(edge);
  const body = [...document.querySelector('#ap-body tr').children].slice(1, 7).map(edge);
  return { foot, body };
});
ok('Aging: totals stand under their columns', align.foot.length === 6 && align.foot.every((x, i) => /^(right|end)/.test(x) && x === align.body[i]), align);
ok('Aging’s total is the same as Outstanding', plain(await p.locator('#ap-foot td').last().innerText()) === '9 760,00', await p.locator('#ap-foot td').last().innerText());

// ── 3, 5, 10, 13: a posted bill ──
await p.go(`/bill/${k2}`); await p.waitForSelector('#be-lines-body .bl-row'); await p.settled();
ok('posted bill: no × on its lines', !(await p.locator('.be-line-x:visible').count()) && await p.locator('.be-line-x').first().isDisabled());
ok('posted bill: amounts in the company’s format', plain(await p.locator('.bl-debit').nth(1).inputValue()) === '1 000,00' && plain(await text('#be-amount')) === '1 000,00', [await p.locator('.bl-debit').nth(1).inputValue(), await text('#be-amount')]);
await p.go(`/bill/${kr}`); await p.waitForSelector('#be-status-badge .badge'); await p.settled();
ok('a credit note’s page doesn’t say Overdue', !/Overdue/.test(await text('#be-status-badge')), await text('#be-status-badge'));
await p.go('/bill/new'); await p.waitForSelector('input.bl-acct');
await p.locator('#be-partner-name').focus(); const stops = [];
for (let i = 0; i < 14; i++) { await p.keyboard.press('Tab'); stops.push(await p.evaluate(() => document.activeElement.id || document.activeElement.className)); }
ok('Tab never stops on the hidden file box', !stops.includes('be-file') && stops.some((x) => /bl-/.test(x)), stops);

// ── 6, 13: New Payment ──
await p.go('/payment/new'); await p.waitForFunction(() => document.getElementById('pn-acct').value);
ok('New Payment starts with the bank account, in the first field, nothing unsaved', (await p.inputValue('#pn-acct')) === '1930' && (await p.evaluate(() => document.activeElement.id)) === 'pn-partner' && !(await p.locator('#pn-dirty').isVisible()));
await p.keyboard.type('kvarn'); await p.waitForTimeout(250); await p.keyboard.press('ArrowDown'); await p.keyboard.press('Enter'); await p.waitForSelector('.pn-bill-row');
ok('it tells about the open credit note', /KR-1, 500,00 SEK/.test(plain(await text('#pn-credits'))) && (await p.locator('#pn-credits a').getAttribute('href')).endsWith(`/bill/${kr}?apply=1`), await text('#pn-credits'));
const b1 = p.locator('.pn-bill-row', { hasText: 'K-1' }); await b1.locator('.pn-check').check(); await b1.locator('.pn-alloc').fill('999999');
ok('Total is a figure, not a box', (await p.locator('#pn-total').evaluate((e) => e.tagName)) === 'OUTPUT' && plain(await text('#pn-total')) === '999 999,00', await text('#pn-total'));
await p.click('#pn-save');
ok('too much: said in the company’s format', plain(await text('#pn-msg')).includes('999 999,00 exceeds outstanding 8 000,00 SEK'), await text('#pn-msg'));
await b1.locator('.pn-alloc').fill('100'); await p.click('#pn-save'); await p.waitForURL((u) => /payables/.test(u.pathname));
ok('after saving, the next page says so', /Payment recorded: 100,00 SEK from 1930/.test(await banner()), await text('#tb-status-msg'));
await p.reload(); await p.waitForSelector('#bills-tbody tr', { state: 'attached' }); await p.settled();
ok('and says it once', !(await p.locator('#fb-status-banner.fb-banner-visible').count()));
await p.go('/payment/new?billId=' + k2); await p.waitForSelector('.pn-bill-row'); await p.settled();
ok('from a bill: starts on the button, so w works', (await p.evaluate(() => document.activeElement.id)) === 'pn-save');

// ── 7, 12, 14: Reconciliation ──
await act('journal.post', { journalId: (await act('journals.list')).find((j) => j.code === 'BANK').journal_id, lines: [{ date: day(0), account_code: '1930', debit: 700, credit: 0, description: 'In' }, { date: day(0), account_code: '2081', debit: 0, credit: 700, description: 'In' }] });
const misc = (await act('journals.list')).find((j) => j.code === 'MISC').journal_id;
await act('journal.post', { journalId: misc, lines: [{ date: day(0), account_code: '1930', debit: 1, credit: 0, description: 'M' }, { date: day(0), account_code: '2081', debit: 0, credit: 1, description: 'M' }] });
await p.go(`/bank?t=reconciliation&start=${Y}-01-01&end=${Y}-12-31`); await p.locator('.tab', { hasText: 'Reconciliation' }).first().click(); await p.waitForSelector('#recon-tbody tr[data-key]'); await p.settled();
ok('Reconciliation opens on the bank account', (await p.inputValue('#recon-account')) === '1930');
const refs = await p.$$eval('#recon-tbody tr[data-key]', (l) => l.map((r) => r.children[1].innerText.trim()));
ok('each voucher with its journal', refs.length === 4 && refs.every((r) => /^[A-Z]+ \S/.test(r)) && new Set(refs).size === 4, refs);
ok('no empty Actions column', !(await p.locator('#recon-table th', { hasText: 'Actions' }).count()) && (await p.locator('#recon-tbody tr[data-key]').first().locator('td').count()) === 6);
await p.selectOption('#recon-account', '1910'); await p.waitForSelector('#recon-tbody .fb-empty-row');
ok('an empty account says so', /Nothing booked on 1910/.test(await text('#recon-tbody')), await text('#recon-tbody'));

// ── 2, 11: New voucher ──
await p.go('/journal/voucher'); await p.waitForSelector('#lines-body input');
ok('new voucher: Add attachment is there', await p.locator('#jv-pending-list .fb-att-add-btn').isVisible());
await p.click('#btn-post'); ok('an empty voucher says what is missing', /At least 2 lines/.test(await text('#status-msg')));
await p.locator('.debit-input').first().fill('100');
ok('the message goes when you go on', (await text('#status-msg')) === '');
ok('Post is off and says why', await p.locator('#btn-post').isDisabled() && plain(await text('#jv-why')) === 'Debit and credit differ by 100,00', await text('#jv-why'));
await p.locator('.credit-input').nth(1).fill('100');
ok('in balance: Post is on, nothing said', await p.locator('#btn-post').isEnabled() && (await text('#jv-why')) === '');

// ── 4: approving asks first ──
const draft = (ref, amount) => bill(ref, amount, { payment_reference: '1234567', date: day(0), due_date: day(30) }, { userEmail: 'agent@walk' });
const d1 = await draft('D-1', 100), d2 = await draft('D-2', 200), d3 = await draft('D-3', 300);
const status = async (id) => (await sql(`SELECT status FROM bills WHERE bill_id = '${id}'`))[0].status;
ok('(the agent’s bills are drafts)', (await status(d1)) === 'draft');
await list(); await row('D-1').locator('td').nth(1).click(); await p.keyboard.press('Escape'); await p.keyboard.press('y'); await p.waitForSelector('.fb-modal');
ok('y in the list: the OCR question comes first', /check digit/.test(await text('.fb-modal')) && (await status(d1)) === 'draft', await text('.fb-modal'));
await p.locator('.fb-modal-btns button', { hasText: 'Post anyway' }).click(); await p.waitForFunction(() => /posted/i.test(document.getElementById('tb-status-msg').textContent));
ok('then it is posted', (await status(d1)) === 'posted');

// ── 4, 9: the Inbox ──
const inbox = async () => { await p.go('/inbox'); await p.waitForSelector('#txn-tbody tr[data-key], #transactions-tbody tr[data-key]'); await p.settled(); };
await act('bank.match', { bankAccount: '1930', line: { date: day(0), amount: -990, description: 'K-2 Kvarnen' } }).then(async (m) => {
  globalThis.m = m; globalThis.prop = (await act('journal.propose', { userEmail: 'agent@walk', lines: m.lines, _match_meta: { statement_account: '1930', evidence: m.evidence, settlement: m.settlement } })).proposalId;
});
const warn = async () => JSON.parse((await sql(`SELECT warnings FROM journal_proposals WHERE proposal_id = '${prop}'`))[0].warnings || '[]');
const full = await warn(); await act('bank.match.toggleSettlement', { proposalId: prop, billId: k2 }); const partial = await warn();
const codes = JSON.parse((await sql(`SELECT lines FROM journal_proposals WHERE proposal_id = '${prop}'`))[0].lines).map((l) => l.account_code);
ok('Full to Partial: no warning about a line that is gone', full.length > partial.length && partial.every((w) => w === 'no_underlag') && codes.length === 2, { full, partial, codes, st: m.settlement });
await inbox();
const inRow = (t) => p.locator('tr[data-key]', { hasText: t }).first();
ok('a missing document says so in words', /No document/.test(await inRow('Kvarnen').innerText()), await inRow('Kvarnen').innerText());
const billRow = p.locator(`tr[data-key="bill:${d2}"]`); await billRow.locator('td').nth(2).click(); await p.keyboard.press('Escape'); await p.keyboard.press('y'); await p.waitForSelector('.fb-modal');
ok('Approve in the Inbox names the OCR problem', /check digit/.test(await text('.fb-modal')) && (await status(d2)) === 'draft', await text('.fb-modal'));
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT + 'inbox.png' });
await p.locator('.fb-modal-btns button', { hasText: 'Approve' }).click(); await p.waitForFunction(() => /Approved/.test(document.getElementById('tb-status-msg').textContent));
const ref = (await sql(`SELECT DISTINCT reference FROM journal_entries WHERE bill_id = '${d2}'`))[0].reference;
ok('the message gives the voucher number', (await banner()) === `Approved — posted ${ref}`, [await banner(), ref]);

ok('no page errors', !s.errors.length, s.errors);
await browser.close(); done();
