'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const REV = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const setup = 'set -eu; /usr/bin/mount --bind "$1" "$1"; ' +
  '/usr/bin/mount -o remount,bind,ro,nosuid,nodev "$1"; ' +
  '/usr/bin/mount --bind /dev/null "$1/dev/null"; /usr/bin/mount --bind /dev/urandom "$1/dev/urandom"; ' +
  '/usr/bin/mount --bind "$2" "$1/workspace"; ' +
  '/usr/bin/mount -o "remount,bind,$3,nosuid,nodev,noexec" "$1/workspace"; ' +
  'root="$1"; seconds="$4"; shift 4; ' +
  'exec /usr/sbin/chroot "$root" /usr/bin/setpriv --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all ' +
  '/bin/sh -c \'cd /workspace && /usr/bin/timeout --kill-after=1 "$@"\' sandbox "$seconds" "$@"';
const inspectScript = 'set -eu; test -d .git; test ! -L .git; ' +
  'head=$(/usr/bin/git rev-parse --verify "HEAD^{commit}"); ' +
  '/usr/bin/git merge-base --is-ancestor "$1" "$head"; printf "%s\\n" "$head"';

// Fixed, trusted programs only. Not a hostile-code or multi-tenant sandbox.
function createIsolatedLocalRunner({ rootfs, programs, seconds = 10 }) {
  if (process.platform !== 'linux' || !process.getuid?.()) throw Error('rootless Linux runner required');
  rootfs = fs.realpathSync(rootfs);
  const mount = fs.lstatSync(path.join(rootfs, 'workspace'));
  const devices = fs.lstatSync(path.join(rootfs, 'dev'));
  const placeholders = ['dev/null', 'dev/urandom'].map(file => fs.lstatSync(path.join(rootfs, file)));
  if (!devices.isDirectory() || !placeholders.every(file => file.isFile()) || rootfs === '/' || !mount.isDirectory() || fs.readdirSync(path.join(rootfs, 'workspace')).length ||
      !Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw Error('invalid sandbox configuration');
  const commands = new Map(Object.entries(programs).map(([role, argv]) => {
    if (!Array.isArray(argv) || !argv.length || !argv.every(s => typeof s === 'string' && !s.includes('\0')) ||
        !argv[0].startsWith('/') || path.posix.normalize(argv[0]) !== argv[0] || argv[0].startsWith('/workspace/')) throw Error('invalid fixed worker command');
    return [role, [...argv]];
  }));
  const handles = new WeakMap();
  const slots = new WeakMap();
  function launch(slot, mode, argv, capture = false) {
    const child = spawn('/usr/bin/unshare', ['--user', '--map-root-user', '--mount', '--pid', '--net', '--ipc', '--uts',
      '--fork', '--kill-child', '--propagation', 'private', '/bin/sh', '-c', setup,
      'sandbox-setup', rootfs, slot.checkout, mode, String(seconds), ...argv], {
      cwd: '/', stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'],
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_GRAFT_FILE: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    const state = { status: 'running', output: '', overflow: false, confirmed: false };
    child.stdout?.on('data', data => {
      if (state.output.length + data.length > 1024) state.overflow = true;
      else state.output += data;
    });
    state.done = new Promise(resolve => {
      child.once('error', () => { state.status = 'unknown'; });
      child.once('close', (code, signal) => {
        // A normal unshare exit follows waitpid of namespace init. A killed
        // wrapper does not establish that descendants have stopped.
        state.confirmed = Number.isInteger(code) && !signal && state.status !== 'unknown';
        state.status = !state.confirmed ? 'unknown' : code === 0 ? 'exited' : 'failed';
        resolve();
      });
    });
    return state;
  }
  function start({ slot, context, checkout }) {
    const argv = commands.get(context.role);
    if (!argv || slot.checkout !== checkout || slot.revision !== context.revision || slots.has(slot)) throw Error('invalid isolated dispatch');
    const handle = Object.freeze({});
    const state = launch(slot, 'rw', argv);
    handles.set(handle, state);
    slots.set(slot, state);
    return handle;
  }
  function get(handle) {
    const state = handles.get(handle);
    if (!state) throw Error('unknown isolated handle');
    return state;
  }
  async function stopAndConfirm(handle) {
    // Drain to the in-namespace hard deadline, keeping the authoritative wait.
    // Not prompt cancellation.
    const state = get(handle);
    await state.done;
    return state.confirmed;
  }
  async function inspect(slot) {
    if (!REV.test(slot.revision) || slots.get(slot)?.status !== 'exited') throw Error('slot has no successful isolated run');
    const state = launch(slot, 'ro', ['/bin/sh', '-c', inspectScript, 'inspect', slot.revision], true);
    await state.done;
    const commit = state.output.trim();
    if (state.status !== 'exited' || state.overflow || !REV.test(commit)) throw Error('isolated ancestry inspection failed');
    return commit;
  }
  return { start, observe: handle => get(handle).status, stopAndConfirm, inspect };
}
module.exports = { createIsolatedLocalRunner };
