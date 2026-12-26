'use strict';
/**
 * freeBooks — bank statements from PDFs and pictures (#322) and the vision
 * model for pictures (#321), 2026-12-08.
 *
 *   - the reader's checks: lines must add up to the printed balances; a
 *     statement in another currency, a line without a date or amount is
 *     refused; zero lines are dropped; no balances → flagged;
 *   - file kinds: CSV parsed, PDF/JPEG/PNG read by AI, anything else refused;
 *   - a picture goes to the vision endpoint/model/key when set (#321);
 *   - the lines go through bank.match against the account chosen at upload;
 *   - attachment.upload stores the statement account and refuses a bad one.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, sql, testDates } = require('../test-utils/helpers');
const TD = testDates();
const loop = require('../src/agent-loop');

test('the reader checks the model output', () => {
  const ctx = { currency: 'SEK', account: { account_code: '1630', account_name: 'Skattekonto' } };
  const v = (p) => loop._validateStatement(p, ctx);
  const ok = v({ currency: 'SEK', opening_balance: 1000, closing_balance: 700, lines: [
    { date: '2026-11-12', amount: -500, description: 'Debiterad preliminärskatt' },
    { date: '2026-11-20', amount: 200, description: 'Inbetalning' },
    { date: '2026-11-30', amount: 0, description: 'zero' },
  ] });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.lines.length, 2, 'zero line dropped');
  assert.deepEqual(ok.flags, []);

  const off = v({ opening_balance: 1000, closing_balance: 800, lines: [{ date: '2026-11-12', amount: -500, description: 'x' }] });
  assert.equal(off.ok, false);
  assert.equal(off.reason, 'balances_mismatch');
  assert.match(off.detail, /add up to -500\.00/);

  assert.equal(v({ currency: 'EUR', lines: [{ date: '2026-11-12', amount: 5, description: 'x' }] }).reason, 'foreign_currency_statement');
  const und = v({ opening_balance: 0, closing_balance: 8, lines: [{ date: '2026-11-12', amount: 3, description: 'a' }, { date: '12/11/2026', amount: 5, description: 'b' }] });
  assert.equal(und.ok, true, 'a line without a valid date no longer sinks the statement');
  assert.equal(und.data.lines.length, 1);
  assert.equal(und.data.undated.length, 1, 'it is set aside');
  assert.equal(und.data.undated[0].amount, 5);
  assert.ok(und.flags.includes('undated_lines'));
  assert.equal(v({ opening_balance: 0, closing_balance: 3, lines: [{ date: '2026-11-12', amount: 3, description: 'a' }, { date: null, amount: 5, description: 'b' }] }).reason,
    'balances_mismatch', 'its amount still counts in the balance check');
  assert.equal(v({ lines: [{ date: '2026-11-12', amount: 'abc', description: 'x' }] }).ok, false, 'amount must be a number');
  const nob = v({ lines: [{ date: '2026-11-12', amount: 5, description: '' }] });
  assert.equal(nob.ok, true);
  assert.deepEqual(nob.flags, ['no_balance_check']);
  assert.equal(nob.data.lines[0].description, '(no text)');
});

test('file kinds', () => {
  assert.equal(loop.statementKind({ contentType: 'text/csv', filename: 'a.csv' }), 'csv');
  assert.equal(loop.statementKind({ text: 'x' }), 'csv', 'no type: as before, CSV');
  assert.equal(loop.statementKind({ contentType: 'application/pdf', filename: 'a.pdf' }), 'document');
  assert.equal(loop.statementKind({ contentType: 'image/jpeg', filename: 'skattekonto.jpg' }), 'document');
  assert.equal(loop.statementKind({ contentType: '', filename: 'scan.PNG' }), 'document');
  assert.equal(loop.statementKind({ contentType: 'application/zip', filename: 'a.zip' }), 'other');
});

let srv;
let baseUrl;
const CO = 'STR';
const OWNER = 'owner@str';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'STR Test AB', jurisdiction: 'SE', currency: 'SEK',
      fy_start: TD.fyStart, fy_end: TD.fyEnd, vat_registered: false },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await sql(baseUrl, srv.adminToken,
    `INSERT INTO user_permissions (email, company_id, role, granted_at, granted_by) VALUES ('${OWNER}', '${CO}', 'owner', now(), 'test')`);
});

after(async () => { await srv.cleanup(); });

test('attachment.upload keeps the statement account; a bad one is refused', async () => {
  const png = Buffer.from('fake image').toString('base64');
  const bad = await api(baseUrl, 'attachment.upload', { companyId: CO, userEmail: OWNER, entityType: 'bank_statement', entityId: 'str-1',
    filename: 'skattekonto.png', contentBase64: png, contentType: 'image/png', statementAccount: '3040' });
  assert.equal(bad.status, 400, 'a revenue account is not a statement account: ' + JSON.stringify(bad.body));
  const ok = await api(baseUrl, 'attachment.upload', { companyId: CO, userEmail: OWNER, entityType: 'bank_statement', entityId: 'str-2',
    filename: 'skattekonto.png', contentBase64: png, contentType: 'image/png', statementAccount: '1630' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const row = await sql(baseUrl, srv.adminToken, `SELECT statement_account FROM attachments WHERE company_id = '${CO}' AND entity_id = 'str-2'`);
  assert.equal(row[0].statement_account, '1630');
  const ev = await sql(baseUrl, srv.adminToken, `SELECT payload FROM events WHERE company_id = '${CO}' AND event_type = 'attachment.uploaded' ORDER BY event_seq DESC LIMIT 1`);
  assert.equal(JSON.parse(ev[0].payload).statementAccount, '1630', 'carried in the event for the agent');
});

test('a picture is read by the vision model and its lines matched against the chosen account', async () => {
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization });
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({
      currency: 'SEK', opening_balance: 2000, closing_balance: 1500, lines: [
        { date: TD.day20, amount: -1000, description: 'Debiterad preliminärskatt' },
        { date: TD.day21, amount: 500, description: 'Inbetalning bokförd' },
      ] }) } }] }) };
  };
  const matched = [];
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ contentType: 'image/jpeg', filename: 'skattekonto.jpg', buffer: Buffer.from('jpeg bytes') }),
    dispatchAction: async (action, params) => {
      if (action === 'bank.match') { matched.push(params); return { matched: false, reason: 'duplicate', existing_proposal_id: 'x' }; }
      if (action === 'input_rejection.create') throw new Error('unexpected rejection: ' + JSON.stringify(params));
      return {};
    },
  });
  try {
    await loop.processBankStatement({ entity_id: 'att-skv', payload: JSON.stringify({ entityType: 'bank_statement', statementAccount: '1630' }) },
      CO, 'agent@str', {
        default_bank_account: '1930',
        llm_endpoint_url: 'https://main.example/v1', llm_model: 'text-model', llm_api_key: 'main-key',
        llm_vision_endpoint_url: 'https://vision.example/v1', llm_vision_model: 'vision-model', llm_vision_api_key: 'vision-key',
      });
  } finally {
    global.fetch = realFetch;
    loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null });
  }
  const ai = calls.find((c) => /chat\/completions/.test(c.url));
  assert.ok(ai, 'the model was called');
  assert.match(ai.url, /^https:\/\/vision\.example\//, 'vision endpoint (#321)');
  assert.equal(ai.body.model, 'vision-model');
  assert.equal(ai.auth, 'Bearer vision-key');
  assert.ok(ai.body.messages[1].content.some((b) => b.type === 'image_url'), 'sent as an image');
  assert.equal(matched.length, 2, 'two lines matched');
  assert.ok(matched.every((m) => m.bankAccount === '1630'), 'against the chosen account, not the default bank');
  assert.equal(matched[0].line.amount, -1000);
  assert.equal(matched[1].line.description, 'Inbetalning bokförd');
});

test('the main key never goes to a different vision endpoint', async () => {
  const realFetch = global.fetch;
  let auth = 'unset';
  global.fetch = async (url, opts) => { auth = opts.headers.Authorization; return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ lines: [] }) } }] }) }; };
  loop._setLoopDeps({ fetchAttachmentFn: async () => ({ contentType: 'image/png', filename: 'a.png', buffer: Buffer.from('x') }), dispatchAction: async () => ({}) });
  try {
    await loop.processBankStatement({ entity_id: 'att-2', payload: JSON.stringify({ statementAccount: '1630' }) }, CO, 'agent@str',
      { llm_endpoint_url: 'https://main.example/v1', llm_api_key: 'main-key', llm_vision_endpoint_url: 'https://other.example/v1', llm_vision_model: 'v' });
  } finally {
    global.fetch = realFetch;
    loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null });
  }
  assert.equal(auth, undefined, 'no Authorization header sent to the other provider');
});

// ── 2026-12-08: a statement never vanishes silently ─────────────────────────

async function runStatement({ aiLines, tier4Status, settings }) {
  const realFetch = global.fetch;
  let call = 0;
  global.fetch = async (url, opts) => {
    call++;
    const body = JSON.parse(opts.body);
    const isTier4 = !body.messages[1] || typeof body.messages[1].content === 'string' && call > 1;
    if (call > 1 && tier4Status) return { ok: false, status: tier4Status, text: async () => 'boom', json: async () => ({}) };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(isTier4 && call > 1 ? { proposals: [] } : { lines: aiLines }) } }] }) };
  };
  const rejections = [];
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ contentType: 'image/jpeg', filename: 'blurry.jpg', buffer: Buffer.from('jpeg') }),
    dispatchAction: async (action, params) => {
      if (action === 'input_rejection.create') { rejections.push(params); return {}; }
      if (action === 'bank.match') return { matched: false };
      if (['coa.list', 'vat.codes.list', 'matching.history', 'mapping.list'].includes(action)) return [];
      return [];
    },
  });
  try {
    await loop.processBankStatement({ entity_id: 'att-silent', payload: JSON.stringify({ statementAccount: '1630' }) }, CO, 'agent@str',
      { llm_endpoint_url: 'https://main.example/v1', llm_model: 'text-model', ...(settings || {}) });
  } finally {
    global.fetch = realFetch;
    loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null });
  }
  return rejections;
}

test('an empty reading goes to Failed Input, saying when no vision model is set', async () => {
  const r = await runStatement({ aiLines: [] });
  assert.equal(r.length, 1, JSON.stringify(r));
  assert.match(r[0].rejected_lines[0].reason, /^no_lines_found: No transactions found on the statement/);
  assert.match(r[0].rejected_lines[0].reason, /No vision model is set/);
  const r2 = await runStatement({ aiLines: [], settings: { llm_vision_model: 'vision-model' } });
  assert.doesNotMatch(r2[0].rejected_lines[0].reason, /No vision model is set/);
});

test('lines the AI suggestion step can\'t handle go to Failed Input, not lost', async () => {
  const r = await runStatement({ tier4Status: 500, aiLines: [
    { date: TD.day20, amount: -1000, description: 'Debiterad preliminärskatt' },
    { date: TD.day21, amount: 12, description: 'Intäktsränta' },
  ] });
  assert.equal(r.length, 1, JSON.stringify(r));
  const reasons = r[0].rejected_lines.map((l) => l.reason);
  assert.equal(reasons.length, 2, JSON.stringify(reasons));
  assert.ok(reasons.every((x) => /^ai_suggestion_(failed|missing)/.test(x)), JSON.stringify(reasons));
  assert.match(r[0].rejected_lines[0].raw, /Debiterad preliminärskatt/);
});

test('a refused statement keeps everything the AI read, for Failed Input', async () => {
  const lines = Array.from({ length: 11 }, (_, i) => ({ date: `2026-${String(i + 1).padStart(2, '0')}-04`, amount: i % 3 === 1 ? 4 : 3, description: `Intäktsränta 26${String(i + 1).padStart(2, '0')}04` }));
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ currency: 'SEK', opening_balance: 3533, closing_balance: 3573, lines }) } }] }) });
  const rejections = [];
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ contentType: 'image/jpeg', filename: 'skattekonto.jpg', buffer: Buffer.from('jpeg') }),
    dispatchAction: async (action, params) => { if (action === 'input_rejection.create') rejections.push(params); return {}; },
  });
  try {
    await loop.processBankStatement({ entity_id: 'att-mis', payload: JSON.stringify({ statementAccount: '1630' }) }, CO, 'agent@str',
      { llm_endpoint_url: 'https://main.example/v1', llm_model: 'm' });
  } finally {
    global.fetch = realFetch;
    loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null });
  }
  assert.equal(rejections.length, 1);
  const l = rejections[0].rejected_lines[0];
  assert.match(l.reason, /^balances_mismatch/);
  assert.equal(l.read.lines.length, 11, 'every line kept');
  assert.equal(l.read.opening_balance, 3533);
  assert.equal(l.read.closing_balance, 3573);
  assert.equal(l.read.lines[10].description, 'Intäktsränta 261104');
});

test('a balanced statement with an undated last row: eleven lines matched, the twelfth to Failed Input', async () => {
  const months = [3, 4, 3, 3, 3, 4, 3, 3, 4, 3, 4, 3];
  const lines = months.map((a, i) => ({ date: i < 11 ? `2026-${String(i + 1).padStart(2, '0')}-04` : null, amount: a, description: 'Intäktsränta' }));
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ currency: null, opening_balance: 3533, closing_balance: 3573, lines }) } }] }) });
  const rejections = [];
  const matched = [];
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ contentType: 'image/jpeg', filename: 'skattekonto.jpg', buffer: Buffer.from('jpeg') }),
    dispatchAction: async (action, params) => {
      if (action === 'input_rejection.create') { rejections.push(params); return {}; }
      if (action === 'bank.match') { matched.push(params.line); return { matched: false, reason: 'duplicate', existing_proposal_id: 'x' }; }
      return {};
    },
  });
  try {
    await loop.processBankStatement({ entity_id: 'att-undated', payload: JSON.stringify({ statementAccount: '1630' }) }, CO, 'agent@str',
      { llm_endpoint_url: 'https://main.example/v1', llm_model: 'm' });
  } finally {
    global.fetch = realFetch;
    loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null });
  }
  assert.equal(matched.length, 11, 'the dated lines are matched');
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0].rejected_lines.length, 1);
  assert.match(rejections[0].rejected_lines[0].reason, /^no_date: No date on the statement line \(3\.00, Intäktsränta\)/);
});

test('a row printed without a date stays undated even when the model fills one in; interest dates are noted', async () => {
  const ctx = { currency: 'SEK' };
  const r = loop._validateStatement({ opening_balance: 3533, closing_balance: 3540, lines: [
    { date_printed: '2026-11-02', date: '2026-11-02', date_kind: 'interest', amount: 4, description: 'Intäktsränta' },
    { date_printed: null, date: '2026-12-05', date_kind: 'interest', amount: 3, description: 'Intäktsränta' },
  ] }, ctx);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.lines.length, 1);
  assert.equal(r.data.undated.length, 1, 'the invented date is not used');
  assert.equal(r.data.lines[0].date_basis, 'interest');
  assert.ok(r.flags.includes('not_posting_dates'));

  // In the flow: the suggestion's summary carries the note.
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ lines: [
    { date_printed: '2026-11-02', date: '2026-11-02', date_kind: 'interest', amount: 4, description: 'Intäktsränta' },
  ] }) } }] }) });
  const proposed = [];
  loop._setLoopDeps({
    fetchAttachmentFn: async () => ({ contentType: 'image/jpeg', filename: 'skattekonto.jpg', buffer: Buffer.from('jpeg') }),
    dispatchAction: async (action, params) => {
      if (action === 'bank.match') return { matched: true, tier: 1, lines: [], confidence: 1 };
      if (action === 'journal.propose') { proposed.push(params); return { proposal_id: 'p1' }; }
      return {};
    },
  });
  try {
    await loop.processBankStatement({ entity_id: 'att-note', payload: JSON.stringify({ statementAccount: '1630' }) }, CO, 'agent@str',
      { llm_endpoint_url: 'https://main.example/v1', llm_model: 'm' });
  } finally {
    global.fetch = realFetch;
    loop._setLoopDeps({ dispatchAction: null, fetchAttachmentFn: null });
  }
  assert.equal(proposed.length, 1);
  assert.equal(proposed[0].description, 'Intäktsränta (date: interest date on the statement, not a posting date)');
});
