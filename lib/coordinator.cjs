'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { bootstrapProject, loadRolePacket } = require('./project.cjs');
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const REV = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ROLES = { research: 'researcher', spec: 'spec-author', implementation: 'builder' };
const taskId = (work, kind) => work + '-' + kind;

// All adapters are host-owned. Never deserialize one from chat or repository data.
function createCoordinator({ queue, routes, authenticate, prepare, query, resolveSpec,
  dispatch, allocateWorker = randomUUID, bootstrap = bootstrapProject, packet = loadRolePacket }) {
  const projects = new Map();
  const routing = new Map();
  function key({ account, group, topic }) {
    if (typeof account !== 'string' || !account || typeof group !== 'string' || !/^-[1-9]\d*$/.test(group) ||
        typeof topic !== 'string' || !/^[1-9]\d*$/.test(topic)) return null;
    return JSON.stringify([account, group, topic]);
  }
  for (const route of routes) {
    const k = key(route);
    if (!k || routing.has(k) || !ID.test(route.project || '') || !route.repository || !route.branch ||
        !Array.isArray(route.approvers) || route.approvers.some(x => typeof x !== 'string' || !x)) throw new Error('invalid route');
    const target = Object.freeze({ project: route.project, repository: route.repository, branch: route.branch });
    const prior = projects.get(target.project);
    if (prior && (prior.repository !== target.repository || prior.branch !== target.branch)) throw new Error('conflicting project targets');
    projects.set(target.project, target);
    routing.set(k, { target, approvers: new Set(route.approvers) });
  }
  async function checkout(target, revision) {
    // prepare must verify the repo/branch, source commit, and exclusive checkout custody.
    const prepared = await prepare(target, revision);
    if (!prepared || typeof prepared.checkout !== 'string' || !prepared.checkout ||
        !REV.test(prepared.revision || '') || (revision && revision !== prepared.revision)) throw new Error('unverified checkout');
    return prepared;
  }
  async function receive(envelope, request) {
    // The host must bind this typed request to the authenticated delivery.
    const identity = await authenticate(envelope, request);
    const k = identity?.provider === 'telegram' && key(identity);
    const route = routing.get(k);
    if (!route || typeof identity.event !== 'string' || !identity.event ||
        typeof identity.actor !== 'string' || !identity.actor) return { rejected: 'untrusted route' };
    const { target } = route;
    const { project } = target;
    const eventId = JSON.stringify([k, identity.event]);
    const work = request?.work;
    if (request?.kind === 'approve') {
      if (!route.approvers.has(identity.actor)) return { rejected: 'untrusted approver' };
      if (typeof work !== 'string' || !ID.test(work) || !REV.test(request.revision || '')) throw new Error('invalid approval');
      const spec = queue.getTask(project, taskId(work, 'spec'));
      if (spec?.status !== 'done' || spec.evidence?.specRevision !== request.revision) throw new Error('approval does not match completed spec');
      return queue.approve({ eventId, project, work, revision: request.revision });
    }
    const intent = request?.kind;
    if (!['query', 'research', 'code'].includes(intent) || typeof request.prompt !== 'string' ||
        !request.prompt.trim() || Buffer.byteLength(request.prompt) > 8192) throw new Error('invalid intake');
    const replay = queue.getIntakeReceipt(eventId, project);
    if (replay) return replay;
    const workId = 'w' + createHash('sha256').update(eventId).digest('hex').slice(0, 24);
    const prepared = await checkout(target);
    bootstrap(prepared.checkout);
    const payload = { prompt: request.prompt, sourceRevision: prepared.revision };
    const research = taskId(workId, 'research');
    const tasks = intent === 'query' ? [] : [{ id: research, kind: 'research', payload }];
    // Give the fresh spec worker the completed research and current project memory.
    if (intent === 'code') tasks.push({ id: taskId(workId, 'spec'), kind: 'spec', dependsOn: [research], payload: { ...payload, useLatestMain: true } });
    const receipt = queue.intake({ eventId, project, work: workId, intent, tasks });
    if (intent === 'query' && !receipt.duplicate) return { ...receipt, work: workId, answer: await query(target, request.prompt, prepared.revision) };
    return { ...receipt, work: workId };
  }
  async function send(claim) {
    const target = projects.get(claim.project);
    const revision = claim.payload?.useLatestMain ? undefined : claim.revision || claim.payload.sourceRevision;
    const prepared = await checkout(target, revision);
    const role = ROLES[claim.kind];
    if (!role) throw new Error('invalid worker role');
    const context = claim.kind === 'implementation' ? packet(prepared.checkout, {
      revision: prepared.revision, role, workId: claim.work, taskId: claim.id,
      dependencies: [taskId(claim.work, 'spec')],
    }) : { role, revision, workId: claim.work, taskId: claim.id, capabilityGrants: [] };
    const token = { project: claim.project, id: claim.id, worker: claim.worker, generation: claim.generation };
    await dispatch({ target, checkout: prepared.checkout, token, context, prompt: claim.payload.prompt,
      checkpoint: claim.checkpoint, attempts: claim.attempts });
    return token;
  }
  async function start(project) {
    if (!projects.has(project)) throw new Error('unknown project');
    const claim = queue.claim(project, allocateWorker());
    return claim ? send(claim) : null;
  }
  // Private dispatcher callback only; not wired to Telegram or a public endpoint.
  async function workerReceipt(token, receipt) {
    const claim = queue.getTask(token.project, token.id);
    if (!claim || !projects.has(claim.project) || claim.status !== 'active' || claim.worker !== token.worker ||
        claim.generation !== token.generation) throw new Error('stale claim');
    if (['checkpoint', 'rotate'].includes(receipt.kind)) {
      const cp = receipt.checkpoint;
      if (!cp || typeof cp.nextAction !== 'string' || !cp.nextAction.trim() ||
          Buffer.byteLength(JSON.stringify(cp)) > 16384) throw new Error('invalid checkpoint');
      return receipt.kind === 'rotate' ? send(queue.rotate(token, allocateWorker(), cp)) : queue.checkpoint(token, cp);
    }
    if (receipt.kind !== 'finish' || typeof receipt.ok !== 'boolean') throw new Error('invalid receipt');
    let evidence = receipt.evidence ?? null;
    if (receipt.ok && claim.kind === 'spec') {
      const target = projects.get(claim.project);
      // Host verifies the immutable commit and spec artifact before staging implementation.
      const revision = await resolveSpec(target, claim.work, receipt.specRevision);
      if (typeof revision !== 'string' || !REV.test(revision) || revision !== receipt.specRevision) throw new Error('unverified spec revision');
      queue.checkpoint(token, claim.checkpoint);
      queue.intake({ eventId: JSON.stringify(['stage', claim.project, claim.work, revision]), project: claim.project,
        work: claim.work, intent: 'code', tasks: [{ id: taskId(claim.work, 'impl-' + createHash('sha256').update(revision).digest('hex').slice(0, 24)), kind: 'implementation',
          revision, dependsOn: [claim.id], payload: { ...claim.payload, useLatestMain: false } }] });
      evidence = { specRevision: revision, workerEvidence: evidence };
    }
    return queue.finish(token, { ok: receipt.ok, evidence, followups: receipt.followups ?? [] });
  }
  return { receive, start, workerReceipt };
}

module.exports = { createCoordinator };
