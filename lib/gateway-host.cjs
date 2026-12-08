'use strict';

const POS = /^[1-9][0-9]*$/;
const GROUP = /^-[1-9][0-9]*$/;
const REV = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const WORK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const scalar = value => typeof value === 'string' ? value : Number.isSafeInteger(value) ? String(value) : '';

function parse(body) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > 8192) return null;
  const match = /^\/factory[ \t]+(query|research|code|approve)[ \t]+([\s\S]+)$/.exec(body.trim());
  if (!match) return null;
  const [, kind, rest] = match;
  if (kind !== 'approve') return Object.freeze({ kind, prompt: rest.trim() });
  const [work, revision, ...extra] = rest.split(/\s+/);
  return WORK.test(work) && REV.test(revision || '') && !extra.length ? Object.freeze({ kind, work, revision }) : null;
}

// Register only on the public, binding-scoped Gateway hook. compose() is
// trusted plugin code; do not expose its coordinator or this callback as tools.
function registerTelegramIngress(api, { compose, respond }) {
  const admitted = new WeakMap();
  const coordinator = compose({ authenticate(envelope, request) {
    const entry = admitted.get(envelope);
    if (!entry || entry.request !== request) return null;
    admitted.delete(envelope);
    return entry.identity;
  } });
  api.on('inbound_claim', async (event, context) => {
    // OpenClaw projects BodyForCommands/RawBody as content. The separate
    // body can have group history, sender labels, and transport formatting.
    const request = parse(event.content ?? event.body);
    if (!request) return { handled: false };
    const reject = { handled: true, reply: { text: 'Factory request refused.' } };
    const account = context.accountId;
    const group = context.parentConversationId;
    const topic = scalar(event.threadId);
    const actor = event.senderId;
    const id = event.messageId;
    const conversation = context.conversationId;
    if (event.channel !== 'telegram' || context.channelId !== 'telegram' ||
        event.isGroup !== true || event.commandAuthorized !== true ||
        typeof account !== 'string' || !account || event.accountId !== account ||
        typeof group !== 'string' || !GROUP.test(group) || event.parentConversationId !== group ||
        !POS.test(topic) || event.conversationId !== conversation ||
        (conversation !== group && conversation !== group + ':topic:' + topic) ||
        typeof actor !== 'string' || !POS.test(actor) || context.senderId !== actor ||
        typeof id !== 'string' || !POS.test(id) || context.messageId !== id) return reject;
    const envelope = Object.freeze({});
    admitted.set(envelope, { request, identity: Object.freeze({ provider: 'telegram', account, group, topic, actor, event: id }) });
    try {
      const result = await coordinator.receive(envelope, request);
      if (result?.rejected) return reject;
      return { handled: true, reply: { text: respond ? respond(result) : result?.duplicate ? 'Factory request already recorded.' : 'Factory request recorded.' } };
    } catch {
      return { handled: true, reply: { text: 'Factory could not confirm the request. Check its status before retrying.' } };
    } finally {
      admitted.delete(envelope);
    }
  });
}

// Call only inside an eligible requester-bound invocation. A collection is
// native execution evidence, not proof of artifact integrity or gates passing.
async function observeNativeCompletion(native, accepted) {
  if (!native || !accepted || typeof accepted.runId !== 'string' || !accepted.runId ||
      typeof accepted.childSessionKey !== 'string' || !accepted.childSessionKey) throw Error('Missing native acceptance');
  const { runId, childSessionKey } = accepted;
  const receipt = await native.collect({ ids: [runId], timeoutSeconds: 0 });
  if (receipt?.success === false || receipt?.errors?.length || !Array.isArray(receipt?.completed) ||
      !Array.isArray(receipt?.pending)) throw Error('Native completion unconfirmed');
  if (receipt.pending.length === 1 && receipt.pending[0] === runId && !receipt.completed.length) return null;
  const [result] = receipt.completed;
  if (receipt.pending.length || receipt.completed.length !== 1 || result?.runId !== runId ||
      result.sessionKey !== childSessionKey ||
      !['done', 'failed', 'interrupted', 'killed', 'timeout'].includes(result.status)) throw Error('Native completion unconfirmed');
  return Object.freeze({ runId, childSessionKey, status: result.status });
}

module.exports = { registerTelegramIngress, observeNativeCompletion };
