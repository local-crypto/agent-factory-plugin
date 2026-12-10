'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openQueue } = require('../lib/queue.cjs');
const { createCoordinator } = require('../lib/coordinator.cjs');
const base = 'a'.repeat(40), spec = 'b'.repeat(40);
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'factory-coordinator-'));
  const db = join(dir, 'queue.sqlite');
  const route = { account: 'pilot', group: '-123', topic: '27', project: 'pilot', repository: 'org/repo', branch: 'main', approvers: ['owner'] };
  const verified = new WeakMap(), dispatched = [];
  let now = 100, serial = 0, preparations = 0;
  const requestedRevisions = [];
  let queue, c;
  function restart() {
    queue?.close();
    queue = openQueue(db, { clock: () => now, leaseMs: 10 });
    c = createCoordinator({ queue, routes: [route],
      authenticate: envelope => verified.get(envelope), prepare: (target, revision) => {
        assert.equal(target.repository, 'org/repo'); preparations++; requestedRevisions.push(revision);
        return { checkout: dir, revision: revision || base };
      }, query: () => 'answer', resolveSpec: (_target, _work, revision) => revision === spec ? spec : null,
      dispatch: packet => dispatched.push(packet), allocateWorker: () => String(++serial), packet: (_checkout, args) => args });
  }
  restart();
  t.after(() => { queue.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  function envelope(event, fields) {
    const e = {};
    verified.set(e, { provider: 'telegram', ...route, actor: 'owner', event, ...fields });
    return e;
  }
  return { get c() { return c; }, envelope, restart, expire: () => { now += 11; }, dispatched,
    get preparations() { return preparations; }, requestedRevisions, dir };
}
test('exact trusted Telegram tuple; read-only query after bootstrap and durable deduplication', async t => {
  const f = fixture(t), query = { kind: 'query', prompt: 'Read the docs' };
  for (const fields of [{ account: 'other' }, { group: '-321' }, { topic: '28' }, { topic: 27 }, { provider: 'webchat' }]) {
    assert.deepEqual(await f.c.receive(f.envelope('q', fields), query), { rejected: 'untrusted route' });
  }
  assert.deepEqual(await f.c.receive({ account: 'pilot', group: '-123', topic: '27' }, query), { rejected: 'untrusted route' });
  assert.equal(f.preparations, 0);
  const event = f.envelope('q');
  assert.equal((await f.c.receive(event, query)).answer, 'answer');
  assert.ok(fs.existsSync(join(f.dir, 'agents/AGENTS.md')));
  f.restart();
  assert.equal((await f.c.receive(event, query)).duplicate, true);
  assert.equal(await f.c.start('pilot'), null);
});
test('research cannot release code; code requires exact authenticated approval', async t => {
  const f = fixture(t);
  const finish = token => f.c.workerReceipt(token, { kind: 'finish', ok: true });
  const r = await f.c.receive(f.envelope('r'), { kind: 'research', prompt: 'Compare parsers' });
  await finish(await f.c.start('pilot'));
  assert.equal(await f.c.start('pilot'), null);
  await assert.rejects(f.c.receive(f.envelope('ar'), { kind: 'approve', work: r.work, revision: spec }), /completed spec/);
  const code = f.envelope('c');
  const req = { kind: 'code', prompt: 'Add CSV support' };
  const { work } = await f.c.receive(code, req);
  assert.equal((await f.c.receive(code, req)).duplicate, true);
  await finish(await f.c.start('pilot'));
  const author = await f.c.start('pilot');
  assert.equal(f.dispatched.at(-1).context.role, 'spec-author');
  assert.equal(f.requestedRevisions.at(-1), undefined, 'dependent spec worker should prepare latest main to include research and shared memory');
  await assert.rejects(f.c.workerReceipt(author, { kind: 'finish', ok: true, specRevision: base }), /unverified/);
  await f.c.workerReceipt(author, { kind: 'finish', ok: true, specRevision: spec });
  assert.equal(await f.c.start('pilot'), null);
  const approval = { kind: 'approve', work, revision: spec };
  assert.deepEqual(await f.c.receive(f.envelope('a', { actor: 'someone', approvers: ['someone'] }), approval), { rejected: 'untrusted approver' });
  await assert.rejects(f.c.receive(f.envelope('a'), { ...approval, revision: base }), /completed spec/);
  assert.equal((await f.c.receive(f.envelope('a'), approval)).duplicate, false);
  assert.equal((await f.c.receive(f.envelope('a'), approval)).duplicate, true);
  await finish(await f.c.start('pilot'));
  assert.equal(f.dispatched.at(-1).context.revision, spec);
  assert.equal(f.dispatched.at(-1).context.role, 'builder');
});
test('rotation preserves checkpoint and attempts; restart recovers expired claim and fences stale receipts', async t => {
  const f = fixture(t);
  for (const event of ['old', 'new']) await f.c.receive(f.envelope(event), { kind: 'research', prompt: event });
  const first = await f.c.start('pilot');
  assert.equal(f.dispatched.at(-1).prompt, 'new');
  assert.equal(await f.c.start('pilot'), null);
  const checkpoint = { nextAction: 'Compare options', files: ['notes.md'] };
  const rotated = await f.c.workerReceipt(first, { kind: 'rotate', checkpoint });
  assert.equal(rotated.id, first.id);
  assert.equal(f.dispatched.at(-1).attempts, 1);
  await assert.rejects(f.c.workerReceipt(first, { kind: 'finish', ok: true }), /stale/);
  f.restart();
  assert.equal(await f.c.start('pilot'), null);
  f.expire();
  const resumed = await f.c.start('pilot');
  assert.equal(resumed.id, first.id);
  assert.deepEqual(f.dispatched.at(-1).checkpoint, checkpoint);
  assert.equal(f.dispatched.at(-1).attempts, 2);
  await assert.rejects(f.c.workerReceipt(rotated, { kind: 'finish', ok: true }), /stale/);
  assert.equal((await f.c.workerReceipt(resumed, { kind: 'finish', ok: false })).status, 'failed');
  await f.c.start('pilot');
  assert.equal(f.dispatched.at(-1).prompt, 'old');
});
