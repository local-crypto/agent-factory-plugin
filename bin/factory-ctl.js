#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const SCRIPT_DIR = path.resolve(__dirname);
const TEMPLATES_DIR = path.join(SCRIPT_DIR, '..', 'templates', 'project');
const PROJECTS_REGISTRY = path.join(SCRIPT_DIR, '..', 'projects.json');

// Worker session tracking
const WORKER_STATE_FILE = path.join(SCRIPT_DIR, 'worker-state.json');
const WORKER_TIMEOUT_SECONDS = 240;

function log(msg, color = 'reset') {
  console.log(`[${color}]${msg}${'\x1b[0m'}`);
}

function getProjectDir(name, dir) {
  const baseDir = dir || path.resolve(__dirname, "..", "..", "..", "..");
  return path.resolve(baseDir, name);
}

function readProjectsRegistry() {
  try {
    if (fs.existsSync(PROJECTS_REGISTRY)) {
      return JSON.parse(fs.readFileSync(PROJECTS_REGISTRY, 'utf8'));
    }
  } catch (e) {
    console.error('Error reading projects registry:', e);
  }
  return {};
}

function writeProjectsRegistry(projects) {
  try {
    fs.writeFileSync(PROJECTS_REGISTRY, JSON.stringify(projects, null, 2));
    return true;
  } catch (e) {
    console.error('Error writing projects registry:', e);
    return false;
  }
}

function isProjectBound(topicKey) {
  const registry = readProjectsRegistry();
  return !!registry[topicKey];
}

function getProjectDirFromTopic(topicKey) {
  const registry = readProjectsRegistry();
  const projectInfo = registry[topicKey];
  if (projectInfo && projectInfo.project_dir) {
    return projectInfo.project_dir;
  }
  return null;
}

function inferProjectSlug(topicKey) {
  const slug = topicKey.replace(/:/g, '_').toLowerCase();
  return slug.replace(/[_-]+/g, '-').replace(/^-|-$|__|--/g, '');
}

function getStateFile(projectDir) {
  return path.join(projectDir, '.factory', 'state.json');
}

function readState(projectDir) {
  const statePath = getStateFile(projectDir);
  try {
    if (fs.existsSync(statePath)) {
      return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    }
  } catch (e) {
    log(`Error reading state: ${e.message}`);
  }
  return null;
}

