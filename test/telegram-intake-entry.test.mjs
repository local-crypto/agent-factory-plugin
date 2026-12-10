import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../telegram-intake.mjs';
import queueLib from '../lib/queue.cjs';

const group = '-1005996733711';
const project = 'test';
const branch = 'main';
function register(queuePath) {
  const handlers = {};
  plugin.register({ registrationMode: 'full', pluginConfig: { account: 'default', bindingSenderId: '17', project, queuePath },
    registerCommand(command) { handlers.command = command; }, on(name, hook) { assert.equal(name, 'inbound_claim'); handlers.hook = hook; } });
  return handlers;
}

test('intake commits pending work and returns the same ID after reopening', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-intake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.sqlite');
  const { hook } = register(path);
  const context = { channelId: 'telegram', accountId: 'default', parentConversationId: group,
    conversationId: group + ':topic:31', senderId: '17', messageId: '123' };
  const event = { ...context, channel: 'telegram', isGroup: true, commandAuthorized: true, threadId: 31, content: '/factory code smoke test', body: 'Telegram group ingress (decorated)' };
  assert.equal((await hook({ ...event, commandAuthorized: false }, context)).reply.text, 'Factory request refused.');
  assert.equal((await hook({ ...event, threadId: 28 }, context)).reply.text, 'Factory request refused.');
  const receipt = await hook(event, context);
  const task = /Task ID: (w[0-9a-f]{24}-research)\.$/.exec(receipt.reply.text)?.[1];
  assert.ok(task);
  const queue = queueLib.openQueue(path);
  try {
    assert.equal(queue.getTask(project, task).status, 'pending');
    assert.deepEqual(queue.getTask(project, task).payload, { prompt: 'smoke test', targetBranch: branch });
    assert.equal(queue.getTask(project, task.replace(/research$/, 'spec')).status, 'pending');
  } finally { queue.close(); }
  assert.equal((await register(path).hook(event, context)).reply.text, 'Factory request already recorded. Task ID: ' + task + '.');
});

test('binding command requires the configured Telegram sender and exact topic', async () => {
  const { command } = register('/unused/private/queue.sqlite');
  let requests = 0;
  const reply = { text: 'Native approval', interactive: {} };
  const ctx = { channel: 'telegram', accountId: 'default', isAuthorizedSender: true, senderId: '17', from: 'telegram:group:' + group + ':topic:31', messageThreadId: 31,
    getCurrentConversationBinding: async () => null, requestConversationBinding: async () => { requests++; return { status: 'pending', reply }; } };
  for (const override of [{ senderId: '18' }, { messageThreadId: 30 }, { accountId: 'other' }, { isAuthorizedSender: false }, { from: 'telegram:group:-9:topic:31' }]) await command.handler({ ...ctx, ...override });
  assert.equal(requests, 0);
  assert.deepEqual(await command.handler(ctx), reply);
  assert.equal(requests, 1);
});
