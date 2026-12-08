'use strict';

const { createCoordinator } = require('./coordinator.cjs');
const { registerTelegramIngress } = require('./gateway-host.cjs');

// Trusted deployment composes this registration with a private dispatcher.
// wake(project) is a bounded, idempotent nudge to the independent queue owner;
// it must not use the inbound request's Gateway authority or start a worker itself.
function createTelegramPilot({ route, queue, prepare, query, resolveSpec, wake, bootstrap }) {
  if (!queue || typeof wake !== 'function' || typeof prepare !== 'function' ||
      typeof query !== 'function' || typeof resolveSpec !== 'function' ||
      !Array.isArray(route?.approvers) || route.approvers.some(id => typeof id !== 'string' || !/^[1-9][0-9]*$/.test(id))) {
    throw new TypeError('Pilot requires one trusted route, queue, and host adapters');
  }
  const pilotRoute = Object.freeze({ ...route, approvers: Object.freeze([...route.approvers]) });
  return {
    id: 'agent-factory-pilot',
    name: 'Agent Factory Telegram pilot',
    register(api) {
      registerTelegramIngress(api, {
        compose({ authenticate }) {
          const intake = createCoordinator({
            queue, routes: [pilotRoute], authenticate, prepare, query, resolveSpec, bootstrap,
            dispatch() { throw Error('Ingress does not own dispatch'); },
          });
          return {
            async receive(envelope, request) {
              const receipt = await intake.receive(envelope, request);
              if (receipt.rejected || receipt.duplicate || request.kind === 'query') return receipt;
              // Intake is committed before wake. A lost wake is not a lost intake,
              // and duplicate Telegram delivery must not retry an uncertain effect.
              try {
                return { ...receipt, dispatchNotified: await wake(pilotRoute.project) === true };
              } catch {
                return { ...receipt, dispatchNotified: false };
              }
            },
          };
        },
        respond(receipt) {
          const suffix = receipt.taskId ? ' Task ID: ' + receipt.taskId + '.' : '';
          if (receipt.duplicate) return 'Factory request already recorded.' + suffix;
          if (receipt.dispatchNotified === false) return 'Factory request recorded; dispatcher notification unconfirmed.' + suffix;
          if (receipt.dispatchNotified === true) return 'Factory request recorded; dispatcher notified (worker start not confirmed).' + suffix;
          return 'Factory request recorded.' + suffix;
        },
      });
    },
  };
}

module.exports = { createTelegramPilot };