function cmdInit(args) {
  const [name, ...opts] = args;
  if (!name) {
    log('Usage: factory-ctl init <project-name> [--dir <base-dir>]');
    return;
  }

  let dir = null;
  for (let i = 0; i < opts.length; i++) {
    const opt = opts[i];
    if (opt === '--dir' || opt === '--dir=' || opt === '-d' || opt === '-d=') {
      const val = opts[i + 1] || '';
      if (val) dir = val;
    }
  }

  const projectDir = getProjectDir(name, dir);
  
  const initTopicKey = `test-topic:${name}`;
  if (isProjectBound(initTopicKey)) {
    log(`Project already bound via topic: ${initTopicKey}`);
    const registry = readProjectsRegistry();
    const boundProject = registry[initTopicKey];
    log(`Bound project: ${boundProject.project_name}`);
    log(`Project dir: ${boundProject.project_dir}`);
    return;
  }
  
  try {
    if (!fs.existsSync(projectDir)) {
      fs.mkdirSync(projectDir, { recursive: true });
      log(`Created: ${projectDir}`);
    }
  } catch (err) {
    log(`Error creating dir: ${err.message}`);
    return;
  }

  const templatesDir = path.join(projectDir, '.factory');
  if (!fs.existsSync(templatesDir)) {
    fs.mkdirSync(templatesDir, { recursive: true });
    log(`Created: ${templatesDir}`);
  }

  const templatePaths = [
    'PROJECT.md',
    'spec.md',
    'plan.md',
    'deploy.md',
    'state.json'
  ];

  for (let i = 0; i < templatePaths.length; i++) {
    const template = templatePaths[i];
    if (template === 'state.json') continue; // Runtime state is generated, not copied from the schema.
    const rel = i === 0 ? template : path.join('.factory', template);
    const srcPath = path.join(TEMPLATES_DIR, rel);
    const dst = path.join(projectDir, rel);
    if (fs.existsSync(dst)) continue;
    
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, dst);
      log(`Copied: ${template}`);
    } else {
      log(`Warning: ${template} not found`);
    }
  }

  let lastCommit = '';
  try {
    execSync('git init', { cwd: projectDir, stdio: 'ignore' });
    log(`Initialized git: ${projectDir}`);
    
    const user = execSync('git config --global user.name').toString().trim();
    const email = execSync('git config --global user.email').toString().trim();
    if (!user || !email) {
      execSync('git config --global user.name "Akarsh Rana"');
      execSync('git config --global user.email "akarsh@local.dev"');
    }
    
    execSync('git add .', { cwd: projectDir, stdio: 'ignore' });
    execSync(`git commit -m "Initial commit: ${name}"`, { cwd: projectDir, stdio: 'ignore' });
    log(`Committed: ${projectDir}`);
    
    lastCommit = execSync('git rev-parse HEAD', { cwd: projectDir }).toString().trim();
  } catch (err) {
    log(`Git error: ${err.message}`);
    return;
  }

  const initialState = {
    project_name: name,
    projectDir: projectDir,
    phase: 'ideation',
    active_task_id: null,
    attempt_count: 0,
    max_attempts: 3,
    active_mcps: [],
    last_test_summary: '',
    last_commit: lastCommit || '',
    topic_key: initTopicKey
  };
  
  writeState(initialState);
  log(`State file: .factory/state.json`);

  const memoryDir = path.join(process.cwd(), 'project_memories');
  if (fs.existsSync(memoryDir)) {
    const memoryFile = path.join(memoryDir, `${name}.json`);
    try {
      const memoryContent = {
        project: name,
        dir: projectDir,
        phase: 'ideation',
        timestamp: new Date().toISOString(),
        version: '2.0',
        topic_key: initTopicKey
      };
      fs.writeFileSync(memoryFile, JSON.stringify(memoryContent, null, 2));
      log(`Memory: ${memoryFile}`);
    } catch (err) {
      log(`Memory error: ${err.message}`);
    }
  }

  log('Project initialized!');
  log(`Location: ${projectDir}`);
  
  const registry = readProjectsRegistry();
  registry[initTopicKey] = {
    project_name: name,
    project_dir: projectDir,
    memory_namespace: `${name}-memory`
  };
  writeProjectsRegistry(registry);
  log(`Bound topic: ${initTopicKey} -> ${name}`);
  log(`Registry updated: ${PROJECTS_REGISTRY}`);
}

