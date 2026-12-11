'use strict';

const { execFile } = require('node:child_process');

const MAX_OUTPUT_BYTES = 1024 * 1024;
const TIMEOUT_MS = 60_000;
const TOOLS = [
  { name: 'gcloud_list_projects', description: 'List up to 200 Google Cloud projects visible to the configured gcloud identity.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'gcloud_get_project', description: 'Read metadata for one Google Cloud project.', inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Google Cloud project ID.' } }, required: ['projectId'], additionalProperties: false } },
  { name: 'gcloud_list_enabled_services', description: 'List enabled APIs for one project (up to 200).', inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'], additionalProperties: false } },
  { name: 'gcloud_list_compute_instances', description: 'List up to 200 Compute Engine instances in one project.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'], additionalProperties: false } },
  { name: 'gcloud_list_cloud_run_services', description: 'List up to 200 Cloud Run services in one project and region.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, region: { type: 'string' } }, required: ['projectId', 'region'], additionalProperties: false } },
  { name: 'gcloud_list_gke_clusters', description: 'List up to 200 GKE clusters in one project.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'], additionalProperties: false } },
  { name: 'gcloud_list_storage_buckets', description: 'List up to 200 Cloud Storage buckets in one project.', inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'], additionalProperties: false } },
];

const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const REGION = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

function requireProjectId(value) {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) throw new Error('projectId must be a valid Google Cloud project ID');
  return value;
}

function requireRegion(value) {
  if (typeof value !== 'string' || !REGION.test(value)) throw new Error('region must be a valid Google Cloud region');
  return value;
}

function commandForTool(name, args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('tool arguments must be an object');
  switch (name) {
    case 'gcloud_list_projects':
      if (Object.keys(args).length) throw new Error('gcloud_list_projects accepts no arguments');
      return ['projects', 'list', '--limit=200', '--format=json'];
    case 'gcloud_get_project':
      return ['projects', 'describe', requireProjectId(args.projectId), '--format=json'];
    case 'gcloud_list_enabled_services':
      return ['services', 'list', '--enabled', '--project=' + requireProjectId(args.projectId), '--limit=200', '--format=json'];
    case 'gcloud_list_compute_instances':
      return ['compute', 'instances', 'list', '--project=' + requireProjectId(args.projectId), '--limit=200', '--format=json'];
    case 'gcloud_list_cloud_run_services':
      return ['run', 'services', 'list', '--project=' + requireProjectId(args.projectId), '--region=' + requireRegion(args.region), '--limit=200', '--format=json'];
    case 'gcloud_list_gke_clusters':
      return ['container', 'clusters', 'list', '--project=' + requireProjectId(args.projectId), '--limit=200', '--format=json'];
    case 'gcloud_list_storage_buckets':
      return ['storage', 'buckets', 'list', '--project=' + requireProjectId(args.projectId), '--limit=200', '--format=json'];
    default:
      throw new Error('tool is not in the read-only gcloud allowlist');
  }
}

function authError(result) {
  const text = String(result.stderr || result.stdout || result.error?.message || 'gcloud command failed').trim();
  return text.slice(0, 4000);
}

function runGcloud(name, args, options = {}) {
  const argv = commandForTool(name, args);
  const bin = options.bin || process.env.GCLOUD_BIN || '/home/openclaw/.local/bin/gcloud';
  const env = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'CLOUDSDK_CONFIG', 'CLOUDSDK_ACTIVE_CONFIG_NAME', 'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_CORE_PROJECT', 'CLOUDSDK_CORE_ACCOUNT', 'CLOUDSDK_PYTHON', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key];
  }
  env.CLOUDSDK_CORE_DISABLE_PROMPTS = '1';
  return new Promise(resolve => {
    (options.execFile || execFile)(bin, ['--quiet', ...argv], { env, timeout: options.timeoutMs || TIMEOUT_MS, maxBuffer: options.maxBuffer || MAX_OUTPUT_BYTES, windowsHide: true }, (error, stdout, stderr) => {
      if (error) return resolve({ isError: true, content: [{ type: 'text', text: authError({ error, stdout, stderr }) }] });
      const out = String(stdout || '');
      if (Buffer.byteLength(out) > MAX_OUTPUT_BYTES) return resolve({ isError: true, content: [{ type: 'text', text: 'gcloud response exceeded the 1 MiB safety limit' }] });
      try {
        const value = JSON.parse(out);
        resolve({ content: [{ type: 'text', text: JSON.stringify(value) }] });
      } catch {
        resolve({ isError: true, content: [{ type: 'text', text: 'gcloud returned invalid JSON' }] });
      }
    });
  });
}

function response(id, result) { return { jsonrpc: '2.0', id, result }; }
function errorResponse(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

async function dispatch(message, options = {}) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return message?.id === undefined ? null : errorResponse(message.id, -32600, 'Invalid JSON-RPC request');
  if (message.id === undefined) return null;
  if (message.method === 'initialize') {
    const version = message.params?.protocolVersion || '2025-03-26';
    return response(message.id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'gcloud-readonly', version: '1.0.0' } });
  }
  if (message.method === 'ping') return response(message.id, {});
  if (message.method === 'tools/list') return response(message.id, { tools: TOOLS });
  if (message.method === 'tools/call') {
    const params = message.params || {};
    if (!TOOLS.some(tool => tool.name === params.name)) return response(message.id, { isError: true, content: [{ type: 'text', text: 'tool is not in the read-only gcloud allowlist' }] });
    try {
      return response(message.id, await runGcloud(params.name, params.arguments || {}, options));
    } catch (error) {
      return response(message.id, { isError: true, content: [{ type: 'text', text: String(error.message || error).slice(0, 1000) }] });
    }
  }
  return errorResponse(message.id, -32601, 'Method not found');
}

function startStdioServer({ input = process.stdin, output = process.stdout, options = {} } = {}) {
  let buffer = '';
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_OUTPUT_BYTES) { buffer = ''; return; }
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); }
      catch { output.write(JSON.stringify(errorResponse(null, -32700, 'Parse error')) + '\n'); continue; }
      void dispatch(message, options).then(result => {
        if (result) output.write(JSON.stringify(result) + '\n');
      }, () => {
        if (message.id !== undefined) output.write(JSON.stringify(errorResponse(message.id, -32603, 'Internal error')) + '\n');
      });
    }
  });
}

module.exports = { MAX_OUTPUT_BYTES, TIMEOUT_MS, TOOLS, commandForTool, runGcloud, dispatch, startStdioServer };
