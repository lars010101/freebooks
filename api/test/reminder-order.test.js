'use strict';
/**
 * freeBooks — order of Calendar → Reminders: not done first by due date (none
 * last), then the done ones, latest first.   Run: npm test  (in api/)
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, api, seedCompany } = require('../test-utils/helpers');

let srv;
const CO = 'REMORD';
const call = async (action, body) => {
  const r = await api(srv.baseUrl, action, { companyId: CO, ...body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
};
before(async () => { srv = await startTestServer({ withAdminToken: true }); await seedCompany(srv.baseUrl, CO, { jurisdiction: 'SE', currency: 'SEK' }); });
after(async () => { await srv.cleanup(); });

test('not done by due date, then done with the latest first', async () => {
  for (const [label, dueDate, done] of [['late', '2025-09-01'], ['old done', '2023-05-01', true], ['overdue', '2024-01-10'], ['new done', '2025-02-01', true], ['same day B', '2025-03-01'], ['same day A', '2025-03-01']]) {
    const { reminder_id: reminderId } = await call('reminder.create', { label, dueDate });
    if (done) await call('reminder.set_done', { reminderId, done: true });
  }
  const order = async () => (await call('reminder.list', {})).reminders.filter((r) => r.source === 'user').map((r) => r.label);
  assert.deepEqual(await order(), ['overdue', 'same day A', 'same day B', 'late', 'new done', 'old done']);
  // Marking one done moves it below; taking it back returns it to its place.
  const { reminder_id: id } = (await call('reminder.list', {})).reminders.find((r) => r.label === 'overdue');
  await call('reminder.set_done', { reminderId: id, done: true });
  assert.deepEqual(await order(), ['same day A', 'same day B', 'late', 'new done', 'overdue', 'old done']);
  await call('reminder.set_done', { reminderId: id, done: false });
  assert.equal((await order())[0], 'overdue');
});