function writeState(state) {
  const statePath = getStateFile(state.projectDir);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function readWorkerState() {
  try {
    if (fs.existsSync(WORKER_STATE_FILE)) {
      return JSON.parse(fs.readFileSync(WORKER_STATE_FILE, 'utf8'));
    }
  } catch (e) {
    log(`Error reading worker state: ${e.message}`);
  }
  return {};
}

function writeWorkerState(state) {
  fs.writeFileSync(WORKER_STATE_FILE, JSON.stringify(state, null, 2));
}

function getWorkerState(projectDir) {
  const state = readWorkerState();
  return state[projectDir] || null;
}

function setWorkerState(projectDir, role, sessionKey) {
  const state = readWorkerState();
  state[projectDir] = {
    active_role: role,
    active_session_key: sessionKey,
    worker_started_at: new Date().toISOString(),
    last_updated: new Date().toISOString()
  };
  writeWorkerState(state);
}

function clearWorkerState(projectDir) {
  const state = readWorkerState();
  if (state[projectDir]) {
    delete state[projectDir];
    writeWorkerState(state);
    log(`Worker state cleared for ${projectDir}`);
  }
}

function cmdStatus(args) {
  if (args.length === 0) {
    log('Usage: factory-ctl status <project-dir>');
    return;
  }

  const projectDir = args[0];
  const state = readState(projectDir);

  if (!state) {
    log(`No state in ${projectDir}`);
    log('Run: factory-ctl init <project-name>');
    return;
  }

  // Get worker session info
  const workerState = getWorkerState(projectDir);
  const elapsed = workerState ? calculateElapsed(workerState) : null;

  const validPhases = ['ideation', 'spec_review', 'building', 'testing', 'deploying', 'done', 'blocked'];
  if (!validPhases.includes(state.phase)) {
    log(`Invalid phase: ${state.phase}`);
    return;
  }

  log('=== Status ===');
  log(`Project: ${state.project_name}`);
  log(`Phase: ${state.phase}`);
  if (state.active_task_id) log(`Task: ${state.active_task_id}`);
  else log(`Task: None`);
  log(`Attempts: ${state.attempt_count}/${state.max_attempts}`);
  if (state.last_test_summary) log(`Test: ${state.last_test_summary}`);
  if (state.last_commit) log(`Commit: ${state.last_commit}`);
  if (state.topic_key) log(`Topic: ${state.topic_key}`);
  
  // Worker session info
  if (workerState) {
    log(`\nWorker Session:`);
    log(`  Active Role: ${workerState.active_role}`);
    log(`  Session Key: ${workerState.active_session_key || 'none'}`);
    log(`  Started: ${workerState.worker_started_at}`);
    log(`  Runtime: ${elapsed}`);
  } else {
    log(`\nWorker Session: None`);
  }
}

function cmdResolveTopic(args) {
  if (args.length === 0) {
    log('Usage: factory-ctl resolve-topic <topic-key>');
    return;
  }

  const topicKey = args[0];
  
  if (isProjectBound(topicKey)) {
    const registry = readProjectsRegistry();
    const projectInfo = registry[topicKey];
    
    log('=== Topic Resolved ===');
    log(`Topic: ${topicKey}`);
    log(`Project: ${projectInfo.project_name}`);
    log(`Project Dir: ${projectInfo.project_dir}`);
    log(`Memory Namespace: ${projectInfo.memory_namespace}`);
    log(`Phase: ${projectInfo.phase || 'ideation'}`);
    log(`Active Task: ${projectInfo.active_task_id || 'none'}`);
    log(`Next Playbook: ${getNextPlaybook(projectInfo.phase)}`);
    log('=== End Resolution ===');
    return;
  }
  
  const inferredSlug = inferProjectSlug(topicKey);
  log(`No direct match for ${topicKey}`);
  log(`Inferring project slug: ${inferredSlug}`);
  
  const registry = readProjectsRegistry();
  for (const [key, info] of Object.entries(registry)) {
    if (info.project_name.toLowerCase().includes(inferredSlug.toLowerCase())) {
      log(`Found matching project: ${key} -> ${info.project_name}`);
      log(`Project Dir: ${info.project_dir}`);
      log(`Phase: ${info.phase || 'ideation'}`);
      log(`Active Task: ${info.active_task_id || 'none'}`);
      log(`Next Playbook: ${getNextPlaybook(info.phase)}`);
      return;
    }
  }
  
  log('No matching project found.');
  log('Run: factory-ctl bind-topic <topic-key> <project-name>');
}

function cmdBindTopic(args) {
  if (args.length < 2) {
    log('Usage: factory-ctl bind-topic <topic-key> <project-name> [--dir <base-dir>]');
    return;
  }

  const topicKey = args[0];
  const projectName = args[1];
  let dir = null;
  
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--dir' || args[i] === '--dir=') {
      dir = args[i + 1];
      break;
    }
  }
  
  const projectDir = getProjectDir(projectName, dir);
  
  // Initialize worker state
  const initialState = {
    active_role: null,
    active_session_key: null,
    worker_started_at: null
  };
  setWorkerState(projectDir, 'idle', initialState.active_session_key);
  
  if (fs.existsSync(projectDir)) {
    if (!fs.existsSync(path.join(projectDir, '.factory', 'state.json'))) {
      log(`Project directory exists but not initialized.`);
      log(`Run: factory-ctl init ${projectName}`);
      return;
    }
  }
  
  if (!fs.existsSync(projectDir)) {
    log(`Creating project directory: ${projectDir}`);
    fs.mkdirSync(projectDir, { recursive: true });
  }
  
  const factoryDir = path.join(projectDir, '.factory');
  if (!fs.existsSync(factoryDir)) {
    fs.mkdirSync(factoryDir, { recursive: true });
  }
  
  const templatePaths = [
    'PROJECT.md',
    'spec.md',
    'plan.md',
    'deploy.md',
    'state.json'
  ];
  
  for (const template of templatePaths) {
    const templatePath = path.join(factoryDir, template);
    const content = template === 'spec.md' || template === 'plan.md' || template === 'deploy.md'
      ? JSON.stringify({}, null, 2)
      : '';
    fs.writeFileSync(templatePath, content);
    log(`Created: ${template}`);
  }
  
  try {
    execSync('git init', { cwd: projectDir, stdio: 'ignore' });
    log(`Initialized git: ${projectDir}`);
    
    const user = execSync('git config --global user.name').toString().trim();
    const email = execSync('git config --global user.email').toString().trim();
    if (!user || !email) {
      execSync('git config --global user.name "Akarsh Rana"');
      execSync('git config --global user.email "akarsh@local.dev"');
    }
    
    execSync('git add .', { cwd: projectDir, stdio: 'ignore' });
    execSync(`git commit -m "Initial commit: ${projectName}"`, { cwd: projectDir, stdio: 'ignore' });
    log(`Committed: ${projectDir}`);
  } catch (err) {
    log(`Git error: ${err.message}`);
    return;
  }
  
  const registry = readProjectsRegistry();
  const namespace = projectName.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase() + '-memory';
  registry[topicKey] = {
    project_name: projectName,
    project_dir: projectDir,
    memory_namespace: namespace
  };
  
  try {
    fs.writeFileSync(PROJECTS_REGISTRY, JSON.stringify(registry, null, 2));
    log(`Bound topic: ${topicKey} -> ${projectName}`);
    log(`Registry updated: ${PROJECTS_REGISTRY}`);
  } catch (e) {
    log(`Error updating registry: ${e.message}`);
    return;
  }
  
  const state = {
    project_name: projectName,
    projectDir: projectDir,
    phase: 'ideation',
    active_task_id: null,
    attempt_count: 0,
    max_attempts: 3,
    active_mcps: [],
    last_test_summary: '',
    last_commit: execSync('git rev-parse HEAD', { cwd: projectDir }).toString().trim(),
    topic_key: topicKey
  };
  
  const statePath = path.join(projectDir, '.factory', 'state.json');
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  log(`State file: ${statePath}`);
  
  log('Topic bound successfully!');
}

