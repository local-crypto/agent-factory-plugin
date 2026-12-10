import { defineToolPlugin } from 'openclaw/plugin-sdk/tool-plugin';
import { Type } from 'typebox';
import path from 'node:path';
import { runFactoryTick } from './bin/factory-tick.js';

const projectPattern = '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$';

export default defineToolPlugin({
  id: 'agent-factory-pilot',
  name: 'Agent Factory local execution',
  description: 'Executes queued Factory tasks locally using OpenClaw Gateway model routing and configured fallbacks.',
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
    description: 'Run one autonomous queue tick. Uses Gateway-configured models and fallbacks; state stays in a private native Linux filesystem and accepted commits fast-forward main only.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_params, config, { api }) {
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
        complete: request => api.runtime.llm.complete({
          ...request,
          purpose: 'agent-factory.local-worker',
        }),
      });
    },
  })],
});
