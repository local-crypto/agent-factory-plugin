'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openQueue, inspectQueue } = require('../lib/queue.cjs');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-queue-'));
  const path = join(dir, 'queue.db');
  const handles = new Set();
  let now = 100;
  const open = () => {
    const q = openQueue(path, { clock: () => now, leaseMs: 10 });
    const close = q.close;
    q.close = () => { close(); handles.delete(q); };
    handles.add(q);
    return q;
  };
  t.after(() => {
    for (const q of handles) q.close();
    rmSync(dir, { recursive: true });
  });
  return { open, path, advance: n => { now += n; } };
}
const intake = (q, tasks, extra = {}) => q.intake({ eventId: 'e', project: 'p', work: 'w', intent: 'code', tasks, ...extra });
const spec = id => ({ id, kind: 'spec' });

test('intake rolls back a bad batch; dedup survives reopening', t => {
  const { open } = fixture(t);
  const q = open();
  assert.throws(() => intake(q, [spec('one'), { ...spec('two'), dependsOn: ['missing'] }]), /unknown dependency/);
  assert.equal(q.getTask('p', 'one'), null);
  assert.equal(q.getIntakeReceipt('e', 'p'), null);
  assert.deepEqual(intake(q, [spec('one')]), { duplicate: false, work: 'w', taskId: 'one' });
  q.close();
  const next = open();
  assert.deepEqual(next.getIntakeReceipt('e', 'p'), { duplicate: true, work: 'w', taskId: 'one' });
  assert.equal(next.getIntakeReceipt('e', 'other'), null);
  assert.deepEqual(intake(next, [spec('two')]), { duplicate: true, work: 'w', taskId: 'one' });
  assert.equal(next.getTask('p', 'two'), null);
  assert.throws(() => intake(next, [spec('two')], { eventId: 'q', intent: 'query' }), /not permitted/);
  assert.throws(() => intake(next, [{ id: 'impl', kind: 'implementation', revision: 'r' }], { eventId: 'r', intent: 'research' }), /not permitted/);
});

test('queue status inspection is read-only and bounds task details', t => {
  const { open, path } = fixture(t);
  const q = open();
  intake(q, [spec('one'), spec('two')]);
  const claim = q.claim('p', 'worker');
  q.checkpoint(claim, { nextAction: 'verify safely', completedSteps: ['step one'] });
  const status = inspectQueue(path, 'p');
  assert.equal(status.integrity, 'ok');
  assert.deepEqual(status.counts, { active: 1, pending: 1 });
  assert.equal(status.tasks[0].id, 'two');
  assert.equal(status.tasks[0].checkpoint.nextAction, 'verify safely');
  assert.throws(() => inspectQueue(path, 'p', 101), /invalid status limit/);
});

test('LIFO among eligible tasks and one claim per project across connections', t => {
  const { open } = fixture(t);
  const a = open(), b = open();
  intake(a, [spec('old'), spec('new'), { ...spec('blocked'), dependsOn: ['old'] }]);
  intake(a, [spec('other')], { eventId: 'other', project: 'other' });
  let claim = a.claim('p', 'a');
  assert.equal(claim.id, 'new');
  assert.equal(b.claim('p', 'b'), null);
  assert.equal(b.claim('other', 'b').id, 'other');
  a.finish(claim, { ok: true });
  claim = b.claim('p', 'b');
  assert.equal(claim.id, 'old');
  b.finish(claim, { ok: false, evidence: { reason: 'failed check' } });
  assert.equal(a.claim('p', 'a'), null);
  assert.equal(a.getTask('p', 'old').evidence.reason, 'failed check');
});

test('implementation needs exact durable approval and successful prerequisites', t => {
  const { open } = fixture(t);
  const a = open();
  intake(a, [spec('spec'), ...['r1', 'r2'].map(revision => ({ id: revision, kind: 'implementation', revision, dependsOn: ['spec'] }))]);
  const approval = { eventId: 'approval', project: 'p', work: 'w' };
  const s = a.claim('p', 'coord');
  a.finish(s, { ok: true });
  assert.equal(a.claim('p', 'coord'), null);
  assert.throws(() => a.approve({ ...approval, revision: 'unknown' }), /exact revision/);
  a.approve({ ...approval, revision: 'r1' });
  a.close();
  const b = open();
  assert.deepEqual(b.approve({ ...approval, revision: 'r1' }), { duplicate: true });
  assert.throws(() => b.approve({ ...approval, eventId: 'another', revision: 'r2' }), /already pinned/);
  const claim = b.claim('p', 'coord');
  assert.equal(claim.id, 'r1');
  b.finish(claim, { ok: true });
  assert.equal(b.claim('p', 'coord'), null);
});

test('restart resumes checkpoint after expiry; rotation fences without another attempt', t => {
  const { open, advance } = fixture(t);
  const a = open();
  intake(a, [spec('task')]);
  const first = a.claim('p', 'same');
  advance(5);
  a.checkpoint(first, { next: 'verify' });
  a.close();
  const b = open();
  intake(b, [spec('newer')], { eventId: 'new' });
  advance(5);
  assert.equal(b.claim('p', 'same'), null);
  advance(5);
  assert.throws(() => b.finish(first, { ok: true }), /stale claim/);
  const resumed = b.claim('p', 'same');
  assert.equal(resumed.id, 'task');
  assert.deepEqual(resumed.checkpoint, { next: 'verify' });
  assert.equal(resumed.attempts, 2);
  assert.throws(() => b.checkpoint(first, {}), /stale claim/);
  const rotated = b.rotate(resumed, 'replacement', { next: 'finish' });
  assert.equal(rotated.attempts, 2);
  assert.deepEqual(rotated.checkpoint, { next: 'finish' });
  assert.throws(() => b.finish(resumed, { ok: true }), /stale claim/);
  b.finish(rotated, { ok: true });
  assert.equal(b.claim('p', 'replacement').id, 'newer');
});

test('owner changes create a dependent fresh spec work item; workers can file bounded follow-ups', t => {
  const { open } = fixture(t);
  const q = open();
  intake(q, [{ id: 'impl', kind: 'implementation', revision: 'r1' }]);
  q.approve({ eventId: 'approval', project: 'p', work: 'w', revision: 'r1' });
  const active = q.claim('p', 'builder-1');
  assert.equal(active.id, 'impl');
  const change = q.requestChange({ eventId: 'change-event', project: 'p', work: 'w', prompt: 'Add a dark mode preference and acceptance tests.' });
  assert.equal(change.parentWork, 'w');
  assert.equal(q.getTask('p', change.taskId).kind, 'spec');
  assert.equal(q.getTask('p', change.taskId).payload.useLatestMain, true);
  assert.equal(q.claim('p', 'builder-2'), null);
  assert.throws(() => q.requestChange({ eventId: 'bad', project: 'p', work: 'missing', prompt: 'change' }), /approved implementation/);
  assert.throws(() => q.finish(active, { ok: true, followups: Array(6).fill('too many') }), /at most five/);
  q.finish(active, { ok: true, followups: ['Fix the uncovered keyboard focus regression.'] });
  const followup = q.claim('p', 'fresh-worker-1');
  assert.match(followup.id, /^w-follow-/);
  assert.equal(followup.payload.parentTaskId, 'impl');
  q.finish(followup, { ok: true });
  const nextChange = q.claim('p', 'fresh-worker-2');
  assert.equal(nextChange.id, change.taskId);
  assert.equal(nextChange.kind, 'spec');
  assert.equal(nextChange.payload.parentWork, 'w');
});
