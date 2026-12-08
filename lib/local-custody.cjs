'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const REV = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const git = (cwd, ...args) => execFileSync('/usr/bin/git', [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'protocol.file.allow=always', '-C', cwd, ...args,
], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
}).trim();
const targetKey = ({ project, repository, branch }) => JSON.stringify([project, repository, branch]);

// sources and root are provisioned by the trusted local operator, never intake.
// Source repositories' Git metadata must also be operator-controlled.
function createLocalCustody({ root, sources, inspect }) {
  root = fs.realpathSync(root);
  const st = fs.statSync(root);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) throw Error('private custody root required');
  const configured = new Map(sources.map(({ target, directory }) => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(target.branch)) throw Error('invalid source branch');
    git(root, 'check-ref-format', 'refs/heads/' + target.branch);
    return [targetKey(target), fs.realpathSync(directory)];
  }));
  if (configured.size !== sources.length) throw Error('duplicate source target');
  const entries = new Map();
  function prepare(target, revision) {
    const key = targetKey(target);
    const source = configured.get(key);
    if (!source || (revision !== undefined && !REV.test(revision))) throw Error('unregistered source or invalid pin');
    const dir = fs.mkdtempSync(path.join(root, 'slot-'));
    const checkout = path.join(dir, 'checkout');
    try {
      const ref = 'refs/heads/' + target.branch;
      // No shared objects, linked worktree config, templates, submodules or remote fallback.
      git(root, 'clone', '--no-local', '--no-checkout', '--no-tags', '--template=', '--single-branch', '--branch', target.branch, '--', source, checkout);
      const tracking = 'refs/remotes/origin/' + ref.slice('refs/heads/'.length);
      const tip = git(checkout, 'rev-parse', '--verify', tracking + '^{commit}');
      const pin = revision ?? tip;
      if (!REV.test(pin) || git(checkout, 'rev-parse', '--verify', pin + '^{commit}') !== pin) throw Error('not an exact commit pin');
      git(checkout, 'merge-base', '--is-ancestor', pin, tip);
      git(checkout, 'checkout', '--detach', pin);
      git(checkout, 'remote', 'remove', 'origin');
      const slot = Object.freeze({ id: randomUUID(), revision: pin, checkout });
      entries.set(checkout, { slot, dir, key, token: null });
      return { checkout, revision: pin };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }
  function reserve({ target, checkout, revision, token }) {
    const entry = entries.get(checkout);
    if (!entry || entry.key !== targetKey(target) || entry.slot.revision !== revision || entry.token ||
        token?.project !== target.project || git(checkout, 'rev-parse', '--verify', 'HEAD') !== revision ||
        git(checkout, 'status', '--porcelain', '--untracked-files=all', '--ignored').length) throw Error('checkout custody refused');
    entry.token = token;
    return entry.slot;
  }
  function owned(slot) {
    const entry = entries.get(slot?.checkout);
    if (!entry?.token || entry.slot !== slot) throw Error('invalid slot capability');
    return entry;
  }
  async function candidate(slot, binding) {
    const entry = owned(slot);
    if (binding.token !== entry.token || binding.slotId !== slot.id || binding.base !== slot.revision) throw Error('candidate binding mismatch');
    // Never run host-side Git in a checkout after it was mounted writable.
    const head = await inspect(slot);
    if (!REV.test(head)) throw Error('invalid isolated candidate');
    return head;
  }
  function dispose(entry) {
    fs.rmSync(entry.dir, { recursive: true, force: true });
    entries.delete(entry.slot.checkout);
  }
  function discard(checkout) {
    const entry = entries.get(checkout);
    if (!entry || entry.token) throw Error('not an unused checkout');
    dispose(entry);
  }
  return { prepare, reserve, candidate, release: slot => dispose(owned(slot)), discard };
}
module.exports = { createLocalCustody };
