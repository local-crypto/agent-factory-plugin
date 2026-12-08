'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerTelegramIngress, observeNativeCompletion } = require('../lib/gateway-host.cjs');

const group = '-1005996733711';
const ctx = { channelId: 'telegram', accountId: 'default', parentConversationId: group,
  conversationId: group + ':topic:27', senderId: '42', messageId: '15' };
const event = { ...ctx, channel: 'telegram', isGroup: true, commandAuthorized: true,
  threadId: 27, body: '/factory research who owns this?' };
function setup() {
  let hook, auth;
  const received = [];
  registerTelegramIngress({ on(name, handler) { assert.equal(name, 'inbound_claim'); hook = handler; } }, {
    compose({ authenticate }) {
      auth = authenticate;
      return { receive(envelope, request) {
        assert.equal(auth(envelope, { ...request }), null);
        const identity = auth(envelope, request);
        assert.equal(auth(envelope, request), null);
        received.push({ identity, request });
        return { duplicate: received.length > 1 };
      } };
    },
  });
  return { hook, auth, received };
}

test('binding-scoped Telegram delivery authenticates the exact typed request only once', async () => {
  const { hook, auth, received } = setup();
  assert.equal(auth(event, {kind: 'research'}), null);
  assert.match((await hook(event, ctx)).reply.text, /recorded/);
  assert.match((await hook(event, ctx)).reply.text, /already/);
  assert.deepEqual(received[0], {
    identity: { provider: 'telegram', account: 'default', group, topic: '27', actor: '42', event: '15' },
    request: { kind: 'research', prompt: 'who owns this?' },
  });
});

test('rejects missing, contradictory and unauthorized transport facts', async () => {
  const { hook, received } = setup();
  for (const patch of [{ commandAuthorized: false }, { channel: 'webchat' }, { isGroup: false },
     { threadId: 28 }, { threadId: undefined }, { accountId: 'other' }, { messageId: '16' },
     { senderId: '43' }, { parentConversationId: undefined }]) {
    assert.match((await hook({ ...event, ...patch }, ctx)).reply.text, /refused/);
  }
  assert.deepEqual(await hook({ ...event, body: 'hello', bodyForAgent: event.body }, ctx), { handled: false });
  assert.equal(received.length, 0);
});

test('approval uses immutable revision from the admitted body, never metadata', async () => {
  const { hook, received } = setup();
  const revision = 'a'.repeat(40);
  await hook({ ...event, body: '/factory approve w123 ' + revision, metadata: { senderId: '101' } }, ctx);
  await hook({ ...event, body: '/factory approve w123 ' + revision + ' extra' }, ctx);
  assert.equal(received.length, 1);
  assert.equal(received[0].identity.actor, '42');
  assert.deepEqual(received[0].request, { kind: 'approve', work: 'w123', revision });
});

test('native collection binds exact run and child; discards model claims', async () => {
  const accepted = { runId: 'run', childSessionKey: 'child' };
  const result = { runId: 'run', sessionKey: 'child', status: 'done', structured: { passed: true }, result: 'all tests pass' };
  const native = value => ({ collect: async request => {
    assert.deepEqual(request, { ids: ['run'], timeoutSeconds: 0 }); return value;
  } });
  assert.deepEqual(await observeNativeCompletion(native({ completed: [result], pending: [] }), accepted), { ...accepted, status: 'done' });
  assert.equal(await observeNativeCompletion(native({ completed: [], pending: ['run'] }), accepted), null);
  for (const value of [ { completed: [{ ...result, sessionKey: 'other' }], pending: [] },
    { completed: [{ ...result, runId: 'other' }], pending: [] }, { completed: [result], pending: ['run'] },
    { completed: [result], pending: [], errors: [{ error: 'not_owner' }] } ]) {
    await assert.rejects(observeNativeCompletion(native(value), accepted), /unconfirmed/);
  }
});
