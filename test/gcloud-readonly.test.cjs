'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { commandForTool, dispatch, TOOLS } = require('../lib/gcloud-readonly.cjs');

test('read-only gcloud tool catalogue exposes only bounded inventory tools', () => {
  assert.deepEqual(TOOLS.map(tool => tool.name), [
    'gcloud_list_projects', 'gcloud_get_project', 'gcloud_list_enabled_services',
    'gcloud_list_compute_instances', 'gcloud_list_cloud_run_services',
    'gcloud_list_gke_clusters', 'gcloud_list_storage_buckets',
  ]);
  assert.equal(commandForTool('gcloud_list_compute_instances', { projectId: 'demo-proj-123' }).includes('--limit=200'), true);
  assert.throws(() => commandForTool('gcloud_create_project', { projectId: 'demo-proj-123' }), /allowlist/);
});

test('rejects command injection and unexpected arguments before executing gcloud', async () => {
  assert.throws(() => commandForTool('gcloud_get_project', { projectId: 'ok; touch /tmp/pwned' }), /valid Google Cloud project ID/);
  assert.throws(() => commandForTool('gcloud_list_projects', { projectId: 'demo-proj-123' }), /accepts no arguments/);
  let called = false;
  const result = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gcloud_create_project', arguments: {} } }, { execFile: () => { called = true; } });
  assert.equal(called, false);
  assert.equal(result.result.isError, true);
});

test('passes fixed argv without a shell and returns structured JSON', async () => {
  let observed;
  const result = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gcloud_list_cloud_run_services', arguments: { projectId: 'demo-proj-123', region: 'us-central1' } } }, {
    bin: '/fake/gcloud',
    execFile: (bin, args, options, callback) => { observed = { bin, args, options }; callback(null, '[{"name":"demo"}]', ''); },
  });
  assert.equal(observed.bin, '/fake/gcloud');
  assert.deepEqual(observed.args, ['--quiet', 'run', 'services', 'list', '--project=demo-proj-123', '--region=us-central1', '--limit=200', '--format=json']);
  assert.equal(observed.options.shell, undefined);
  assert.equal(Object.hasOwn(observed.options.env, 'AWS_SECRET_ACCESS_KEY'), false);
  assert.equal(observed.options.env.CLOUDSDK_CORE_DISABLE_PROMPTS, '1');
  assert.equal(result.result.isError, undefined);
  assert.equal(result.result.content[0].text, '[{"name":"demo"}]');
});

test('surfaces missing-credentials failures as bounded MCP tool errors', async () => {
  const result = await dispatch({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gcloud_list_projects', arguments: {} } }, {
    execFile: (_bin, _args, _options, callback) => callback(Object.assign(new Error('gcloud exit'), { code: 1 }), '', 'You do not currently have an active account selected. Run gcloud auth login.'),
  });
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /active account selected/);
});

test('rejects oversized and invalid gcloud JSON output', async () => {
  const call = input => dispatch({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gcloud_list_projects', arguments: {} } }, {
    execFile: (_bin, _args, _options, callback) => callback(null, input, ''),
  });
  const oversized = await call(' '.repeat(1024 * 1024 + 1));
  assert.equal(oversized.result.isError, true);
  assert.match(oversized.result.content[0].text, /1 MiB safety limit/);
  const invalid = await call('not-json');
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0].text, /invalid JSON/);
});

test('returns an MCP method error for unsupported protocol methods', async () => {
  const result = await dispatch({ jsonrpc: '2.0', id: 'bad', method: 'resources/read' });
  assert.deepEqual(result.error, { code: -32601, message: 'Method not found' });
});
