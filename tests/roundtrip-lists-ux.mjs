// tests/roundtrip-lists-ux.mjs — every editable list and setting: what is
// entered is there after loading the page again, and changing one field
// changes nothing else (see tests/lib/roundtrip.mjs).
//   Run: node tests/roundtrip-lists-ux.mjs   (skips without Chromium)
import { main, session, checkList, checkSettings, ok, changed, setControl, openListRow, writeRow } from './lib/roundtrip.mjs';
import { apiPost } from './lib/test-server.mjs';

const CO = 'rtl';
const at = (table, where) => `SELECT * FROM ${table} WHERE company_id='${CO}' AND ${where}`;

await main(async (browser, srv) => {
  const company = (id, name) => apiPost(srv.baseUrl, 'setup.add_company', id, { firstPeriod: true, company: { company_id: id, company_name: name, jurisdiction: 'SE', currency: 'SEK', vat_registered: true, fy_start: '2026-01-01', fy_end: '2026-12-31' } }, id);
  await company(CO, 'Lists AB');
  const s = await session(browser, srv, CO);
  const all = [s];
  for (const key of ['centers_enabled', 'multi_currency']) await s.act('posting_rules.attr.save', { key, value: true });
  await s.act('center.upsert', { center: { center_id: 'PA', center_type: 'Profit', name: 'A' } });
  await s.act('center.upsert', { center: { center_id: 'PB', center_type: 'Profit', name: 'B' } });
  // What the partner list doesn't show must survive an edit there.
  await s.act('partner.upsert', { partner: { name: 'Fullt AB', is_vendor: true, is_customer: true, tax_id: '556677-8899', address: 'Gatan 1', email: 'a@example.com', notes: 'Note', default_revenue_account: '3010', default_ar_account: '1510', default_cost_center: null, payment_terms_days: 20 } });
  await s.act('period.upsert', { period: { period_id: 'FYX', period_name: 'FYX', start_date: '2024-01-01', end_date: '2024-12-31', locked: false, tax_attrs: { checklist: { bank: true }, loss_cf: 5 } } });

  const lists = [
    { name: 'Chart of accounts', url: '/accounting?tab=coa', body: 'coa-body', first: 'account_name', find: 'Testkonto',
      row: at('accounts', "account_code='5999'"),
      fields: { account_code: ['5999'], account_name: ['Testkonto', 'Testkonto två'], account_type: ['Expense'], account_subtype: ['Cost of Goods Sold', 'Depreciation', ''], cf_category: ['Operating', 'NonCash', ''], is_active: [true, false], default_role: ['Bank charges', ''], effective_from: ['2025-02-03', '2024-05-06'] } },
    { name: 'VAT code', url: '/accounting?tab=taxcodes', body: 'taxcodes-body', first: 'description', find: 'Testmoms',
      row: at('vat_codes', "vat_code='TVAT'"), column: { in_acct: 'vat_account_input', out_wht_acct: 'vat_account_output' },
      fields: { type: ['VAT'], code: ['TVAT'], description: ['Testmoms', 'Testmoms två'], rate: ['0.07', '0.125', '0'], in_acct: ['2641', '2645', ''], out_wht_acct: ['2611', '2440', ''], is_reverse_charge: [true, false], report_box: ['48', '30', ''], is_active: [true, false] } },
    { name: 'WHT code', url: '/accounting?tab=taxcodes', body: 'taxcodes-body', first: 'description', find: 'Testkälla',
      row: at('wht_codes', "wht_code='TWHT'"), column: { out_wht_acct: 'wht_account' },
      fields: { type: ['WHT'], code: ['TWHT'], description: ['Testkälla', 'Testkälla två'], rate: ['0.3', '0.125'], in_acct: [undefined], is_reverse_charge: [undefined], out_wht_acct: ['2710', '2440'], report_box: ['11', '12', ''], is_active: [true, false] } },
    { name: 'Journal', url: '/accounting?tab=journals', body: 'journals-body', first: 'name', find: 'Testjournal',
      row: at('journals', "code='TJ'"), fields: { code: ['TJ'], name: ['Testjournal', 'Testjournal två'], active: [true, false] } },
    { name: 'Center', url: '/accounting?tab=centers', body: 'centers-body', first: 'name', find: 'Testställe',
      row: at('centers', "center_id='CT'"), fields: { center_id: ['CT'], name: ['Testställe', 'Testställe två'], center_type: ['Cost'], profit_center_id: ['PA', 'PB', ''], is_active: [true, false] } },
    { name: 'Booking rule', url: '/accounting?tab=rules', body: 'rules-tbody', first: 'pattern', find: 'PARKERING',
      row: at('bank_mappings', "pattern LIKE 'PARKERING%'"), column: { debit_account: ['debit_account', 'credit_account'], center: ['cost_center', 'profit_center'] },
      fields: { statement_account: ['1930', ''], pattern: ['PARKERING', 'PARKERING NORD'], match_type: ['starts_with', 'exact'], amount_sign: ['negative', 'any'], debit_account: ['5800', '6110'], center: ['cost:CX', 'profit:PA', ''], is_active: [true, false] } },
    { name: 'Period', url: '/calendar', body: 'periods-body', first: 'start_date', find: 'FY2025T', findBy: 'id',
      row: at('periods', "period_name='FY2025T'"), fields: { period_name: ['FY2025T'], start_date: ['2025-01-01', '2025-02-01'], end_date: ['2025-12-31', '2025-11-30'], locked: [false, true, false] } },
    { name: 'Exchange rate', url: '/exchange-rates?start=2026-01-01&end=2026-12-31', body: 'fx-rates-body', ready: (p) => p.locator('#fx-foreign-currency').selectOption('USD'), first: 'rate', find: 'USD', findBy: 'id',
      row: "SELECT * FROM fx_rates WHERE from_currency='USD' AND date='2026-02-03'",
      fields: { date: ['2026-02-03'], from_currency: ['USD'], to_currency: ['SEK'], rate: ['10.5', '10.512345'] } },
  ];
  await s.act('center.upsert', { center: { center_id: 'CX', center_type: 'Cost', name: 'X' } });

  // A balance in dollars, so the exchange-rate page lists that currency.
  await s.act('fx.rates.save', { rates: [{ date: '2026-02-01', from_currency: 'USD', to_currency: 'SEK', rate: 9 }] });
  await s.act('journal.post', { lines: [{ account_code: '1930', debit: 10, date: '2026-02-02', currency: 'USD', fx_rate: 9, description: 'x' }, { account_code: '2440', credit: 10, date: '2026-02-02', currency: 'USD', fx_rate: 9, description: 'x' }] });

  const companyCols = ['company_name', 'tax_id', 'currency', 'jurisdiction', 'reporting_standard', 'accounting_method', 'vat_registered'];
  const sheets = [
    { tab: 'company', body: 'company-attrs-body',
      stored: Object.fromEntries(companyCols.map((k) => [k, 'company:' + k])),
      values: { company_id: { readonly: true }, reporting_standard: ['K3', 'K2'], accounting_method: ['cash', 'accrual'], company_name: ['Nya Namnet AB', 'Settings AB'], currency: ['EUR', 'SEK'], jurisdiction: { skip: 'changes the country’s rules, not a value to keep' }, tax_id: ['556677-8899', ''],
        contact_address: ['Gatan 1 "B" <i>', ''], contact_postnr: ['123 45', ''], contact_postort: ['Umeå', ''], contact_contact_name: ['Åke Ö', ''], contact_contact_phone: ['070-123 45 67', ''], contact_contact_email: ['a@example.com', ''] } },
    { tab: 'bookkeeping', body: 'ext-postrules-body', stored: { multi_currency: 'fx_tracking' },
      values: { fx_provider: { skip: 'choosing a provider downloads rates from the internet' }, fx_provider_api_key: { skip: 'a secret is never shown again' },
        fx_match_band_pct: ['1.5', '0'], vat_tolerance: ['2.5', '0'], vat_tolerance_pct: ['1.5', '0'], bill_extraction_tolerance: ['3', '0'], bill_match_tolerance_pct: ['4', '0'], write_off_threshold: ['7', '0'], write_off_threshold_pct: ['2', '0'] } },
    { tab: 'invoicing', body: 'invoicing-body', on: 'invoicing_enabled', stored: Object.fromEntries(['vat_number', 'registered_office', 'f_tax', 'payment_qr', 'bankgiro', 'plusgiro', 'iban', 'bic', 'terms_days', 'interest_text', 'footer'].map((k) => [k, 'invoice_' + k])),
      values: { country_rules: { readonly: true }, address: { readonly: true }, next_number: { skip: 'not a setting: covered by api/test/invoicing.test.js' }, vat_number: ['SE556016068001', ''], registered_office: ['Orten', ''], bankgiro: ['5050-1055', ''], plusgiro: ['4-2', ''], iban: ['SE45 5000 0000 0583 9825 7466', ''], bic: ['ESSESESS', ''],
        terms_days: ['20', '0'], interest_text: ['Ränta "8 %" <b>', ''], footer: ['Tack & välkommen', ''] } },
    { tab: 'ai', body: 'ext-ai-body', values: { ai_provider: { skip: 'fills in the address and models, covered by its own tests' }, llm_api_key: { skip: 'a secret is never shown again' }, llm_model: ['model/a', 'model/b', ''], llm_vision_model: ['model/v', ''], choose_models: { skip: 'a button' }, test_connection: { skip: 'a button' }, agent_enabled: { skip: 'starts the agent' } } },
    { tab: 'ai', body: 'ai-adv-body', part: ', Advanced', before: (p) => p.locator('#ai-adv').evaluate((d) => { d.open = true; }),
      values: { llm_endpoint_url: ['http://127.0.0.1:9/v1', ''], llm_vision_endpoint_url: ['http://127.0.0.1:9/v2', ''], llm_vision_api_key: { skip: 'a secret is never shown again' }, llm_temperature: ['0.4', '0'], agent_inbox_path: [srv.dir + '/inbox-a', ''], agent_poll_interval_ms: ['45000'] } },
    { tab: 'preferences', body: 'prefs-body', local: true, stored: { getting_started: 'onboarding' }, values: { language: ['sv', 'en'], date_style: ['iso', 'dmy'] } },
    { tab: 'backups', body: 'sys-body', values: { backup_dir: [srv.dir + '/elsewhere'], backup_frequency: ['weekly', 'daily'], backup_time: ['04:15'], backup_start: ['2026-12-28'], backup_keep: ['5'] } },
  ];
  const settings = [];
  for (const [i, g] of sheets.entries()) {
    const id = 'rts' + i; await company(id, 'Settings AB');
    const t = await session(browser, srv, id); all.push(t);
    if (g.tab === 'bookkeeping') await t.act('posting_rules.attr.save', { key: 'multi_currency', value: true });
    if (g.on) await t.act('posting_rules.attr.save', { key: g.on, value: true });
    settings.push({ ...g, s: t, name: `Settings → ${g.tab}${g.part || ''}`, url: `/settings?tab=${g.tab}`,
      rows: `SELECT key, value FROM settings WHERE company_id='${id}'` + companyCols.map((k) => ` UNION ALL SELECT 'company:${k}', ${k}::VARCHAR FROM v_companies_latest WHERE company_id='${id}'`).join('') });
  }

  // The smaller editors, each in a page of its own.
  const other = [
    ['Partner list: ~ (active/inactive)', async (p) => {
      const row = () => s.sql(at('partners', "name='Fullt AB'")).then((r) => r[0]);
      const before = await row();
      for (const want of [false, true]) {
        await p.go('/payables?tab=vendors'); await p.locator('.tab', { hasText: /Vendors|Partners/ }).first().click();
        await p.locator('#vendors-body tr[data-key]', { hasText: 'Fullt AB' }).locator('td[data-field="payment_terms_days"]').click();
        await p.keyboard.press('~'); await p.settled();
        const now = await row();
        ok(`Partner list: ~ marks it ${want ? 'active' : 'inactive'}`, now.is_active === want, now.is_active);
        const extra = changed(before, now).filter((k) => k !== 'is_active');
        ok('Partner list: ~ changes nothing else on the partner', !extra.length, Object.fromEntries(extra.map((k) => [k, { before: before[k], after: now[k] }])));
      }
    }],
    ['Period: checklist and tax facts', async (p) => {
      const row = () => s.sql(at('periods', "period_name='FYX'")).then((r) => r[0]);
      const before = await row();
      await p.go('/calendar'); await openListRow(p, 'periods-body', 'FYX', 'start_date');
      await setControl(p.locator('tr.row-editing .fb-e-locked'), true); await p.keyboard.press('Escape'); await p.keyboard.press('w'); await p.settled();
      const now = await row();
      ok('Period: locking it keeps its checklist and tax facts', now.locked === true && now.tax_attrs === before.tax_attrs, [before.tax_attrs, now.tax_attrs]);
    }],
    ['Reminder', async (p) => {
      await p.go('/calendar?tab=reminders'); await p.locator('.tab', { hasText: 'Reminders' }).click();
      await p.locator('#reminder-new-btn').click();
      await p.locator('#reminder-new-label').fill('Ring "Skatteverket" <b>'); await p.locator('#reminder-new-due').fill('2026-12-30');
      await p.locator('[data-act="reminder-add-save"]').click(); await p.settled();
      const mine = async () => (await s.sql(at('reminders', "source='custom' OR label LIKE 'Ring%'"))).find((x) => /^Ring/.test(x.label));
      let r = await mine();
      ok('Reminder: saved as entered', r && r.label === 'Ring "Skatteverket" <b>' && String(r.due_date).startsWith('2026-12-30'), r);
      await p.go('/calendar?tab=reminders'); await p.locator('.tab', { hasText: 'Reminders' }).click();
      const line = p.locator('#reminders-body tr', { hasText: 'Ring' });
      await line.first().waitFor();
      ok('Reminder: listed after loading again, as text', await line.count() === 1 && /Ring "Skatteverket" <b>/.test(await line.innerText()), await line.allInnerTexts());
      await line.locator('[data-act="reminder-done-toggle"]').click(); await p.settled(); r = await mine();
      ok('Reminder: ticking it is saved, the rest stays', r.done === true && String(r.due_date).startsWith('2026-12-30'), r);
    }],
    ['Access', async (p) => {
      const rows = () => s.sql(`SELECT email, role FROM user_permissions WHERE company_id='${CO}' ORDER BY email`);
      for (const [email, role] of [['owner@example.com', 'owner'], ['clerk@example.com', 'data_entry']]) {
        await p.go('/settings?tab=access'); await p.locator('h1').first().click(); await p.keyboard.press('n'); await p.locator('tr.row-editing').waitFor();
        await p.locator('tr.row-editing .fb-e-email').fill(email); await p.locator('tr.row-editing .fb-e-role').selectOption(role);
        await p.keyboard.press('Escape'); await p.keyboard.press('w'); await p.settled();
      }
      await openListRow(p, 'access-body', 'clerk@example.com', 'role', () => p.go('/settings?tab=access'));
      await p.locator('tr.row-editing .fb-e-role').selectOption('viewer'); await writeRow(p);
      const now = await rows();
      ok('Access: people and their roles are saved, and a change touches only that person', JSON.stringify(now) === JSON.stringify([{ email: 'clerk@example.com', role: 'viewer' }, { email: 'owner@example.com', role: 'owner' }]), now);
    }],
  ].map(([name, run]) => ({ name, run: async () => {
    const p = await s.open();
    try { await run(p); } catch (e) { ok(`${name}: ran to the end`, false, e.message.split('\n').slice(0, 3).join(' | ')); } finally { await p.context().close(); }
  } }));

  // Four at a time: they are independent of each other. Access last: with
  // people added, the company is no longer open to everyone on this computer.
  const only = process.env.ONLY;
  const jobs = [...lists.map((g) => [g.name, () => checkList(s, g)]), ...settings.map((g) => [g.name, () => checkSettings(g.s, g)]), ...other.map((g) => [g.name, g.run])]
    .filter(([name]) => !only || new RegExp(only).test(name)).map(([, run]) => run);
  const last = !only || /Access/.test(only) ? jobs.pop() : null;
  const worker = async () => { for (let j; (j = jobs.shift());) await j(); };
  await Promise.all([1, 2, 3, 4, 5].map(worker));
  if (last) await last();

  const errors = all.flatMap((x) => x.errors);
  ok('no page errors', !errors.length, errors);
}, { ownDir: true, env: { FREEBOOKS_BACKUPS: '' } });
