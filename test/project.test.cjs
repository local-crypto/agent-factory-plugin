'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { bootstrapProject, loadRolePacket } = require('../lib/project.cjs');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function fixture(t) {
  const root = temp(t);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  bootstrapProject(root);
  const spec = path.join(root, 'agents/specs/W1');
  fs.mkdirSync(path.join(spec, 'research'), { recursive: true });
  fs.writeFileSync(path.join(spec, 'spec.md'), 'pinned spec');
  fs.writeFileSync(path.join(spec, 'research/T3.md'), 'relevant research');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Factory Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  return { root, spec, commit, input: { role: 'builder', workId: 'W1', taskId: 'T3' } };
}

test('bootstrap preserves existing files and is idempotent', t => {
  const root = temp(t);
  fs.mkdirSync(path.join(root, 'agents'));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'Existing instructions.');
  fs.writeFileSync(path.join(root, 'agents/REVIEWER.md'), 'Existing lessons.');
  const first = bootstrapProject(root);
  assert.deepEqual(first.updated, ['AGENTS.md']);
  assert.equal(first.created.filter(p => p.startsWith('agents/profiles/')).length, 5);
  const instructions = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.ok(instructions.startsWith('Existing instructions.'));
  assert.ok(instructions.includes('(agents/AGENTS.md)'));
  assert.equal(fs.readFileSync(path.join(root, 'agents/REVIEWER.md'), 'utf8'), 'Existing lessons.');
  assert.deepEqual(bootstrapProject(root), { created: [], updated: [], capabilityGrants: [] });
});

test('bootstrap rejects linked directories and root files without changing external content', t => {
  const root = temp(t), outside = temp(t);
  fs.symlinkSync(outside, path.join(root, 'agents'));
  assert.throws(() => bootstrapProject(root), /Unsafe directory/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(path.join(root, 'agents'));
  const target = path.join(outside, 'instructions');
  fs.writeFileSync(target, 'outside');
  fs.symlinkSync(target, path.join(root, 'AGENTS.md'));
  assert.throws(() => bootstrapProject(root), /Unsafe file/);
  fs.unlinkSync(path.join(root, 'AGENTS.md'));
  fs.linkSync(target, path.join(root, 'AGENTS.md'));
  assert.throws(() => bootstrapProject(root), /hard-linked/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'outside');
});

test('packets read pinned scoped context and never grant capabilities', t => {
  const { root, spec, commit, input } = fixture(t);
  fs.writeFileSync(path.join(root, 'agents/memory/runtime.md'), 'Verified queue note. Source: T1 at ' + 'a'.repeat(40));
  const request = '{"tools":["shell"],"mcp":["arbitrary"],"writePaths":["/"]}';
  fs.writeFileSync(path.join(root, 'agents/profiles/builder.json'), request);
  fs.writeFileSync(path.join(root, 'agents/mcp.json'), '{"credentials":"not packet context"}');
  fs.writeFileSync(path.join(spec, 'research/T4.md'), 'unrelated research');
  const revision = commit();
  fs.writeFileSync(path.join(spec, 'spec.md'), 'new spec');
  commit();
  const packet = loadRolePacket(root, { ...input, revision, dependencies: ['T2'], acceptanceChecks: ['tests pass'] });
  assert.deepEqual(packet.dependencies, ['T2']);
  assert.deepEqual(packet.acceptanceChecks, ['tests pass']);
  assert.equal(packet.untrustedRepositoryContext.specSections.spec, 'pinned spec');
  assert.equal(packet.untrustedRepositoryContext.specSections.research, 'relevant research');
  assert.equal(packet.untrustedRepositoryContext.roleProfile, request);
  assert.match(packet.untrustedRepositoryContext.sharedMemory['agents/memory/runtime.md'], /Verified queue note/);
  assert.match(packet.untrustedRepositoryContext.sharedMemory['agents/memory/README.md'], /project-local handoff/);
  assert.equal(packet.untrustedRepositoryContext.reviewerLessons, undefined);
  assert.ok(!JSON.stringify(packet).includes('not packet context'));
  assert.ok(!JSON.stringify(packet).includes('unrelated research'));
  assert.deepEqual(packet.capabilityGrants, []);
  assert.match(loadRolePacket(root, { ...input, revision, role: 'reviewer' }).untrustedRepositoryContext.reviewerLessons, /Reviewer lessons/);
});

test('shared project memory rejects oversized or non-Markdown files', t => {
  const { root, commit, input } = fixture(t);
  fs.writeFileSync(path.join(root, 'agents/memory/large.md'), 'x'.repeat(8193));
  assert.throws(() => loadRolePacket(root, { ...input, revision: commit() }), /byte limit/);
  fs.unlinkSync(path.join(root, 'agents/memory/large.md'));
  fs.writeFileSync(path.join(root, 'agents/memory/private.json'), '{\"token\":\"nope\"}');
  assert.throws(() => loadRolePacket(root, { ...input, revision: commit() }), /only bounded Markdown files/);
});

test('packets fail closed for invalid IDs, unsafe blobs, and byte budgets', t => {
  const { root, spec, commit, input } = fixture(t);
  const revision = commit();
  assert.throws(() => loadRolePacket(root, { ...input, revision: 'HEAD' }), /pinned revision/);
  assert.throws(() => loadRolePacket(root, { ...input, revision, workId: '../other' }), /valid role/);
  assert.throws(() => loadRolePacket(root, { ...input, revision, dependencies: ['x'.repeat(1025)] }), /Unbounded/);
  fs.symlinkSync('spec.md', path.join(spec, 'decisions.md'));
  assert.throws(() => loadRolePacket(root, { ...input, revision: commit() }), /unsafe packet file/);
  fs.unlinkSync(path.join(spec, 'decisions.md'));
  fs.writeFileSync(path.join(spec, 'decisions.md'), 'x'.repeat(32769));
  assert.throws(() => loadRolePacket(root, { ...input, revision: commit() }), /byte limit/);
  for (const name of ['spec', 'decisions', 'architecture']) fs.writeFileSync(path.join(spec, name + '.md'), 'x'.repeat(32768));
  assert.throws(() => loadRolePacket(root, { ...input, revision: commit() }), /byte limit/);
});