function cmdSetPhase(args) {
  if (args.length < 2) {
    log('Usage: factory-ctl set-phase <project-dir> <phase>');
    return;
  }

  let projectDir = null;
  let phase = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--dir=' || arg === '-d' || arg === '-d=') {
      projectDir = args[i + 1] || '';
    } else if (!['--dir', '-d'].includes(arg)) {
      if (projectDir === null) projectDir = arg;
      else phase = arg;
    }
  }

  if (!projectDir || !phase) {
    log('Usage: factory-ctl set-phase <project-dir> <phase>');
    return;
  }

  const state = readState(projectDir);
  if (!state) {
    log(`No state in ${projectDir}`);
    return;
  }

  const validPhases = ['ideation', 'spec_review', 'building', 'testing', 'deploying', 'done', 'blocked'];
  if (!validPhases.includes(phase)) {
    log(`Invalid phase: ${phase}`);
    return;
  }

  state.phase = phase;
  
  // Clear worker session when phase changes (e.g., from building to testing)
  if (phase !== 'building' && phase !== 'testing') {
    clearWorkerState(projectDir);
  }

  if (state.topic_key) {
    const registry = readProjectsRegistry();
    const topicKey = state.topic_key;
    if (registry[topicKey]) {
      registry[topicKey].phase = phase;
      writeProjectsRegistry(registry);
    }
  }

  writeState(state);
  log(`Phase: ${phase}`);
}

