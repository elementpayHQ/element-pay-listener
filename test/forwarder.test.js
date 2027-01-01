const test = require('node:test');
const assert = require('node:assert/strict');
const EventForwarder = require('../eventForwarder');
const BackfillManager = require('../backfillManager');

const quiet = { error() {} };
const make = (post, extra = {}) => new EventForwarder({ post, sleep: async () => {}, log: quiet, ...extra });
const httpError = (status) => Object.assign(new Error(`http ${status}`), { response: { status } });

test('retries after a failed POST and then delivers', async () => {
  let calls = 0;
  const f = make(async () => { if (++calls < 3) throw httpError(503); });
  assert.equal(await f.forward('created', '1', '/p', { transactionHash: '0xa' }), true);
  assert.equal(calls, 3);
});

test('an event that failed every attempt can be sent again later', async () => {
  let up = false;
  const f = make(async () => { if (!up) throw httpError(502); });
  assert.equal(await f.forward('created', '1', '/p', {}), false);
  up = true;
  assert.equal(await f.forward('created', '1', '/p', {}), true);
});

test('a delivered event is not sent twice, including while in flight', async () => {
  let calls = 0;
  const f = make(async () => { calls++; });
  await Promise.all([f.forward('created', '1', '/p', {}), f.forward('created', '1', '/p', {})]);
  await f.forward('created', '1', '/p', {});
  assert.equal(calls, 1);
});

test('a 400 is not retried and does not hold the cursor', async () => {
  let calls = 0;
  const f = make(async () => { calls++; throw httpError(400); });
  assert.equal(await f.forward('created', '1', '/p', {}), 'rejected');
  assert.equal(calls, 1);
});

test('the block cursor only moves when the whole range was delivered', async () => {
  const contract = { queryFilter: async (n) => (n === 'OrderCreated' ? [{ args: {} }] : []) };
  const m = new BackfillManager(contract, 'test');
  m.blockStorage = { isValidBlockRange: () => true, saveLastSeenBlock() {} };
  m.lastSeenBlock = 10;
  let ok = false;
  const handlers = { handleOrderCreated: async () => ok, handleOrderSettled: async () => true, handleOrderRefunded: async () => true };
  await m.handleNewBlock(15, handlers);
  assert.equal(m.lastSeenBlock, 10);
  ok = true;
  await m.handleNewBlock(16, handlers);
  assert.equal(m.lastSeenBlock, 16);
});
