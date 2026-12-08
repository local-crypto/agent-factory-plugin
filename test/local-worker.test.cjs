'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createSupervisor } = require('../lib/supervisor.cjs');
const { createLocalCustody } = require('../lib/local-custody.cjs');
const { createIsolatedLocalRunner } = require('../lib/isolated-local-runner.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source'), root = path.join(dir, 'custody');
  fs.mkdirSync(source); fs.mkdirSync(root, { mode: 0o700 });
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', source, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(source, 'file'), 'base');
  git('add', 'file'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'tip');
  const tip = git('rev-parse', 'HEAD');
  const target = { project: 'fixture', repository: 'local-fixture', branch: 'main' };
  const token = { project: 'fixture', id: 'task', worker: 'runner', generation: 1 };
  return { dir, source, root, target, token, base, tip, sources: [{ target, directory: source }] };
}

test('local custody snapshots exact ancestor commits in exclusive independent clones', t => {
  const f = fixture(t);
  const custody = createLocalCustody(f);
  const first = custody.prepare(f.target, f.base), second = custody.prepare(f.target);
  assert.equal(first.revision, f.base);
  assert.equal(second.revision, f.tip);
  assert.notEqual(first.checkout, second.checkout);
  assert.equal(fs.existsSync(path.join(first.checkout, '.git/objects/info/alternates')), false);
  assert.throws(() => custody.prepare({ ...f.target, repository: 'unknown' }));
  assert.throws(() => custody.prepare(f.target, 'f'.repeat(40)));
  fs.writeFileSync(path.join(second.checkout, 'untracked'), 'dirty');
  assert.throws(() => custody.reserve({ ...second, target: f.target, token: f.token }), /refused/);
  const slot = custody.reserve({ ...first, target: f.target, token: f.token });
  assert.throws(() => custody.reserve({ ...first, target: f.target, token: f.token }), /refused/);
  assert.throws(() => custody.release({ ...slot }), /capability/);
  custody.release(slot);
  custody.discard(second.checkout);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

// Construct only from known system binaries. No repository program is executed.
function makeRootfs(dir) {
  const rootfs = path.join(dir, 'rootfs');
  fs.mkdirSync(path.join(rootfs, 'workspace'), { recursive: true });
  fs.mkdirSync(path.join(rootfs, 'dev'));
  fs.writeFileSync(path.join(rootfs, 'dev/null'), '');
  fs.writeFileSync(path.join(rootfs, 'dev/urandom'), '');
  for (const binary of ['/bin/sh', '/usr/bin/git', '/usr/bin/setpriv', '/usr/bin/timeout', '/usr/bin/sleep']) {
    const libs = execFileSync('/usr/bin/ldd', [binary], { encoding: 'utf8' });
    for (const filename of [binary, ...Array.from(libs.matchAll(/(?:^|\s)(\/[^\s]+)\s+\(/gm), x => x[1])]) {
      const dest = path.join(rootfs, filename);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(filename, dest);
      fs.chmodSync(dest, fs.statSync(filename).mode & 0o777);
    }
  }
  return rootfs;
}

test('supervisor binds an isolated fixture commit, then drains exact-handle cancellation', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const sentinel = path.join(f.dir, 'outside');
  fs.writeFileSync(sentinel, 'outside');
  const runner = createIsolatedLocalRunner({ rootfs: makeRootfs(f.dir), seconds: 2, programs: {
    builder: ['/bin/sh', '-ec', 'test ! -e "$1"; test ! -e /proc/1; ' +
      'if (echo leak >/escape) 2>/dev/null; then exit 19; fi; ' +
      'echo candidate >file; git add file; git -c user.name=fixture -c user.email=f@example.invalid commit -qm fixture', 'fixture', sentinel],
    researcher: ['/bin/sh', '-c', 'sleep 30 & wait'],
  } });
  const custody = createLocalCustody({ ...f, inspect: runner.inspect });
  const completed = [];
  const supervisor = createSupervisor({ custody, runner, renew: async () => {}, finish: async (_, receipt) => completed.push(receipt),
    // Wiring test only: not production evidence. Confirm the actual fixture artifact.
    verify: async (kind, binding, slot) => ({ ...binding, kind, passed: fs.readFileSync(path.join(slot.checkout, 'file'), 'utf8') === 'candidate\n' }),
  });
  const prepared = custody.prepare(f.target, f.base);
  await supervisor.dispatch({ ...prepared, target: f.target, token: f.token, context: { role: 'builder', taskId: f.token.id, revision: f.base } });
  let receipt;
  for (let i = 0; i < 100 && !receipt; i++) {
    receipt = await supervisor.poll(f.token);
    if (!receipt) await delay(30);
  }
  assert.equal(receipt?.ok, true);
  assert.notEqual(receipt.evidence.review.commit, f.base);
  assert.notEqual(receipt.evidence.review.commit, f.tip);
  assert.equal(fs.existsSync(prepared.checkout), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(f.source, 'file'), 'utf8'), 'base');
  const second = custody.prepare(f.target, f.tip);
  const token = { ...f.token, generation: 2 };
  await supervisor.dispatch({ ...second, target: f.target, token, context: { role: 'researcher', taskId: token.id, revision: f.tip } });
  const cancel = supervisor.cancel(token);
  assert.equal(fs.existsSync(second.checkout), true);
  assert.deepEqual(await cancel, { kind: 'finish', ok: false });
  assert.equal(completed.length, 2);
  assert.equal(fs.existsSync(second.checkout), false);
});
