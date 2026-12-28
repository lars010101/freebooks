// tests/roundtrip-forms-ux.mjs — the form pages: what is entered is there
// after opening the record again, and changing or clearing one field changes
// nothing else (see tests/lib/roundtrip.mjs).
//   Run: node tests/roundtrip-forms-ux.mjs   (skips without Chromium)
import { main, session, ok, same, changed, setControl, readControl, readIds, unknownFields } from './lib/roundtrip.mjs';
import { apiPost } from './lib/test-server.mjs';

const CO = 'rtf';
const num = (v) => Number(v);
const day = (v) => String(v || '').slice(0, 10);

await main(async (browser, srv) => {
  await apiPost(srv.baseUrl, 'setup.add_company', CO, { firstPeriod: true, company: { company_id: CO, company_name: 'Forms AB', jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } }, CO);
  const s = await session(browser, srv, CO);
  for (const key of ['centers_enabled', 'multi_currency']) await s.act('posting_rules.attr.save', { key, value: true });
  for (const c of [['PA', 'Profit'], ['PB', 'Profit'], ['CA', 'Cost'], ['CB', 'Cost']]) await s.act('center.upsert', { center: { center_id: c[0], center_type: c[1], name: 'Center ' + c[0] } });
  await s.act('fx.rates.save', { rates: [1, 2, 3, 4, 5, 6].flatMap((m) => ['01', '02', '03', '04', '05', '06', '07', '08', '09', '20', '21'].map((d) => ({ date: `2026-0${m}-${d}`, from_currency: 'USD', to_currency: 'SEK', rate: 9 }))) });
  const coa = await s.act('coa.list'), revenue = coa.find((a) => a.account_type === 'Revenue').account_code;
  for (const name of ['Alfa AB', 'Beta AB']) await s.act('partner.upsert', { partner: { name, is_vendor: true, default_ap_account: '2440', payment_terms_days: 30 } });
  const fxAcct = coa.find((a) => /valutakurs/i.test(a.account_name) && !/fordr|skuld/i.test(a.account_name)) || coa.find((a) => /valutakurs/i.test(a.account_name));
  await s.act('coa.upsert', { account: { ...fxAcct, default_role: 'FX Gain/Loss' } });
  const journals = await s.act('journals.list');
  const entries = (batch) => s.sql(`SELECT * FROM journal_entries WHERE company_id='${CO}' AND batch_id='${batch}'`);
  const TEXT = 'Åäö "citat" <b>&amp; \'x\'';

  const parts = {
    // ── Partner ──
    async Partner(p) {
      const F = {
        'pe-name': ['Gamma ' + TEXT, 'Gamma två'], 'pe-tax': ['556677-8899', ''], 'pe-ccy': ['EUR', 'USD', ''], 'pe-terms': ['15', '0', '45'],
        'pe-address': ['Gatan 1\n123 45 Umeå', 'Gatan 2', ''], 'pe-country': ['BR', 'CL', ''], 'pe-postal': ['123 45', ''], 'pe-city': ['Umeå ' + TEXT, ''], 'pe-state': ['SP', ''], 'pe-email': ['a@example.com', ''], 'pe-exp': ['5010', '6110', ''], 'pe-ap': ['2440', ''],
        'pe-cc': ['CA', 'CB', ''], 'pe-bg': ['5050-1055', ''], 'pe-pg': ['4-2', ''], 'pe-iban': ['SE45 5000 0000 0583 9825 7466', ''], 'pe-bic': ['ESSESESS', ''],
        'pe-rev': [revenue, ''], 'pe-ar': ['1510', ''], 'pe-vat': ['SE25', 'SE0', ''], 'pe-notes': ['Rad 1\nRad 2 ' + TEXT, ''], 'pe-customer': [true, false], 'pe-active': [true, false, true], 'pe-vendor': [true],
      };
      const ids = Object.keys(F), first = Object.fromEntries(ids.map((i) => [i, F[i][0]]));
      const save = async () => { await p.locator('#pe-save').click(); await p.waitForFunction(() => !/Saving/.test(document.getElementById('pe-msg').textContent) && document.getElementById('pe-msg').textContent); return p.locator('#pe-msg').innerText(); };
      await p.go('/partner/new');
      await p.locator('#pe-customer').check();
      const missing = await unknownFields(p, '.page', ids); ok('Partner: every field on the page has a check', !missing.length, missing);
      for (const i of ids) await setControl(p.locator('#' + i), first[i]);
      const m = await save(); ok('Partner: a new one is saved', /Saved/.test(m), m);
      const url = new URL(p.url()).pathname.replace('/' + CO, '');
      const row = async () => (await s.sql(`SELECT * FROM partners WHERE company_id='${CO}' AND partner_id='${url.split('/').pop()}'`))[0];
      const open = async () => { await p.go(url); await p.waitForFunction(() => document.getElementById('pe-name').value); };
      const plain = (o) => ({ ...o, 'pe-iban': String(o['pe-iban']).replace(/\s/g, '') });
      await open(); const now = plain(await readIds(p, ids));
      same('Partner: every field comes back as entered', now, plain(first));
      const cur = { ...now };
      const columns = { 'pe-name': 'name', 'pe-tax': 'tax_id', 'pe-ccy': 'default_currency', 'pe-terms': 'payment_terms_days', 'pe-address': 'address', 'pe-country': 'country', 'pe-postal': 'postal_code', 'pe-city': 'city', 'pe-state': 'state', 'pe-email': 'email', 'pe-exp': 'default_expense_account', 'pe-ap': 'default_ap_account', 'pe-cc': 'default_cost_center', 'pe-bg': 'bankgiro', 'pe-pg': 'plusgiro', 'pe-iban': 'iban', 'pe-bic': 'bic', 'pe-rev': 'default_revenue_account', 'pe-ar': 'default_ar_account', 'pe-vat': 'default_sales_vat_code', 'pe-notes': 'notes', 'pe-customer': 'is_customer', 'pe-active': 'is_active' };
      for (const i of ids) for (const v of F[i].slice(1)) {
        const what = `Partner: ${columns[i]} → ${v === '' ? '(cleared)' : String(v).split('\n')[0]}`;
        const before = await row(); await setControl(p.locator('#' + i), v); const msg = await save(); await open();
        cur[i] = v; const got = plain(await readIds(p, ids));
        if (!same(`${what} is saved, and nothing else changes`, got, cur)) { console.log('      ' + msg); Object.assign(cur, got); }
        const extra = changed(before, await row()).filter((c) => c !== columns[i]);
        if (extra.length) ok(`${what} leaves the rest of the record alone`, false, extra);
      }
    },

    // ── Voucher ──
    async Voucher(p) {
      const line = (i) => p.locator('#lines-body tr').nth(i);
      const L = { 'acct-input': 'account_code', 'debit-input': 'debit', 'credit-input': 'credit', 'desc-input': 'description', 'tax-select': 'vat_code', 'cc-input': 'cost_center', 'pc-input': 'profit_center' };
      const fill = async (head, lines) => {
        await p.go('/journal/voucher'); await p.waitForFunction(() => document.querySelectorAll('#entry-journal option').length > 1);
        for (const [id, v] of Object.entries(head)) { await setControl(p.locator('#' + id), v); await p.locator('#' + id).blur(); await p.waitForTimeout(150); }
        for (const [i, l] of lines.entries()) {
          if (i > 1) await p.locator('#btn-add-line').click();
          for (const [c, v] of Object.entries(l)) await setControl(line(i).locator('.' + c), v);
        }
        await p.locator('h1').first().click(); await p.settled();
      };
      const post = async () => { if (await p.locator('#btn-post').isDisabled()) return ['Post is off', null]; await p.locator('#btn-post').click(); await p.waitForFunction(() => document.getElementById('status-msg').textContent.trim()); await p.settled(); return [await p.locator('#status-msg').innerText(), await p.evaluate(() => window.currentBatchId)]; };
      const view = async (batch) => { await p.go('/journal/voucher?batch=' + batch); await p.locator('.jv-view-line').first().waitFor();
        return { head: await readIds(p, ['entry-date', 'entry-journal', 'entry-desc', 'entry-ccy']), lines: await p.locator('.jv-view-line').evaluateAll((r) => r.map((t) => [...t.cells].map((c) => c.innerText.trim()))) }; };
      const other = journals.find((j) => j.code === 'ADJ').journal_id;

      const lines = [
        { 'acct-input': '5010', 'debit-input': '100.55', 'desc-input': 'Rad ett ' + TEXT, 'tax-select': '', 'cc-input': 'CA' },
        { 'acct-input': '6110', 'debit-input': '20', 'desc-input': '', 'tax-select': '', 'cc-input': '', 'pc-input': 'PB' },
        { 'acct-input': '1930', 'credit-input': '120.55', 'desc-input': 'Rad tre', 'tax-select': '', 'cc-input': '', 'pc-input': '' }];
      await fill({ 'entry-date': '2026-03-04', 'entry-journal': other, 'entry-desc': 'Verifikat ' + TEXT, 'entry-ccy': 'SEK' }, lines);
      const missing = await unknownFields(p, '#page-main', [...Object.keys(L), 'entry-date', 'entry-journal', 'entry-desc', 'entry-ccy', 'entry-fx-rate']);
      ok('Voucher: every field on the page has a check', !missing.length, missing);
      const [m, batch] = await post(); ok('Voucher: posted', /Posted/.test(m), m);
      const v = await view(batch);
      same('Voucher: the header comes back as entered', v.head, { 'entry-date': '2026-03-04', 'entry-journal': other, 'entry-desc': 'Verifikat ' + TEXT, 'entry-ccy': 'SEK' });
      const rows = await entries(batch);
      const got = Object.fromEntries(rows.map((r) => [r.account_code, [num(r.debit), num(r.credit), r.description, r.cost_center, r.profit_center, day(r.date), r.journal_id]]));
      same('Voucher: every line is stored as entered', got, {
        5010: [100.55, 0, 'Rad ett ' + TEXT, 'CA', null, '2026-03-04', other], 6110: [20, 0, 'Verifikat ' + TEXT, null, 'PB', '2026-03-04', other], 1930: [0, 120.55, 'Rad tre', null, null, '2026-03-04', other] });
      ok('Voucher: and shown so', v.lines.length === 3 && v.lines.some((c) => c.includes('Rad ett ' + TEXT) && c.includes('CA')) && v.lines.some((c) => c.includes('PB')), v.lines);

      // The header's text when every line has its own.
      await fill({ 'entry-date': '2026-03-05', 'entry-journal': other, 'entry-desc': 'Rubriken' }, [{ 'acct-input': '5010', 'debit-input': '10', 'desc-input': 'a' }, { 'acct-input': '1930', 'credit-input': '10', 'desc-input': 'b' }]);
      const [, b2] = await post(); const v2 = await view(b2);
      ok('Voucher: its description is kept when every line has a text of its own', JSON.stringify([v2, await entries(b2)]).includes('Rubriken'), { header: v2.head['entry-desc'], lines: v2.lines.map((l) => l[3]) });

      // Something entered that can't be posted must be said, not dropped.
      await fill({ 'entry-date': '2026-03-06', 'entry-journal': other, 'entry-desc': 'x' }, [{ 'acct-input': '5010', 'debit-input': '10' }, { 'acct-input': '1930', 'credit-input': '10' }, { 'debit-input': '55', 'desc-input': 'glömt konto' }]);
      const [m3, b3] = await post();
      ok('Voucher: a line with an amount but no account is not dropped in silence', !b3, { message: m3, posted: !!b3 });

      // VAT code, foreign currency.
      const vat = 'SE25';
      await fill({ 'entry-date': '2026-03-07', 'entry-journal': other, 'entry-desc': 'Dollar', 'entry-ccy': 'USD', 'entry-fx-rate': '10.25' }, [{ 'acct-input': '6110', 'debit-input': '100', 'cc-input': 'CB' }, { 'acct-input': '1930', 'credit-input': '100' }]);
      const [m4, b4] = await post(); const e4 = b4 ? await entries(b4) : [];
      ok('Voucher: currency and rate are stored as entered', e4.length === 2 && e4.every((r) => r.currency === 'USD' && num(r.fx_rate) === 10.25 && num(r.debit_home) + num(r.credit_home) === 1025), [m4, e4.map((r) => [r.currency, r.fx_rate, r.debit_home])]);
      if (b4) { const v4 = await view(b4); ok('Voucher: the currency is shown when reopened', v4.head['entry-ccy'] === 'USD', v4.head); ok('Voucher: and so is the rate', /10[.,]25/.test(await p.locator('#page-main').innerText()) || (await p.locator('#entry-fx-rate').isVisible() && num(await p.locator('#entry-fx-rate').evaluate((e) => e.value)) === 10.25)); }
      await fill({ 'entry-date': '2026-03-08', 'entry-journal': other, 'entry-desc': 'Moms' }, [{ 'acct-input': '6110', 'debit-input': '100', 'tax-select': vat, 'cc-input': 'CA' }, { 'acct-input': '1930', 'credit-input': '125' }]);
      const [m5, b5] = await post(); const e5 = b5 ? await entries(b5) : [];
      ok('Voucher: the VAT code is stored', e5.some((r) => r.vat_code === vat), [m5, e5.map((r) => [r.account_code, r.debit, r.credit, r.vat_code])]);

      // Duplicate: the copy starts with, and posts, the same lines.
      for (const [name, b] of [['', batch], [' with VAT', b5]]) {
        if (!b) continue;
        await p.go('/journal/voucher?duplicate=' + b); await p.waitForFunction(() => document.querySelector('#entry-desc').value); await p.settled();
        ok(`Voucher${name}: a duplicate keeps date and journal`, (await p.locator('#entry-date').inputValue()) === (b === batch ? '2026-03-04' : '2026-03-08') && (await p.locator('#entry-journal').inputValue()) === other);
        const [dm, d] = await post(); const key = (rs) => rs.map((r) => [r.account_code, num(r.debit), num(r.credit), r.description, r.vat_code, num(r.vat_amount), r.vat_code ? num(r.net_amount) : 0, r.cost_center, r.profit_center, r.journal_id].join('|')).sort();
        const [x, y] = [key(await entries(b)), d && d !== b ? key(await entries(d)) : dm];
        ok(`Voucher${name}: a duplicate posts the same lines`, JSON.stringify(x) === JSON.stringify(y), { original: x, copy: y });
      }
    },

    // ── A rejected proposal, corrected ──
    async Correction(p) {
      const pr = await s.act('journal.propose', { description: 'Förslag', lines: [
        { account_code: '5010', debit: 80, date: '2026-04-02', description: 'hyra', cost_center: 'CA', profit_center: 'PA' }, { account_code: '1930', credit: 80, date: '2026-04-02', description: 'bank' }] });
      const id = pr.proposalId || pr.proposal_id;
      await s.act('journal.reject', { proposalId: id, reason: 'Fel konto', note: 'Fel konto' });
      await p.go('/journal/voucher?correct=' + id); await p.waitForFunction(() => document.querySelector('.debit-input')?.value, null, { timeout: 4000 }).catch(() => {});
      const got = await p.locator('#lines-body tr').evaluateAll((r) => r.map((t) => ['debit-input', 'credit-input', 'desc-input', 'cc-input', 'pc-input'].map((c) => t.querySelector('.' + c)?.value)));
      same('Correction: starts with everything the proposal had', { d: await p.locator('#entry-date').inputValue(), t: await p.locator('#entry-desc').inputValue(), got }, { d: '2026-04-02', t: 'Förslag', got: [['80', '', 'hyra', 'CA', 'PA'], ['', '80', 'bank', '', '']] });
    },

    // ── Bill: new, all fields ──
    async Bill(p) {
      const H = ['be-partner-name', 'be-date', 'be-due', 'be-ref', 'be-ccy', 'be-memo', 'be-payref'], R = ['bl-desc', 'bl-amt', 'bl-vat', 'bl-acct', 'bl-cc'];
      const head = { 'be-partner-name': 'Alfa AB', 'be-date': '2026-05-04', 'be-due': '2026-05-20', 'be-ref': 'F-1 "x" <b>', 'be-ccy': 'SEK', 'be-memo': 'Memo ' + TEXT, 'be-payref': '1234567897' };
      const lines = [['Rad ett ' + TEXT, '100.5', 'SE25', '5010', 'CA'], ['Rad två', '40', 'SE12', '6110', 'CB'], ['Utan moms', '7', '', '6110', '']];
      const rows = p.locator('#be-lines-body .bl-row:not(.bl-auto)');
      const read = async () => ({ ...(await readIds(p, H)), lines: await rows.evaluateAll((r, c) => r.map((t) => c.map((k) => { const v = t.querySelector('input.' + k)?.value ?? null; return k === 'bl-amt' && v ? v.replace(/\s/g, '').replace(',', '.') : v; })), R) }); // posted: "1 000,50"
      const pick = async (name) => { await p.locator('#be-partner-name').fill(name.slice(0, 4)); await p.waitForTimeout(150); await p.locator('.fb-dd-item', { hasText: name }).click(); };
      const settle = async () => { await p.locator('.be-gh-status').click(); await p.settled(); };
      const post = async () => { await settle(); await p.locator('#be-post').click(); await p.settled(); const again = p.locator('.fb-modal-overlay button', { hasText: 'Post anyway' }); if (await again.count()) await again.click();
        const left = await p.waitForURL(/payables/, { timeout: 12000, waitUntil: 'commit' }).then(() => true, () => false); return left ? null : p.locator('#be-msg').innerText(); };
      const open = async (id) => { await p.go('/bill/' + id); await p.waitForFunction(() => document.getElementById('be-partner-name').value); await p.waitForTimeout(150); };
      const byRef = async (ref) => (await s.sql(`SELECT * FROM bills WHERE company_id='${CO}' AND vendor_ref='${ref}'`))[0];

      await p.go('/bill/new');
      for (const [i, l] of lines.entries()) { if (i) await p.locator('#be-add-row-btn').click(); for (const [j, c] of R.entries()) await rows.nth(i).locator('input.' + c).fill(l[j]); }
      const missing = await unknownFields(p, '#page-main', [...H, ...R, 'be-doctype', 'be-credits', 'bl-auto-amt']); ok('Bill: every field on the page has a check', !missing.length, missing);
      await pick('Alfa AB'); for (const h of H.slice(1)) await p.locator('#' + h).fill(head[h]);
      const err = await post(); ok('Bill: a new one is posted', !err, err);
      const b = await byRef('F-1 "x" <b>'); if (!b) return;
      await open(b.bill_id); const want = { ...head, lines };
      const norm = (o) => ({ ...o, lines: o.lines.map((l) => l.map((v, i) => (i === 1 ? String(num(v)) : v))) });
      same('Bill: every field comes back as entered', norm(await read()), norm(want));
      const journal = await s.sql(`SELECT account_code, debit, credit, cost_center FROM journal_entries WHERE company_id='${CO}' AND bill_id='${b.bill_id}'`);
      ok('Bill: its lines are booked with account, amount and center', journal.some((r) => r.account_code === '5010' && num(r.debit) === 100.5 && r.cost_center === 'CA') && journal.some((r) => r.account_code === '6110' && num(r.debit) === 40 && r.cost_center === 'CB'), journal);

      // A posted bill: the three fields that can still be changed, one at a time.
      const cur = await read(); let was = await byRef('F-1 "x" <b>');
      const row = async () => (await s.sql(`SELECT * FROM bills WHERE company_id='${CO}' AND bill_id='${b.bill_id}'`))[0];
      for (const [f, col, v] of [['be-due', 'due_date', '2026-06-01'], ['be-payref', 'payment_reference', '1234566'], ['be-payref', 'payment_reference', ''], ['be-ref', 'vendor_ref', 'F-1b'], ['be-ref', 'vendor_ref', '']]) {
        await p.locator('#' + f).fill(v); await p.locator('#' + f).blur(); await p.settled(); const said = await p.locator('#be-msg').innerText();
        await open(b.bill_id); const now = await read(); const isNow = await row();
        const refused = now[f] !== v && said && !/Saved/.test(said);
        if (refused) ok(`Posted bill: ${col} → ${v || '(cleared)'} is refused with a reason`, true); else { cur[f] = v; same(`Posted bill: ${col} → ${v || '(cleared)'} is saved, and nothing else changes`, now, cur); }
        const extra = changed(was, isNow).filter((c) => c !== col); if (extra.length) ok(`Posted bill: ${col} leaves the rest of the record alone`, false, extra); was = isNow;
      }

      // Credit note: starts as the bill, and keeps what is entered.
      await p.go('/bill/new?credits=' + b.bill_id); await p.waitForFunction(() => document.getElementById('be-partner-name').value); await p.settled();
      const cn = await read(); same('Credit note: starts with the bill’s partner, currency and lines', norm({ 'be-partner-name': cn['be-partner-name'], 'be-ccy': cn['be-ccy'], lines: cn.lines }), norm({ 'be-partner-name': 'Alfa AB', 'be-ccy': 'SEK', lines }));
      for (const [h, v] of [['be-ref', 'K-1'], ['be-date', '2026-05-10'], ['be-memo', 'Kredit'], ['be-payref', '']]) await p.locator('#' + h).fill(v);
      const e2 = await post(); const c = await byRef('K-1'); ok('Credit note: posted', !e2 && !!c, e2);
      if (c) { await open(c.bill_id); const r = await read(); same('Credit note: comes back as entered', norm(r), norm({ 'be-partner-name': 'Alfa AB', 'be-date': '2026-05-10', 'be-due': '2026-05-10', 'be-ref': 'K-1', 'be-ccy': 'SEK', 'be-memo': 'Kredit', 'be-payref': '', lines })); ok('Credit note: linked to its bill', c.doc_type === 'credit_note' && c.credits_bill_id === b.bill_id, [c.doc_type, c.credits_bill_id]); }
    },
  };

  // ── An unposted (read by the agent) bill: change one field, approve, reopen ──
  const H = ['be-partner-name', 'be-date', 'be-due', 'be-ref', 'be-ccy', 'be-memo', 'be-payref'], R = ['bl-desc', 'bl-amt', 'bl-vat', 'bl-acct', 'bl-cc'];
  const edits = [['nothing'], ['be-partner-name', 'Beta AB'], ['typed supplier'], ['be-date', '2026-06-05'], ['be-due', '2026-07-30'], ['be-ref', 'NY'], ['be-ref', ''], ['be-ccy', 'USD'], ['be-memo', 'Nytt memo'], ['be-memo', ''], ['be-payref', '1234566'], ['be-payref', ''],
    ['bl-desc', 'Ny text'], ['bl-desc', ''], ['bl-amt', '333'], ['bl-vat', 'SE12'], ['bl-vat', ''], ['bl-acct', '6110'], ['bl-cc', 'CB'], ['bl-cc', ''], ['add line'], ['delete line'], ['VAT amount', '24.5']];
  const chunk = (n) => async (p) => {
    p.on('response', async (r) => { if (process.env.DEBUG && /bill.draft.post/.test(r.request().postData() || '')) console.log('POST', r.status(), (await r.text().catch((e) => e.message)).slice(0, 300)); });
    for (const [i, [f, v]] of edits.entries()) {
      if (i % 3 !== n) continue;
      const net = 100 + i, what = `Draft bill: ${f}${v === undefined ? '' : ' → ' + (v || '(cleared)')}`;
      const { billId } = await s.act('bill.draft.save', { bill: { partner_name: 'Alfa AB', partner_id: (await s.act('partner.list')).find((x) => x.name === 'Alfa AB').partner_id, ap_account: '2440', vendor_ref: 'D' + i, date: `2026-0${1 + (i % 6)}-0${1 + (i % 9)}`, due_date: '2026-08-10', currency: 'SEK', description: 'Memo', payment_reference: '1234567897',
        lines: [{ description: 'Ett', amount: net, expense_account: '5010', vat_code: 'SE25', cost_center: 'CA', profit_center: 'PA' }, { description: 'Två', amount: 10, expense_account: '6110', cost_center: 'CB' }] } });
      const rows = p.locator('#be-lines-body .bl-row:not(.bl-auto)');
      const open = async () => { await p.go('/bill/' + billId); await p.waitForFunction(() => document.getElementById('be-partner-name').value); await p.waitForTimeout(150); };
      const read = async () => ({ ...(await readIds(p, H)), lines: await rows.evaluateAll((r, c) => r.map((t) => c.map((k) => (k === 'bl-amt' ? String(Number(t.querySelector('input.' + k).value.replace(/\s/g, '').replace(',', '.'))) : t.querySelector('input.' + k)?.value ?? null))), R) });
      await open(); const want = await read();
      if (f === 'nothing') same('Draft bill: opens with everything it was saved with', want, { 'be-partner-name': 'Alfa AB', 'be-date': '2026-01-01', 'be-due': '2026-08-10', 'be-ref': 'D0', 'be-ccy': 'SEK', 'be-memo': 'Memo', 'be-payref': '1234567897', lines: [['Ett', '100', 'SE25', '5010', 'CA'], ['Två', '10', '', '6110', 'CB']] });
      else if (f === 'typed supplier') { await p.locator('#be-partner-name').fill('Beta AB'); want['be-partner-name'] = 'Beta AB'; }
      else if (f === 'add line') { await p.locator('#be-add-row-btn').click(); const l = ['Tre', '5', 'SE12', '6110', 'CA']; for (const [j, c] of R.entries()) await rows.nth(2).locator('input.' + c).fill(l[j]); want.lines.push(l); }
      else if (f === 'delete line') { await rows.nth(1).locator('.be-line-x').evaluate((b) => b.click()); want.lines.pop(); }
      else if (f === 'VAT amount') await p.locator('.bl-auto .bl-auto-amt').first().fill(v);
      else if (f.startsWith('bl-')) { await rows.first().locator('input.' + f).fill(v); want.lines[0][R.indexOf(f)] = v; }
      else if (f === 'be-partner-name') { await p.locator('#' + f).fill('Beta'); await p.waitForTimeout(150); await p.locator('.fb-dd-item', { hasText: v }).click(); want[f] = v; want['be-due'] = await p.locator('#be-due').inputValue(); }
      else { await p.locator('#' + f).fill(v); want[f] = v; }
      await p.locator('h1').first().click(); await p.settled();
      const before = (await s.sql(`SELECT * FROM bills WHERE bill_id='${billId}'`))[0];
      await p.evaluate(() => { window.__said = []; const m = document.getElementById('be-msg'); new MutationObserver(() => m.textContent && window.__said.push(m.textContent)).observe(m, { childList: true, characterData: true, subtree: true }); });
      await p.locator('#be-post').click(); await p.settled();
      const again = p.locator('.fb-modal-overlay button', { hasText: 'Post anyway' }); if (await again.count()) await again.click();
      if (f === 'be-ref' && !v) { await p.settled(); const m = await p.locator('#be-msg').innerText(); ok('Draft bill: approval without an invoice number is refused, and the page says why', /ref/i.test(m), { message: m }); continue; }
      // A warning that is new after posting stays to be read: the page is locked, and Back leaves it.
      if (f === 'VAT amount') { await p.waitForFunction(() => /⚠/.test(document.getElementById('be-msg').textContent), null, { timeout: 12000 }).catch(() => {}); await p.waitForTimeout(1500);
        ok('Draft bill: a new warning after posting stays, and the bill can’t be posted twice', /\/bill\//.test(p.url()) && await p.evaluate(() => /⚠/.test(document.getElementById('be-msg').textContent) && document.getElementById('be-post').disabled && ![...document.querySelectorAll('.be-grid-header input')].some((x) => !x.disabled)));
        await p.locator('#be-save').click(); }
      if (!(await p.waitForURL(/payables/, { timeout: 12000, waitUntil: 'commit' }).then(() => true, () => false))) { const m = JSON.stringify(await p.evaluate(() => window.__said).catch(() => '')); ok(`${what}: approved`, false, m + ' ' + (await p.locator('.fb-modal-overlay').innerText().catch(() => '')) + ' @ ' + p.url()); if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/draft-${i}.png` }); await p.evaluate(() => { window.onbeforeunload = null; }); continue; }
      await open(); same(`${what} is saved when approved, and nothing else changes`, await read(), want);
      const after = (await s.sql(`SELECT * FROM bills WHERE bill_id='${billId}'`))[0], je = await s.sql(`SELECT * FROM journal_entries WHERE bill_id='${billId}'`);
      const lines = await s.sql(`SELECT * FROM bill_lines WHERE bill_id='${billId}' ORDER BY line_number`);
      if (f === 'VAT amount') ok('Draft bill: the VAT amount entered is the one booked', num(after.vat_amount) === 24.5, after.vat_amount);
      if (f !== 'bl-cc') ok(`${what}: the first line keeps its profit center`, lines[0].profit_center === 'PA', lines[0].profit_center);
      ok(`${what}: the books agree with the bill`, je.length > 2 && je.every((r) => r.currency === want['be-ccy'] && day(r.date) === want['be-date']) && Math.abs(je.reduce((t, r) => t + num(r.debit) - num(r.credit), 0)) < 0.005 && num(after.net_amount) === want.lines.reduce((t, l) => t + num(l[1]), 0), { net: after.net_amount, je: je.map((r) => [r.account_code, r.debit, r.credit, r.currency, day(r.date)]) });
      if (f === 'typed supplier') ok('Draft bill: a supplier typed in full is linked to its card', !!after.partner_id, after.partner_id); else if (f !== 'be-partner-name') ok(`${what}: still the same supplier`, after.partner_id === before.partner_id, [before.partner_id, after.partner_id]);
    }
  };
  for (const n of [0, 1, 2]) parts['Draft bill ' + n] = chunk(n);

  // ── New payment ──
  parts.Payment = async (p) => {
    const mk = (ref, amount, currency) => s.act('bill.create', { bill: { partner_name: 'Beta AB', vendor_ref: ref, date: '2026-02-03', due_date: '2026-03-03', currency, ap_account: '2440', lines: [{ description: 'x', amount, expense_account: '5010' }] } });
    const pay = async (id, part, fields) => {
      await p.go('/payment/new?billId=' + id); await p.waitForSelector('.pn-bill-row');
      const missing = await unknownFields(p, '#page-main', ['pn-partner', 'pn-date', 'pn-acct', 'pn-ref', 'pn-fx', 'pn-alloc', 'pn-check']); if (missing.length) ok('Payment: every field on the page has a check', false, missing);
      await p.locator('.pn-alloc:enabled').first().fill(part); for (const [i, v] of Object.entries(fields)) await p.locator('#' + i).fill(v);
      await p.locator('h1').first().click(); await p.settled(); await p.locator('#pn-save').click();
      const left = await p.waitForURL(/payables/, { timeout: 12000, waitUntil: 'commit' }).then(() => true, () => false); return left ? null : 'refused: ' + (await p.locator('#pn-msg').innerText());
    };
    const a = await mk('P1', 500, 'SEK');
    const e = await pay(a.billId, '123.45', { 'pn-date': '2026-02-20', 'pn-acct': '1930', 'pn-ref': 'Ref ' + TEXT }); ok('Payment: recorded', !e, e);
    const [r] = await s.sql(`SELECT * FROM payments WHERE company_id='${CO}' AND bill_id='${a.billId}'`); const je = r ? await entries(r.batch_id) : [];
    ok('Payment: amount, date and reference are stored as entered', r && num(r.amount) === 123.45 && day(r.date) === '2026-02-20' && r.reference === 'Ref ' + TEXT, r);
    ok('Payment: booked on that account and day', je.some((x) => x.account_code === '1930' && num(x.credit) === 123.45 && day(x.date) === '2026-02-20'), je.map((x) => [x.account_code, x.debit, x.credit, day(x.date)]));
    await p.go('/bank?t=payments&start=2026-01-01&end=2026-12-31'); const tab = p.locator('.tab', { hasText: 'Payments' }); if (await tab.count()) await tab.first().click(); await p.settled();
    ok('Payment: listed with its reference', (await p.locator('#page-main').innerText()).includes('Ref ' + TEXT), p.url());
    const c = await mk('P3', 50, 'SEK'); const e3 = await pay(c.billId, '50', { 'pn-date': '2027-02-20', 'pn-acct': '1930' });
    ok('Payment: a refused one says why', !e3 || e3.length > 'refused: '.length + 5, e3);
    const u = await mk('P2', 100, 'USD');
    const e2 = await pay(u.billId, '100', { 'pn-date': '2026-02-21', 'pn-acct': '1930', 'pn-ref': 'USD-1', 'pn-fx': '11.5' }); ok('Payment in dollars: recorded', !e2, e2);
    const [r2] = await s.sql(`SELECT * FROM payments WHERE company_id='${CO}' AND bill_id='${u.billId}'`); const j2 = r2 ? await entries(r2.batch_id) : [];
    ok('Payment in dollars: the rate entered is the one used', j2.some((x) => x.account_code === '1930' && Math.abs(num(x.credit_home) - 1150) < 0.01), j2.map((x) => [x.account_code, x.debit_home, x.credit_home, x.fx_rate]));
  };

  // ── New company, then its opening balances ──
  parts['New company'] = async (p) => {
    await p.goto(srv.baseUrl + '/setup/new-company', { waitUntil: 'networkidle' });
    await p.locator('#nc-name').fill('Nytt Bolag "X" AB'); await p.locator('#nc-taxid').fill('556677-8899');
    await p.locator('#nc-adv-btn').click(); await p.locator('#nc-id').fill('nytt_x'); await p.locator('#nc-currency').fill('EUR');
    const seen = new Set(); const step = async () => { for (const x of await unknownFields(p, 'body', ['nc-name', 'nc-country', 'nc-taxid', 'nc-id', 'nc-currency', 'nc-fy-start', 'nc-fy-end', 'nc-vat'])) seen.add(x); };
    await step(); await p.locator('#btn-next').click(); await p.settled();
    await p.locator('#nc-fy-start').fill('2026-05-01'); await p.locator('#nc-fy-end').fill('2027-04-30'); await p.locator('#nc-vat').selectOption({ index: 1 }); const vat = await p.locator('#nc-vat').inputValue();
    const choose = async (what, v) => { const c = p.locator(`#nc-${what} [data-value="${v}"]`); if (await c.count()) { await c.click(); return true; } return false; };
    const method = await choose('method', 'cash'), standard = await choose('standard', 'K3'); await step();
    for (let i = 0; i < 4 && !/\/start/.test(p.url()); i++) { const empty = p.locator('[data-value="balances"]:visible, [data-value="fresh"]:visible'); if (await empty.count()) await empty.first().click(); await p.locator('#btn-next').click(); await p.settled(); }
    const [c] = await s.sql(`SELECT * FROM v_companies_latest WHERE company_id='nytt_x'`);
    ok('New company: every field on the page has a check', !seen.size, [...seen]);
    same('New company: everything is stored as entered', c ? { name: c.company_name, tax: String(c.tax_id).replace(/\D/g, ''), ccy: c.currency, start: day(c.fy_start), end: day(c.fy_end), vat: c.vat_registered, method: c.accounting_method, standard: c.reporting_standard } : {},
      { name: 'Nytt Bolag "X" AB', tax: '5566778899', ccy: 'EUR', start: '2026-05-01', end: '2027-04-30', vat: /^(yes|true|1)$/i.test(vat), ...(method ? { method: 'cash' } : {}), ...(standard ? { standard: 'K3' } : {}) });
    if (!c) return;
    const defaults = await s.sql("SELECT default_role, account_code FROM accounts WHERE company_id='nytt_x' AND default_role IS NOT NULL");
    same('New company: starts with the usual default accounts', Object.fromEntries(defaults.map((d) => [d.default_role, d.account_code])), { AP: '2440', 'FX Gain/Loss': '7960', Cash: '1930', 'Bank charges': '6570' });
    await p.goto(srv.baseUrl + '/nytt_x/start?how=balances', { waitUntil: 'networkidle' });
    const r = p.locator('#st-ob-body tr'); await r.nth(0).locator('.acct').fill('1930'); await r.nth(0).locator('.dr').fill('25000.75'); await r.nth(1).locator('.acct').fill('2081'); await r.nth(1).locator('.cr').fill('25000.75');
    await p.locator('h1').first().click(); await p.settled(); await p.locator('#st-ob-post').click(); await p.settled();
    const ob = await s.sql("SELECT account_code, debit, credit, date FROM journal_entries WHERE company_id='nytt_x' ORDER BY 1");
    ok('Opening balances: posted as entered, on the first day', ob.length === 2 && num(ob[0].debit) === 25000.75 && num(ob[1].credit) === 25000.75 && ob.every((x) => day(x.date) === '2026-05-01'), [ob, await p.locator('#st-ob-msg').innerText()]);
  };

  // ── Inbox: a partner the agent proposes, corrected before approval ──
  parts['Inbox partner'] = async (p) => {
    await s.sql(`INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('agent@rt', '${CO}', 'agent', now(), 'test'), ('owner@rt', '${CO}', 'owner', now(), 'test')`);
    const F = { 'pf-vendor': 'is_vendor', 'pf-customer': 'is_customer', 'pf-exp': 'default_expense_account', 'pf-ap': 'default_ap_account' };
    const proposed = { is_vendor: true, is_customer: false, default_expense_account: '5010', default_ap_account: '2440' };
    for (const [i, change] of [{}, { 'pf-customer': true }, { 'pf-exp': '6110' }, { 'pf-exp': '' }, { 'pf-ap': '' }].entries()) {
      const name = ['Kvarnbergs Tryckeri', 'Solvik Transport', 'Nordlund Kontor', 'Fjällbete Kaffe', 'Havsörn Data'][i], what = `Inbox partner: ${Object.keys(change)[0] ? F[Object.keys(change)[0]] + ' → ' + (Object.values(change)[0] || '(cleared)') : 'approved as proposed'}`;
      await s.act('partner.propose', { userEmail: 'agent@rt', name, evidence: { source: 'test' }, ...proposed, suggested_vat_code: 'SE25' });
      await p.go(''); await p.locator('.tabs .tab', { hasText: 'Partners' }).click();
      const tr = p.locator('#partners-tbody tr', { hasText: name }); await tr.first().waitFor();
      if (!i) { const m = await unknownFields(p, '#partners-tbody', [...Object.keys(F), 'pf-vat', 'fb-sel']); ok('Inbox partner: every field has a check', !m.length, m); }
      for (const [c, v] of Object.entries(change)) await setControl(tr.locator('.' + c), v);
      await p.evaluate(() => document.activeElement.blur());
      // Sorting redraws the rows: the change must survive, and the boxes still search.
      await p.locator('#tab-partners thead th', { hasText: 'Name' }).click(); await p.settled();
      if (!i) { await tr.locator('.pf-exp').click(); await tr.locator('.pf-exp').fill('5010'); ok('Inbox partner: the account box still searches after sorting', await p.locator('.fb-dd-item').first().isVisible().catch(() => false)); await p.keyboard.press('Escape'); await p.evaluate(() => document.activeElement.blur()); }
      await tr.locator('td').first().click(); await p.keyboard.press('y'); await p.settled();
      await p.locator('.fb-modal-overlay button', { hasText: /approve/i }).click(); await p.settled();
      const [r] = await s.sql(`SELECT * FROM partners WHERE company_id='${CO}' AND name='${name}'`);
      const want = { ...proposed }; for (const [c, v] of Object.entries(change)) want[F[c]] = v === '' ? null : v;
      same(what, r ? Object.fromEntries(Object.keys(want).map((k) => [k, r[k]])) : {}, want);
    }
  };

  // ── Reconciliation: a tick stays, on that voucher only ──
  parts.Reconciliation = async (p) => {
    const ids = [];
    for (const n of [1, 2]) ids.push((await s.act('journal.post', { journalId: journals.find((j) => j.code === 'ADJ').journal_id, lines: [{ account_code: '5010', debit: 10 * n, date: '2026-01-1' + n, description: 'avst ' + n }, { account_code: '1930', credit: 10 * n, date: '2026-01-1' + n, description: 'avst ' + n }] })).batchId);
    const open = async () => { await p.go('/bank?t=reconciliation&start=2026-01-01&end=2026-12-31'); await p.locator('.tab', { hasText: 'Reconciliation' }).first().click(); await p.locator('#recon-account').selectOption('1930'); await p.waitForSelector('#recon-tbody .recon-clear-cell'); await p.settled(); };
    const box = (n) => p.locator('#recon-tbody tr', { hasText: 'avst ' + n }).locator('.recon-clear-box'); const on = async () => [await box(1).evaluate((e) => e.classList.contains('cleared')), await box(2).evaluate((e) => e.classList.contains('cleared'))];
    const before = [await entries(ids[0]), await entries(ids[1])];
    await open(); await box(1).click(); await p.settled(); await open(); same('Reconciliation: a tick is saved, for that voucher only', await on(), [true, false]);
    await box(1).click(); await p.settled(); await open(); same('Reconciliation: and can be taken off', await on(), [false, false]);
    const after = [await entries(ids[0]), await entries(ids[1])]; ok('Reconciliation: the vouchers themselves are unchanged', before.flat().every((b) => changed(b, after.flat().find((a) => a.entry_id === b.entry_id)).filter((c) => !/clear/.test(c)).length === 0));
  };

  // ── Closing checklist: a tick stays, and changes nothing else on the period ──
  parts.Checklist = async (p) => {
    const all = () => s.sql(`SELECT * FROM periods WHERE company_id='${CO}' ORDER BY period_name`);
    // A year that has ended: only that has steps to tick by hand.
    await s.act('period.upsert', { period: { period_id: 'FY2025', start_date: '2025-01-01', end_date: '2025-12-31' } });
    const list = await s.act('period.list'); const per = list[0];
    await s.act('period.upsert', { period: { period_id: per.period_id, period_name: per.period_id, start_date: day(per.start_date), end_date: day(per.end_date), locked: false, tax_attrs: { ...(typeof per.tax_attrs === 'string' ? JSON.parse(per.tax_attrs || '{}') : per.tax_attrs || {}) } } });
    const before = await all();
    const open = async () => { await p.go('/calendar'); await p.locator('.tab', { hasText: /checklist/i }).first().click(); await p.waitForSelector('#checklist-body [data-act="period-check-attest"]'); };
    const attested = (rs) => rs.map((r) => Object.keys((typeof r.tax_attrs === 'string' ? JSON.parse(r.tax_attrs || '{}') : r.tax_attrs || {}).checklist || {}).length);
    await open(); const chip = p.locator('#checklist-body [data-act="period-check-attest"]').first(); const t0 = await chip.innerText();
    await chip.click(); await p.settled(); await open(); const mid = await all();
    ok('Checklist: a tick is saved', attested(mid).reduce((a, b) => a + b, 0) === 1 && (await p.locator('#checklist-body').innerText()).length > 0, [t0, attested(mid)]);
    const other = mid.map((r, i) => [r.period_name, changed(before[i], r).filter((c) => c !== 'tax_attrs').map((c) => [c, before[i][c], r[c]])]).filter((x) => x[1].length); ok('Checklist: nothing else on the period changes', !other.length, other);
    await p.locator('#checklist-body [data-act="period-check-attest"]').first().click(); await p.settled(); ok('Checklist: and can be taken off', attested(await all()).every((n) => n === 0), attested(await all()));
  };

  const only = process.env.ONLY;
  const jobs = Object.entries(parts).filter(([n]) => !only || new RegExp(only).test(n));
  const worker = async () => {
    for (let j; (j = jobs.shift());) {
      const p = await s.open();
      try { await j[1](p); } catch (e) { ok(`${j[0]}: ran to the end`, false, e.message.split('\n').slice(0, 4).join(' | ') + ' @ ' + p.url() + ' ' + ((e.stack || '').match(/roundtrip-forms-ux.mjs:\d+/) || '')); } finally { await p.context().close(); }
    }
  };
  await Promise.all([1, 2, 3, 4, 5].map(worker));
  ok('no page errors', !s.errors.length, s.errors);
});
