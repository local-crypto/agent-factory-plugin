import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runGatewayTask } from '../lib/model-worker.js';

function git(cwd, ...args) {
  return execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=Factory Test', '-c', 'user.email=factory-test@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('regression: unsafe model paths are refused and the worker recovers within the same task', async t => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-model-worker-'));
  const outside = path.join(path.dirname(checkout), 'factory-outside-secret-' + path.basename(checkout));
  t.after(() => { fs.rmSync(checkout, { recursive: true, force: true }); fs.rmSync(outside, { force: true }); });
  fs.writeFileSync(path.join(checkout, 'AGENTS.md'), 'Verified fixture note for bounded worker context.');
  fs.writeFileSync(outside, 'must never be read');
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'add', 'AGENTS.md');
  git(checkout, 'commit', '-q', '-m', 'fixture');

  let calls = 0;
  const result = await runGatewayTask({
    checkout,
    context: { role: 'builder', workId: 'W1', taskId: 'T1' },
    prompt: 'Read the project guide.',
    complete: async request => {
      calls += 1;
      const history = request.messages[0].content;
      if (calls === 1) return { text: JSON.stringify({ action: 'read', path: '.' }), usage: { totalTokens: 1 } };
      if (calls === 2) {
        assert.match(history, /Action failed safely: Unsafe checkout path/);
        return { text: JSON.stringify({ action: 'read', path: '../' + path.basename(outside) }), usage: { totalTokens: 1 } };
      }
      if (calls === 3) {
        assert.match(history, /Action failed safely: Unsafe checkout path/);
        assert.doesNotMatch(history, /must never be read/);
        return { text: JSON.stringify({ action: 'read', path: './AGENTS.md' }), usage: { totalTokens: 1 } };
      }
      if (calls === 4) {
        assert.match(history, /Verified fixture note for bounded worker context/);
        return { text: JSON.stringify({ action: 'finish', ok: true, summary: 'Recovered after invalid paths.' }), usage: { totalTokens: 1 } };
      }
      throw new Error('Unexpected additional model call');
    },
  });
  assert.equal(result.kind, 'finish');
  assert.equal(result.ok, true);
  assert.equal(calls, 4);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'must never be read');
});

test('regression: malformed checkpoint at the token cap still produces a resumable rotation', async t => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-checkpoint-worker-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  fs.writeFileSync(path.join(checkout, 'AGENTS.md'), 'Fixture.');
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'add', 'AGENTS.md');
  git(checkout, 'commit', '-q', '-m', 'fixture');
  const base = git(checkout, 'rev-parse', 'HEAD');

  let calls = 0;
  const result = await runGatewayTask({
    checkout,
    context: { role: 'researcher', workId: 'W1', taskId: 'T2' },
    prompt: 'Research the project.',
    complete: async request => {
      calls += 1;
      if (calls === 1) return { text: JSON.stringify({ action: 'read', path: 'AGENTS.md' }), usage: { totalTokens: 40000 } };
      assert.match(request.messages[0].content, /Stop tool use\. Return compact checkpoint JSON only/);
      return { text: JSON.stringify({ action: 'finish', ok: true, summary: 'No checkpoint was provided.' }), usage: { totalTokens: 1 } };
    },
  });

  assert.equal(result.kind, 'rotate');
  assert.match(result.checkpoint.nextAction, /No valid model checkpoint was returned/);
  assert.equal(result.checkpoint.artifactCommit, base);
  assert.equal(result.checkpoint.sessionTokens, 0);
  assert.equal(calls, 2);
});

test('regression: failed or non-builder workers cannot attach implementation follow-ups', async t => {
  for (const { role, ok, expected } of [
    { role: 'builder', ok: false, expected: false },
    { role: 'spec-author', ok: true, expected: false },
    { role: 'builder', ok: true, expected: true },
  ]) {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-followups-worker-'));
    t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
    fs.writeFileSync(path.join(checkout, 'AGENTS.md'), 'Fixture.');
    if (role === 'spec-author') {
      fs.mkdirSync(path.join(checkout, 'agents/specs/W1'), { recursive: true });
      fs.writeFileSync(path.join(checkout, 'agents/specs/W1/tasks.md'), 'Existing tasks.');
      fs.writeFileSync(path.join(checkout, 'agents/specs/W1/architecture.md'), 'Existing architecture.');
    }
    git(checkout, 'init', '-q', '-b', 'main');
    git(checkout, 'add', 'AGENTS.md');
    git(checkout, 'commit', '-q', '-m', 'fixture');
    const result = await runGatewayTask({
      checkout,
      context: { role, workId: 'W1', taskId: 'followup-policy' },
      prompt: 'Complete the task and report any verified follow-ups.',
      complete: async () => ({
        text: JSON.stringify({ action: 'finish', ok, summary: 'Fixture result.', followups: ['Fix the verified issue.'] }),
        usage: { totalTokens: 1 },
      }),
    });
    assert.equal(result.ok, ok);
    assert.equal(result.followups.length > 0, expected);
  }
});

test('regression: research and spec workers cannot finish without their committed deliverables', async t => {
  for (const fixture of [
    { role: 'researcher', workId: 'W1', taskId: 'T1', required: ['agents/specs/W1/research/T1.md'] },
    { role: 'spec-author', workId: 'W2', taskId: 'W2-spec', required: ['agents/specs/W2/tasks.md', 'agents/specs/W2/architecture.md'] },
  ]) {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-required-artifacts-'));
    t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
    fs.writeFileSync(path.join(checkout, 'AGENTS.md'), 'Fixture.');
    if (fixture.role === 'spec-author') {
      fs.mkdirSync(path.join(checkout, 'agents/specs/W2'), { recursive: true });
      fs.writeFileSync(path.join(checkout, 'agents/specs/W2/spec.md'), 'Existing pinned spec.');
    }
    git(checkout, 'init', '-q', '-b', 'main');
    git(checkout, 'add', '.');
    git(checkout, 'commit', '-q', '-m', 'fixture');
    let calls = 0;
    const result = await runGatewayTask({
      checkout,
      context: { role: fixture.role, workId: fixture.workId, taskId: fixture.taskId },
      prompt: 'Complete the role deliverables.',
      complete: async request => {
        calls += 1;
        if (calls === 1) return { text: JSON.stringify({ action: 'finish', ok: true, summary: 'Premature finish.' }), usage: { totalTokens: 1 } };
        assert.match(request.messages[0].content, /Action failed safely: Required project artifact is missing/);
        const rel = fixture.required[calls - 2];
        if (rel) return { text: JSON.stringify({ action: 'write', path: rel, content: 'Verified fixture deliverable with source and acceptance details.' }), usage: { totalTokens: 1 } };
        return { text: JSON.stringify({ action: 'finish', ok: true, summary: 'Required deliverables committed.' }), usage: { totalTokens: 1 } };
      },
    });
    assert.equal(result.kind, 'finish');
    assert.equal(result.ok, true);
    for (const rel of fixture.required) {
      assert.ok(fs.statSync(path.join(checkout, rel)).size > 0);
      assert.equal(git(checkout, 'cat-file', '-e', 'HEAD:' + rel), '');
    }
    assert.equal(calls, fixture.required.length + 2);
  }
});