function cmdRecordAttempt(args) {
  if (args.length < 2) {
    log('Usage: factory-ctl record-attempt <project-dir> <pass|fail> "<summary>"');
    return;
  }

  const [projectDir, result, ...summaryParts] = args;
  const resultStr = result.toLowerCase();
  const summary = summaryParts.join(' ');

  const state = readState(projectDir);
  if (!state) {
    log(`No state in ${projectDir}`);
    return;
  }

  if (resultStr === 'pass') {
    state.attempt_count = 0;
    state.phase = 'ideation';
  } else if (resultStr === 'fail') {
    state.attempt_count += 1;
    if (state.attempt_count >= state.max_attempts) {
      state.phase = 'blocked';
      log(`Max attempts reached! Phase: blocked`);
    }
  } else {
    log(`Invalid result: ${resultStr}`);
    return;
  }

  state.last_test_summary = summary;
  writeState(state);
  
  if (state.topic_key) {
    const registry = readProjectsRegistry();
    const topicKey = state.topic_key;
    if (registry[topicKey]) {
      registry[topicKey].phase = state.phase;
      registry[topicKey].attempt_count = state.attempt_count;
      registry[topicKey].last_test_summary = state.last_test_summary;
      writeProjectsRegistry(registry);
    }
  }
  
  const phaseColors = {
    'ideation': 'blue',
    'spec_review': 'yellow',
    'building': 'green',
    'testing': 'green',
    'deploying': 'orange',
    'done': 'green',
    'blocked': 'red'
  };
  
  log(`Attempt ${state.attempt_count}/${state.max_attempts} ${resultStr}`);
  log(`Phase: ${state.phase} [${phaseColors[state.phase]}]`);
  if (summary) log(`Summary: ${summary}`);
}

function cmdCheckpoint(args) {
  if (args.length < 1) {
    log('Usage: factory-ctl checkpoint <project-dir>');
    return;
  }

  const projectDir = args[0];
  const state = readState(projectDir);
  if (!state) {
    log(`No state in ${projectDir}`);
    return;
  }

  const files = fs.readdirSync(projectDir);
  const touched = files.filter(f => f.startsWith('.') || f.includes('node_modules') || f.includes('.git'));
  const phase = state.phase;
  const activeTask = state.active_task_id || 'none';
  const nextStep = getNextStep(phase, activeTask);

  const checkpoint = {
    phase,
    active_task_id: activeTask,
    next_step: nextStep,
    touched_files: touched.slice(0, 20),
    notes: 'Checkpoint saved for context recovery',
    timestamp: new Date().toISOString()
  };

  if (!state.projectDir) {
    state.projectDir = projectDir;
  }
  state.checkpoint = checkpoint;
  writeState(state);
  log(`Checkpoint saved at ${projectDir}/.factory/state.json`);
  log(JSON.stringify(checkpoint, null, 2));
}

function cmdHandoff(args) {
  if (args.length < 1) {
    log('Usage: factory-ctl handoff <project-dir>');
    return;
  }

  const projectDir = args[0];
  const state = readState(projectDir);
  if (!state) {
    log(`No state in ${projectDir}`);
    return;
  }

  if (!state.projectDir) {
    state.projectDir = projectDir;
  }
  
  const checkpoint = state;
  const phase = checkpoint.phase || 'unknown';
  const activeTask = checkpoint.active_task_id || 'none';
  const nextStep = getNextStep(phase, activeTask);
  const attemptCount = checkpoint.attempt_count || 0;
  const maxAttempts = checkpoint.max_attempts || 1;
  const lastTest = checkpoint.last_test_summary || '';
  const lastCommit = checkpoint.last_commit || '';
  const checkpointTimestamp = state.checkpoint?.timestamp || new Date().toISOString();
  const topicKey = state.topic_key || 'none';
  
  // Get worker session info
  const workerState = getWorkerState(projectDir);
  if (workerState) {
    const elapsed = calculateElapsed(workerState);
    log(`\nWorker Session: ${workerState.active_role} (${elapsed})`);
  }

  log('=== HANDOFF BRIEF ===');
  log(`Phase: ${phase}`);
  log(`Active Task: ${activeTask}`);
  log(`Next Step: ${nextStep}`);
  log(`Attempts: ${attemptCount}/${maxAttempts}`);
  if (lastTest) log(`Last Test: ${lastTest}`);
  if (lastCommit) log(`Last Commit: ${lastCommit}`);
  if (topicKey) log(`Topic: ${topicKey}`);
  log(`Timestamp: ${checkpointTimestamp}`);
  log('=== END HANDOFF ===');
}

