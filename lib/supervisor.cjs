'use strict';

const REV = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// Private host composition only. These adapters are capabilities, not model replies.
// custody owns exclusive isolated slots; runner owns exact lifecycle handles.
function createSupervisor({ custody, runner, verify, renew, finish }) {
  const active = new Map();
  const key = ({ project, id, worker, generation }) => JSON.stringify([project, id, worker, generation]);
  function get(token) {
    const state = active.get(key(token));
    if (!state || state.busy || state.phase !== 'running') throw Error('claim unavailable');
    return state;
  }
  async function dispatch(request) {
    const { target, token, context, checkout } = request;
    if (!['builder', 'spec-author', 'researcher'].includes(context.role) || !REV.test(context.revision) || context.taskId !== token.id || target.project !== token.project) throw Error('invalid dispatch binding');
    const id = key(token);
    if (active.has(id)) throw Error('duplicate dispatch');
    const state = { phase: 'starting', token: Object.freeze({ ...token }) };
    active.set(id, state);
    // Retain the claim on ambiguous reserve/start failures. Never retry blindly.
    state.slot = await custody.reserve({ target, checkout, revision: context.revision, token: state.token });
    state.binding = Object.freeze({ token: state.token, slotId: state.slot?.id, base: context.revision });
    if (!state.binding.slotId || state.slot.revision !== context.revision || state.slot.checkout !== checkout) throw Error('custody mismatch');
    await renew(state.token);
    state.handle = await runner.start({ ...request, token: state.token, slot: state.slot });
    if (!state.handle) throw Error('missing lifecycle handle');
    state.role = context.role;
    state.phase = 'running';
  }
  async function operate(token, operation) {
    const state = get(token);
    state.busy = true;
    try { return await operation(state); } finally { state.busy = false; }
  }
  async function terminal(state, receipt) {
    // Don't release if finalization is ambiguous. Recovery is host-owned.
    state.phase = 'finalizing';
    await finish(state.token, receipt);
    await custody.release(state.slot);
    active.delete(key(state.token));
    return receipt;
  }
  function cancel(token) {
    return operate(token, async state => {
      // A request accepted, signal sent, or missing process is not proof of stop.
      if (await runner.stopAndConfirm(state.handle) !== true) throw Error('stop unconfirmed');
      return terminal(state, { kind: 'finish', ok: false });
    });
  }
  function poll(token) {
    return operate(token, async state => {
      await renew(state.token);
      const status = await runner.observe(state.handle);
      if (status === 'running') return null;
      if (status === 'failed') return terminal(state, { kind: 'finish', ok: false });
      if (status !== 'exited') throw Error('terminal state unconfirmed');
      // Read the pinned slot, never a candidate SHA asserted in worker output.
      const commit = await custody.candidate(state.slot, state.binding);
      if (!REV.test(commit)) throw Error('invalid candidate');
      const binding = Object.freeze({ ...state.binding, commit });
      const evidence = {};
      const kinds = state.role === 'builder' ? ['unit', 'runtime', 'review'] : [state.role === 'spec-author' ? 'spec' : 'research'];
      for (const kind of kinds) {
        const proof = await verify(kind, binding, state.slot);
        if (!proof || proof.token !== binding.token || proof.slotId !== binding.slotId || proof.kind !== kind ||
            proof.base !== binding.base || proof.commit !== commit || proof.passed !== true) throw Error('unverified ' + kind + ' evidence');
        evidence[kind] = { commit, passed: true };
        await renew(state.token);
      }
      return terminal(state, { kind: 'finish', ok: true, evidence, ...(state.role === 'spec-author' ? { specRevision: commit } : {}) });
    });
  }
  return { dispatch, poll, cancel };
}

module.exports = { createSupervisor };
