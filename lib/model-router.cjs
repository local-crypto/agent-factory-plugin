'use strict';

function modelCandidates(config, agentId = 'main') {
  const agentModel = config?.agents?.entries?.[agentId]?.model;
  const model = agentModel ?? config?.agents?.defaults?.model;
  const primary = typeof model === 'string' ? model : model?.primary;
  const fallbacks = Array.isArray(model?.fallbacks) ? model.fallbacks : [];
  return [...new Set([primary, ...fallbacks].filter(value => typeof value === 'string' && value.trim()))];
}

async function completeWithFallback({ config, request, invoke, agentId = 'main', purpose }) {
  if (typeof invoke !== 'function') throw new TypeError('invoke must be a function');
  const candidates = modelCandidates(config, agentId);
  const models = candidates.length ? candidates : [undefined];
  const failures = [];
  for (const model of models) {
    try {
      const params = { ...request, ...(model ? { model } : {}), ...(purpose ? { purpose } : {}) };
      const result = await invoke(params);
      if (result?.stopReason === 'error' || typeof result?.text !== 'string' || !result.text.trim()) {
        failures.push({ model: model || '(Gateway default)', reason: result?.stopReason || 'empty completion' });
        continue;
      }
      return result;
    } catch (error) {
      if (request?.signal?.aborted || error?.name === 'AbortError') throw error;
      failures.push({ model: model || '(Gateway default)', reason: String(error?.message || error).slice(0, 500) });
    }
  }
  const attempted = failures.map(item => item.model).join(' -> ');
  const final = failures.at(-1)?.reason || 'unknown model failure';
  throw new Error('All configured Factory models failed (' + attempted + '): ' + final);
}

module.exports = { modelCandidates, completeWithFallback };