function getNextStep(phase, activeTask) {
  const steps = {
    'ideation': 'Review and refine project idea',
    'spec_review': 'Begin implementation',
    'building': 'Complete current task',
    'testing': 'Run tests from PROJECT.md',
    'deploying': 'Execute deploy script',
    'done': 'Project complete',
    'blocked': 'Analyze failure, fix issue, retry'
  };
  return steps[phase] || 'Unknown';
}

function getNextPlaybook(phase) {
  const playbooks = {
    'ideation': 'spec-architect',
    'spec_review': 'spec-architect',
    'building': 'builder',
    'testing': 'tester',
    'deploying': 'deployer',
    'done': 'done',
    'blocked': 'spec-architect'
  };
  return playbooks[phase] || 'unknown';
}

function cmdAttachWorker(args) {
  if (args.length < 3) {
    log('Usage: factory-ctl attach-worker <project-dir> <role> <session-key>');
    return;
  }

  const [projectDir, role, sessionKey] = args;
  setWorkerState(projectDir, role, sessionKey);
  log(`Worker attached: ${projectDir}`);
  log(`  Role: ${role}`);
  log(`  Session Key: ${sessionKey}`);
  log(`  Started: ${new Date().toISOString()}`);
}

function cmdClearWorker(args) {
  if (args.length < 1) {
    log('Usage: factory-ctl clear-worker <project-dir>');
    return;
  }

  const projectDir = args[0];
  clearWorkerState(projectDir);
  log(`Worker cleared: ${projectDir}`);
}

function calculateElapsed(workerState) {
  const started = new Date(workerState.worker_started_at);
  const now = new Date();
  const diff = now - started;
  const hours = Math.floor(diff / (1000 * 60 * 60));
  const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
  const seconds = Math.floor((diff % (1000 * 60)) / 1000);
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function cmdHelp(args) {
  log('factory-ctl v2.2.0 - Topic Routing + Worker Sessions Enabled');
  log('');
  log('Commands:');
  log('  init <name> [--dir <dir>]  Scaffolds project');
  log('  status <dir>               Shows status with worker session info');
  log('  set-phase <dir> <phase>    Updates phase');
  log('  attach-worker <dir> <role> <session-key>  Attach worker session');
  log('  clear-worker <dir>         Clear worker session');
  log('  record-attempt <dir> <r>   Records attempt');
  log('  checkpoint <dir>           Save checkpoint');
  log('  handoff <dir>              Print recovery brief');
  log('  bind-topic <key> <name>    Bind Telegram topic to project');
  log('  resolve-topic <key>        Resolve topic to project');
  log('  help                       This help');
}

function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command) {
    cmdHelp([]);
    return;
  }

  switch (command) {
    case 'init':
      cmdInit(args.slice(1));
      break;
    case 'status':
      cmdStatus(args.slice(1));
      break;
    case 'set-phase':
      cmdSetPhase(args.slice(1));
      break;
    case 'attach-worker':
      cmdAttachWorker(args.slice(1));
      break;
    case 'clear-worker':
      cmdClearWorker(args.slice(1));
      break;
    case 'record-attempt':
      cmdRecordAttempt(args.slice(1));
      break;
    case 'checkpoint':
      cmdCheckpoint(args.slice(1));
      break;
    case 'handoff':
      cmdHandoff(args.slice(1));
      break;
    case 'bind-topic':
      cmdBindTopic(args.slice(1));
      break;
    case 'resolve-topic':
      cmdResolveTopic(args.slice(1));
      break;
    case 'help':
    case '--help':
    case '-h':
      cmdHelp(args);
      break;
    default:
      log(`Unknown: ${command}`);
      cmdHelp([]);
  }
}

main();
