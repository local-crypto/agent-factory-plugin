'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSupervisor } = require('../lib/supervisor.cjs');
const base = 'a'.repeat(40), commit = 'b'.repeat(40);
const token = {project:'p', id:'task', worker:'worker', generation:1};
const request = {target:{project:'p'}, token, checkout:'/slot', context:{role:'builder', revision:base, taskId:'task'}};
function fixture({ badSlot = false, stale = false, stopped = true } = {}) {
  const events = [];
  const handle = {};
  const supervisor = createSupervisor({
    custody: {
      reserve: async () => ({id:'slot', revision:badSlot ? commit : base, checkout:'/slot'}),
      candidate: async () => commit,
      release: async () => events.push('release'),
    },
    runner: {
      start: async () => { events.push('start'); return handle; },
      observe: async h => { assert.equal(h, handle); return 'exited'; },
      stopAndConfirm: async h => { assert.equal(h, handle); return stopped; },
    },
    renew: async () => events.push('renew'),
    finish: async (_, r) => events.push(r.ok),
    verify: async (kind, binding) => ({...binding, kind, passed:true, commit:stale && kind === 'review' ? base : commit}),
  });
  return { supervisor, events };
}
test('only exact claim gets a finish receipt for the custody-derived commit', async () => {
  const { supervisor:s, events } = fixture();
  await s.dispatch(request);
  await assert.rejects(s.dispatch(request), /duplicate/);
  await assert.rejects(s.poll({...token, generation:2}), /unavailable/);
  const r = await s.poll(token);
  for (const kind of ['unit','runtime','review']) assert.deepEqual(r.evidence[kind], {commit, passed:true});
  assert.deepEqual(events.slice(-2), [true, 'release']);
});
test('custody mismatch does not start a worker', async () => {
  const { supervisor:s, events } = fixture({badSlot:true});
  await assert.rejects(s.dispatch(request), /custody mismatch/);
  assert.deepEqual(events, []);
});
test('stale review never finalizes or releases custody', async () => {
  const { supervisor:s, events } = fixture({stale:true});
  await s.dispatch(request);
  await assert.rejects(s.poll(token), /unverified review/);
  assert.ok(!events.includes(true) && !events.includes('release'));
});
test('cancel requires affirmative exact-handle termination before release', async () => {
  for (const stopped of [false,true]) {
    const { supervisor:s, events } = fixture({stopped});
    await s.dispatch(request);
    if (stopped) {
      await s.cancel(token);
      assert.deepEqual(events.slice(-2), [false,'release']);
    } else {
      await assert.rejects(s.cancel(token), /unconfirmed/);
      assert.deepEqual(events, ['renew','start']);
    }
  }
});
