import { defineToolPlugin } from 'openclaw/plugin-sdk/tool-plugin';
import { Type } from 'typebox';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { runFactoryTick } from './bin/factory-tick.js';
const require = createRequire(import.meta.url);
const { inspectQueue, openQueue } = require('./lib/queue.cjs');
const { completeWithFallback } = require('./lib/model-router.cjs');

const projectPattern = '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$';

export default defineToolPlugin({
  id: 'agent-factory-pilot',
  name: 'Agent Factory local execution',
  description: 'Drains eligible Factory tasks sequentially using OpenClaw Gateway model routing and configured fallbacks; exposes a read-only queue status tool.',
  configSchema: Type.Object({
    project: Type.String({ pattern: projectPattern }),
    localRepo: Type.Optional(Type.String({ minLength: 1 })),
    localState: Type.Optional(Type.String({ minLength: 1 })),
    account: Type.Optional(Type.String({ minLength: 1 })),
    bindingSenderId: Type.Optional(Type.String({ pattern: '^[1-9][0-9]*$' })),
    targetBranch: Type.Optional(Type.String({ pattern: '^main$' })),
    queuePath: Type.Optional(Type.String({ minLength: 1 })),
  }, { additionalProperties: false }),
  tools: tool => [tool({
    name: 'factory_local_tick',
    label: 'Factory local tick',
    description: 'Drain eligible queue tasks sequentially until none remain. Uses Gateway-configured models and fallbacks; state stays in a private native Linux filesystem and accepted commits fast-forward main only.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_params, config, { api, onUpdate }) {
      if (typeof config.localRepo !== 'string' || !config.localRepo.trim()) {
        throw new Error('Configure plugins.entries.agent-factory-pilot.config.localRepo before running local ticks');
      }
      const repo = path.resolve(config.localRepo);
      if (repo !== config.localRepo || repo === '/mnt' || repo.startsWith('/mnt/')) {
        throw new Error('localRepo must be a canonical absolute path on the native Linux filesystem, not /mnt');
      }
      if (config.localState) {
        const state = path.resolve(config.localState);
        if (state !== config.localState || state === '/mnt' || state.startsWith('/mnt/')) {
          throw new Error('localState must be a canonical absolute path on the native Linux filesystem, not /mnt');
        }
      }
      const env = {
        ...process.env,
        FACTORY_REPO: repo,
        FACTORY_PROJECT: config.project,
        ...(config.localState ? { FACTORY_STATE: config.localState } : {}),
      };
      return runFactoryTick({
        env,
        complete: request => completeWithFallback({
          config: api.config,
          request,
          invoke: params => api.runtime.llm.complete(params),
          purpose: 'agent-factory.local-worker',
        }),
        onProgress: ({ phase, tasksProcessed }) => onUpdate?.({
          content: [{ type: 'text', text: 'Factory queue is continuing.' }],
          details: { tasksProcessed },
          progress: { text: phase === 'task-started' ? 'Factory queue: task started; it will continue automatically.' : phase === 'task-active' ? 'Factory queue: current task is still running; its lease/checkpoint was refreshed.' : 'Factory queue: ' + tasksProcessed + ' task(s) finished; checking the next eligible task.', visibility: 'channel', privacy: 'public', id: 'factory-queue-progress' },
        }),
      });
    },
  }), tool({
    name: 'factory_request_change',
    label: 'Queue requirements change',
    description: 'Queue an owner-confirmed requirements change for an existing approved Factory work item. It waits behind the active task, then receives a fresh worker on latest local main; it never edits an active worker packet.',
    parameters: Type.Object({ workId: Type.String({ pattern: projectPattern }), prompt: Type.String({ minLength: 1, maxLength: 8192 }) }, { additionalProperties: false }),
    async execute({ workId, prompt }, config) {
      if (typeof config.localRepo !== 'string' || !path.isAbsolute(config.localRepo)) throw new Error('Configure an absolute Factory localRepo before queueing changes');
      const repo = path.resolve(config.localRepo);
      if (repo !== config.localRepo || repo === '/mnt' || repo.startsWith('/mnt/')) throw new Error('localRepo must be a canonical native Linux path');
      const state = path.resolve(config.localState || path.join(repo, '.factory-local'));
      if (state !== (config.localState || path.join(repo, '.factory-local')) || state === '/mnt' || state.startsWith('/mnt/')) throw new Error('Factory state must be a canonical native Linux path');
      const queuePath = path.join(state, 'queue.sqlite');
      if (!existsSync(queuePath)) throw new Error('Factory queue is not initialized');
      const queue = openQueue(queuePath);
      try { return queue.requestChange({ eventId: randomUUID(), project: config.project, work: workId, prompt }); }
      finally { queue.close(); }
    },
  }), tool({
    name: 'factory_queue_status',
    label: 'Factory queue status',
    description: 'Read the current Factory task counts, recent checkpoints, and completion summaries without modifying queue state.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_params, config) {
      if (typeof config.localRepo !== 'string' || !path.isAbsolute(config.localRepo)) throw new Error('Configure an absolute Factory localRepo before reading status');
      const repo = path.resolve(config.localRepo);
      if (repo !== config.localRepo || repo === '/mnt' || repo.startsWith('/mnt/')) throw new Error('localRepo must be a canonical native Linux path');
      const state = path.resolve(config.localState || path.join(repo, '.factory-local'));
      if (state !== (config.localState || path.join(repo, '.factory-local')) || state === '/mnt' || state.startsWith('/mnt/')) throw new Error('Factory state must be a canonical native Linux path');
      const queuePath = path.join(state, 'queue.sqlite');
      if (!existsSync(queuePath)) return { project: config.project, initialized: false, counts: {}, tasks: [] };
      const result = inspectQueue(queuePath, config.project, 50);
      return { ...result, initialized: true };
    },
  })],
});
