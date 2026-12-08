'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openQueue } = require('../lib/queue.cjs');
const { createTelegramPilot } = require('../lib/telegram-pilot.cjs');

const group = '-1000000000000', revision = 'a'.repeat(40), project = 'pilot';
function fixture(t, wake, { body = '/factory research ordinary docs' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-pilot-'));
  const path = join(dir, 'queue.sqlite');
  let queue = openQueue(path);
  const dispatcherQueue = openQueue(path);
  t.after(() => { dispatcherQueue.close(); queue.close(); rmSync(dir, { recursive: true, force: true }); });
  const route = { account: 'test', group, topic: '27', project, repository: 'example/pilot', branch: 'main', approvers: ['42'] };
  let hook;
  function register(prepare) {
    createTelegramPilot({ route, queue, prepare, bootstrap() {},
      query: () => 'not advertised', resolveSpec: () => revision, wake: id => wake(id, dispatcherQueue),
    }).register({ on(name, fn) { assert.equal(name, 'inbound_claim'); hook = fn; } });
  }
  register(() => ({ checkout: dir, revision }));
  const context = { channelId: 'telegram', accountId: 'test', conversationId: group, parentConversationId: group, senderId: '42', messageId: '11' };
  const event = { ...context, body, channel: 'telegram', isGroup: true, threadId: 27, commandAuthorized: true };
  return {
    get queue() { return queue; },
    restart(prepare) {
      queue.close();
      queue = openQueue(path);
      register(prepare);
    },
    send: (patch = {}, facts = {}) => hook({ ...event, ...patch }, { ...context, ...facts }),
  };
}

test('new delivery commits before the independent dispatcher is notified, duplicate does not notify', async t => {
  let wakes = 0;
  const { send } = fixture(t, (id, db) => {
    wakes++;
    assert.equal(id, project);
    const claim = db.claim(id, 'test-dispatcher');
    assert.equal(claim?.kind, 'research');
    assert.equal(claim.payload.sourceRevision, revision);
    return true;
  });
  assert.match((await send()).reply.text, /dispatcher notified .*not confirmed/);
  assert.match((await send()).reply.text, /already recorded/);
  assert.equal(wakes, 1);
});

test('unauthorized/mismatched delivery, approval and query cannot notify', async t => {
  const { send, queue } = fixture(t, () => assert.fail('must not notify'));
  for (const patch of [{ commandAuthorized: false }, { threadId: 28 }, { body: '/factory approve w1 ' + revision }]) {
    assert.match((await send(patch)).reply.text, /refused|could not confirm/);
  }
  assert.match((await send({ body: '/factory query documentation' })).reply.text, /^Factory request recorded\.$/);
  assert.equal(queue.claim(project, 'test-dispatcher'), null);
});

test('uncertain wake leaves durable intake without replaying the notification', async t => {
  let wakes = 0;
  const { send, queue } = fixture(t, () => { wakes++; throw Error('private detail'); });
  assert.match((await send()).reply.text, /recorded; dispatcher notification unconfirmed/);
  assert.match((await send()).reply.text, /already recorded/);
  assert.equal(wakes, 1);
  assert.equal(queue.claim(project, 'test-dispatcher')?.kind, 'research');
});

test('requirement acknowledges a committed task ID and replays it after the ingress restarts', async t => {
  let wakes = 0;
  let task;
  const pilot = fixture(t, (id, db) => {
    wakes++;
    task = db.claim(id, 'test-dispatcher');
    return true;
  }, { body: '/factory code Add an accessible settings page' });
  const original = await pilot.send();
  assert.ok(task, 'dispatcher can see the committed task from a second connection');
  assert.ok(original.reply.text.includes(task.id), 'acknowledgement names a persisted task');
  assert.equal(task.payload.prompt, 'Add an accessible settings page');
  pilot.restart(() => assert.fail('replay must not prepare the project again'));
  assert.deepEqual(pilot.queue.getTask(project, task.id), task);
  const duplicate = await pilot.send();
  assert.match(duplicate.reply.text, /already recorded/);
  assert.ok(duplicate.reply.text.includes(task.id), 'duplicate names the original task');
  assert.equal(wakes, 1);
});
