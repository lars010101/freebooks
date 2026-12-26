'use strict';
/**
 * freeBooks — guards against other websites (2026-12-11).
 *
 *   - another host name (DNS rebinding) is refused; localhost/127.0.0.1 work;
 *   - a request from another website (Origin) is refused, same-origin and
 *     Origin-less (agents, curl) requests work; no CORS headers are sent;
 *   - settings.get masks API keys and tokens.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startTestServer, api, testDates } = require('../test-utils/helpers');
const { hostOnly, maskSecrets } = require('../src/security');
const TD = testDates();

let srv;
let baseUrl;
let port;
const CO = 'SEC';

before(async () => {
  srv = await startTestServer({ withAdminToken: true });
  baseUrl = srv.baseUrl;
  port = new URL(baseUrl).port;
  const c = await api(baseUrl, 'setup.add_company', {
    company: { company_id: CO, company_name: 'Sec AB', jurisdiction: 'SE', currency: 'SEK', fy_start: TD.fyStart, fy_end: TD.fyEnd },
  });
  assert.equal(c.status, 200, JSON.stringify(c.body));
});
after(async () => { await srv.cleanup(); });

// fetch() won't let us set Host/Origin freely; use http.request.
function raw(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const action = (headers) => raw('POST', '/api/action', { 'Content-Type': 'application/json', ...headers },
  JSON.stringify({ action: 'settings.get', companyId: CO }));

test('another host name is refused (DNS rebinding)', async () => {
  assert.equal((await raw('GET', '/health', { Host: 'attacker.example' })).status, 421);
  assert.equal((await raw('GET', '/health', { Host: `localhost:${port}` })).status, 200);
  assert.equal((await raw('GET', '/health', { Host: `127.0.0.1:${port}` })).status, 200);
});

test('requests from other websites are refused; same-origin and agents work', async () => {
  assert.equal((await action({ Host: `localhost:${port}`, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await action({ Host: `localhost:${port}`, Origin: 'null' })).status, 403);
  assert.equal((await action({ Host: `localhost:${port}`, Origin: `http://localhost:${port}` })).status, 200);
  assert.equal((await action({ Host: `localhost:${port}` })).status, 200, 'no Origin: agent / curl');
  const pre = await raw('OPTIONS', '/api/action', { Host: `localhost:${port}`, Origin: 'https://evil.example',
    'Access-Control-Request-Method': 'POST' });
  assert.equal(pre.headers['access-control-allow-origin'], undefined, 'no CORS');
});

test('settings.get masks API keys', async () => {
  await api(baseUrl, 'ai.attr.save', { companyId: CO, key: 'llm_api_key', value: 'sk-or-v1-secretsecret1234' });
  const s = (await api(baseUrl, 'settings.get', { companyId: CO })).body.data;
  assert.equal(s.llm_api_key, '••••1234');
  assert.doesNotMatch(JSON.stringify(s), /secretsecret/);
});

test('helpers', () => {
  assert.equal(hostOnly('LocalHost:3000'), 'localhost');
  assert.equal(hostOnly('[::1]:3000'), '::1');
  assert.equal(hostOnly('::1'), '::1');
  assert.deepEqual(maskSecrets({ llm_api_key: 'abcdefgh', bot_token: 'xyz9', vat_frequency: 'annual', empty_api_key: '' }),
    { llm_api_key: '••••efgh', bot_token: '••••xyz9', vat_frequency: 'annual', empty_api_key: '' });
});
