'use strict';

const kinds = ['unit', 'runtime', 'review'];
const sha = /^[a-f0-9]{40}$/;
const keys = ['cwd', 'repo', 'branch', 'base', 'commit', 'slotId', 'claimId', 'builderId'];

// Compose in the trusted host, never in a checkout or worker. Adapters must
// authenticate receipts and attest pinned execution/review, not parse worker replies.
function createLandingEvidence({ verifyTests, verifyReview, testIssuer, reviewIssuer }) {
  const identity = value => typeof value === 'string' && value.trim().length > 0;
  if (typeof verifyTests !== 'function' || typeof verifyReview !== 'function' ||
      !identity(testIssuer) || !identity(reviewIssuer) || testIssuer === reviewIssuer) {
    throw Error('Invalid landing evidence authorities');
  }
  const approved = new WeakMap();
  async function collect(request) {
    const binding = Object.freeze(Object.fromEntries(keys.map(key => [key, request[key]])));
    if (!keys.every(key => identity(binding[key])) || !sha.test(binding.base) || !sha.test(binding.commit) ||
        [testIssuer, reviewIssuer].includes(binding.builderId)) throw Error('Invalid evidence binding');
    for (const kind of kinds) {
      const review = kind === 'review';
      const receipt = await (review ? verifyReview : verifyTests)(kind, binding);
      if (receipt?.kind !== kind || receipt.passed !== true ||
          receipt.issuer !== (review ? reviewIssuer : testIssuer) ||
          !keys.every(key => receipt.binding?.[key] === binding[key])) {
        throw Error('Missing verified ' + kind + ' evidence');
      }
    }
    const permit = Object.freeze(Object.create(null));
    approved.set(permit, binding);
    return permit;
  }
  function consume(target, evidence) {
    const binding = approved.get(evidence);
    if (!binding || !keys.every(key => binding[key] === target[key])) throw Error('Missing verified landing evidence');
    // One attempt per permit. An uncertain write requires reconciliation, never retry.
    approved.delete(evidence);
  }
  return Object.freeze({ collect, consume });
}

module.exports = { createLandingEvidence };
