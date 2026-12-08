import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize } from 'node:path';
import gateway from './lib/gateway-host.cjs';
import queueLib from './lib/queue.cjs';

const group = '-1005996733711';
const topic = '27';
const name = 'Agent Factory Telegram intake';

function openPrivateQueue(path) {
  const dir = dirname(path);
  const uid = process.getuid();
  const stats = lstatSync(dir);
  if (realpathSync(dir) !== dir || !stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077)) {
    throw new Error('Queue directory must be private, canonical and Gateway-owned');
  }
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o077)) {
    throw new Error('Queue file must be private and Gateway-owned');
  }
  return queueLib.openQueue(path);
}

export default {
  id: 'agent-factory-pilot',
  name,
  register(api) {
    const { account, bindingSenderId, project, targetBranch = 'main', queuePath } = api.pluginConfig ?? {};
    if (!account?.trim() || !/^[1-9][0-9]*$/.test(bindingSenderId ?? '') ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(project ?? '') ||
      !/^main$/.test(targetBranch ?? '') ||
      typeof queuePath !== 'string' || !isAbsolute(queuePath) || normalize(queuePath) !== queuePath) {
      throw new Error('Factory intake requires trusted pilot configuration');
    }
    api.registerCommand({
      name: 'factory_bind',
      description: 'Request approval to bind the Factory pilot topic',
      requireAuth: true,
      handler: async ctx => {
        const expectedFrom = 'telegram:group:' + group + ':topic:' + topic;
        if (ctx.channel !== 'telegram' || ctx.accountId !== account || !ctx.isAuthorizedSender ||
          ctx.senderId !== bindingSenderId || String(ctx.messageThreadId) !== topic || ctx.from !== expectedFrom) {
          return { text: 'Factory binding refused outside the authorized pilot context.' };
        }
        const existing = await ctx.getCurrentConversationBinding();
        if (existing) return { text: 'Factory already owns the pilot binding.' };
        const result = await ctx.requestConversationBinding({ summary: 'Route topic 27 Factory intake to its SQLite queue; no dispatch.' });
        if (result.status === 'pending') return result.reply;
        if (result.status === 'bound') return { text: 'Factory pilot bound.' };
        return { text: result.message ?? 'Factory binding unconfirmed; inspect before retrying.' };
      },
    });
    if (api.registrationMode && api.registrationMode !== 'full') return;
    gateway.registerTelegramIngress(api, {
      compose: ({ authenticate }) => ({
        async receive(envelope, request) {
          const identity = await authenticate(envelope, request);
          if (identity?.account !== account || identity.group !== group || identity.topic !== topic ||
            !['research', 'code'].includes(request.kind) || !request.prompt?.trim()) return { rejected: true };
          const eventId = JSON.stringify([JSON.stringify([account, group, topic]), identity.event]);
          const work = 'w' + createHash('sha256').update(eventId).digest('hex').slice(0, 24);
          const payload = { prompt: request.prompt, targetBranch };
          const research = work + '-research';
          const tasks = [{ id: research, kind: 'research', payload }];
          if (request.kind === 'code') tasks.push({ id: work + '-spec', kind: 'spec', payload, dependsOn: [research] });
          const queue = openPrivateQueue(queuePath);
          try { return queue.intake({ eventId, project, work, intent: request.kind, tasks }); }
          finally { queue.close(); }
        },
      }),
      respond(receipt) {
        if (!receipt.taskId) return 'Factory could not confirm a task ID for this delivery.';
        return (receipt.duplicate ? 'Factory request already recorded.' : 'Factory request recorded; no worker started.') + ' Task ID: ' + receipt.taskId + '.';
      },
    });
  },
};
