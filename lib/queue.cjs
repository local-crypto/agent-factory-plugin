'use strict';

const { DatabaseSync } = require('node:sqlite');
const { dirname, resolve } = require('node:path');
const { mkdirSync } = require('node:fs');
const { createHash } = require('node:crypto');
const MAX_QUEUED_TASKS = 1000;

function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(name + ' must be a nonempty string');
}

// Coordinator supplies verified project IDs, event IDs and revision identities.
// Keep this database (including SQLite sidecars) outside tracked source.
function openQueue(path, { clock = Date.now, leaseMs = 60_000 } = {}) {
  required(path, 'database path');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError('invalid leaseMs');
  path = resolve(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  db.exec(
    'CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, kind TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS intake_receipts (event TEXT PRIMARY KEY REFERENCES events(id), project TEXT NOT NULL, work TEXT NOT NULL, task TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS approvals (project TEXT, work TEXT, revision TEXT NOT NULL, PRIMARY KEY(project,work));' +
    'CREATE TABLE IF NOT EXISTS tasks (' +
    'seq INTEGER PRIMARY KEY, project TEXT NOT NULL, id TEXT NOT NULL, work TEXT NOT NULL, kind TEXT NOT NULL, revision TEXT, ' +
    "payload TEXT NOT NULL, checkpoint TEXT, evidence TEXT, status TEXT NOT NULL DEFAULT 'pending', " +
    'worker TEXT, generation INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, expires INTEGER, UNIQUE(project,id));' +
    "CREATE UNIQUE INDEX IF NOT EXISTS active_project ON tasks(project) WHERE status='active';" +
    'CREATE TABLE IF NOT EXISTS dependencies (task INTEGER REFERENCES tasks(seq), prerequisite INTEGER REFERENCES tasks(seq), PRIMARY KEY(task,prerequisite));'
  );
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args).changes;
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  function event(eventId, kind) {
    required(eventId, 'eventId');
    return !!run('INSERT OR IGNORE INTO events VALUES (?,?)', eventId, kind);
  }
  function task(project, id) {
    const row = get('SELECT * FROM tasks WHERE project=? AND id=?', project, id);
    return row ? { ...row, payload: JSON.parse(row.payload), checkpoint: JSON.parse(row.checkpoint), evidence: JSON.parse(row.evidence) } : null;
  }
  function getIntakeReceipt(eventId, project) {
    const row = get('SELECT work, task AS taskId FROM intake_receipts WHERE event=? AND project=?', eventId, project);
    return row ? { duplicate: true, ...row } : null;
  }
  function mutate(claim, update) {
    return tx(() => {
      const now = clock();
      const row = task(claim.project, claim.id);
      if (!row || row.status !== 'active' || row.worker !== claim.worker || row.generation !== claim.generation || row.expires <= now) {
        throw new Error('stale claim');
      }
      update(row, now);
      return task(row.project, row.id);
    });
  }
  return {
    close: () => db.close(),
    getTask: task,
    getIntakeReceipt,
    intake({ eventId, project, work, intent, tasks }) {
      return tx(() => {
        if (!event(eventId, 'intake')) return (getIntakeReceipt(eventId, project) ?? { duplicate: true });
        required(project, 'project'); required(work, 'work');
        if (!['query', 'research', 'code'].includes(intent) || !Array.isArray(tasks)) throw new TypeError('invalid intake');
        for (const item of tasks) {
          const { id, kind, revision = null, dependsOn = [], payload = null } = item;
          required(id, 'id');
          if (!({ query: [], research: ['research'], code: ['research', 'spec', 'implementation'] })[intent].includes(kind)) {
            throw new Error('task kind not permitted for intent');
          }
          if (kind === 'implementation') required(revision, 'implementation revision');
          if (!Array.isArray(dependsOn)) throw new TypeError('dependsOn must be an array');
          const prerequisites = dependsOn.map(dep => {
            required(dep, 'dependency');
            const prior = get('SELECT seq FROM tasks WHERE project=? AND id=?', project, dep);
            if (!prior) throw new Error('unknown dependency: ' + dep);
            return prior.seq;
          });
          const { lastInsertRowid } = db.prepare('INSERT INTO tasks(project,id,work,kind,revision,payload) VALUES (?,?,?,?,?,?)')
            .run(project, id, work, kind, revision, JSON.stringify(payload));
          for (const prior of prerequisites) run('INSERT INTO dependencies VALUES (?,?)', lastInsertRowid, prior);
        }
        if (!tasks.length) return { duplicate: false };
        const taskId = tasks[0].id;
        run('INSERT INTO intake_receipts VALUES (?,?,?,?)', eventId, project, work, taskId);
        return { duplicate: false, work, taskId };
      });
    },
    approve({ eventId, project, work, revision }) {
      return tx(() => {
        if (!event(eventId, 'approval')) return { duplicate: true };
        required(project, 'project'); required(work, 'work'); required(revision, 'revision');
        if (!get("SELECT 1 FROM tasks WHERE project=? AND work=? AND kind='implementation' AND revision=?", project, work, revision)) {
          throw new Error('no implementation queued for exact revision');
        }
        const pinned = get('SELECT revision FROM approvals WHERE project=? AND work=?', project, work);
        if (pinned && pinned.revision !== revision) throw new Error('work already pinned to a different revision');
        if (!pinned) run('INSERT INTO approvals VALUES (?,?,?)', project, work, revision);
        return { duplicate: false };
      });
    },
    requestChange({ eventId, project, work, prompt }) {
      return tx(() => {
        required(eventId, 'eventId'); required(project, 'project'); required(work, 'work');
        if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 8192) throw new TypeError('change request must be nonempty and at most 8 KB');
        if (!event(eventId, 'requirement-change')) return getIntakeReceipt(eventId, project) ?? { duplicate: true };
        const approval = get('SELECT revision FROM approvals WHERE project=? AND work=?', project, work);
        if (!approval) throw new Error('change requires an approved implementation for this work item');
        const active = get("SELECT seq, id FROM tasks WHERE project=? AND status='active'", project);
        const queued = get("SELECT COUNT(*) AS count FROM tasks WHERE project=? AND status IN ('pending','active')", project).count;
        if (queued >= MAX_QUEUED_TASKS) throw new Error('project queue is at its 1000-task safety limit');
        const changeWork = 'change-' + createHash('sha256').update(eventId).digest('hex').slice(0, 24);
        const taskId = changeWork + '-spec';
        const payload = { prompt: 'Owner-authorized requirements change for ' + work + ':\n' + prompt.trim(), requirementsChange: true, useLatestMain: true, changeRequestId: eventId, parentWork: work };
        const inserted = db.prepare('INSERT INTO tasks(project,id,work,kind,revision,payload) VALUES (?,?,?,?,?,?)')
          .run(project, taskId, changeWork, 'spec', approval.revision, JSON.stringify(payload));
        if (active) run('INSERT INTO dependencies VALUES (?,?)', inserted.lastInsertRowid, active.seq);
        run('INSERT INTO intake_receipts VALUES (?,?,?,?)', eventId, project, work, taskId);
        return { duplicate: false, changeId: taskId, work: changeWork, parentWork: work, taskId, queuedAfter: active?.id ?? null };
      });
    },
    claim(project, worker) {
      required(project, 'project'); required(worker, 'worker');
      return tx(() => {
        const now = clock();
        const active = get("SELECT * FROM tasks WHERE project=? AND status='active'", project);
        if (active && active.expires > now) return null;
        // Expired claims resume ahead of fresh work, preserving their checkpoint.
        const next = active || get(`SELECT t.* FROM tasks t WHERE t.project=? AND t.status='pending'
          AND (t.kind!='implementation' OR EXISTS (SELECT 1 FROM approvals a WHERE a.project=t.project AND a.work=t.work AND a.revision=t.revision))
          AND NOT EXISTS (SELECT 1 FROM dependencies d JOIN tasks p ON p.seq=d.prerequisite WHERE d.task=t.seq AND p.status!='done')
          ORDER BY t.seq DESC LIMIT 1`, project);
        if (!next) return null;
        run("UPDATE tasks SET status='active', worker=?, generation=generation+1, attempts=attempts+1, expires=? WHERE seq=?", worker, now + leaseMs, next.seq);
        return task(project, next.id);
      });
    },
    checkpoint(claim, checkpoint) {
      return mutate(claim, (row, now) => run('UPDATE tasks SET checkpoint=?, expires=? WHERE seq=?', JSON.stringify(checkpoint), now + leaseMs, row.seq));
    },
    rotate(claim, worker, checkpoint) {
      required(worker, 'worker');
      return mutate(claim, (row, now) => run('UPDATE tasks SET worker=?, checkpoint=?, generation=generation+1, expires=? WHERE seq=?', worker, JSON.stringify(checkpoint), now + leaseMs, row.seq));
    },
    finish(claim, { ok, evidence = null, followups = [] }) {
      if (typeof ok !== 'boolean') throw new TypeError('ok must be boolean');
      if (!Array.isArray(followups) || followups.length > 5) throw new TypeError('at most five worker follow-ups are allowed');
      if (followups.some(text => typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 2048)) throw new TypeError('worker follow-ups must be nonempty and at most 2 KB each');
      return tx(() => {
        const now = clock();
        const row = task(claim.project, claim.id);
        if (!row || row.status !== 'active' || row.worker !== claim.worker || row.generation !== claim.generation || row.expires <= now) throw new Error('stale claim');
        if (followups.length && (!ok || row.kind !== 'implementation')) throw new Error('only a successful implementation task can file follow-ups');
        const queued = get("SELECT COUNT(*) AS count FROM tasks WHERE project=? AND status IN ('pending','active')", row.project).count;
        if (followups.length && queued + followups.length > MAX_QUEUED_TASKS) throw new Error('worker follow-ups would exceed the 1000-task queue safety limit');
        run('UPDATE tasks SET status=?, evidence=?, expires=NULL WHERE seq=?', ok ? 'done' : 'failed', JSON.stringify(evidence), row.seq);
        for (const text of followups) {
          const digest = createHash('sha256').update(text.trim()).digest('hex').slice(0, 20);
          const eventId = 'worker-followup:' + row.project + ':' + row.id + ':' + digest;
          if (!event(eventId, 'worker-followup')) continue;
          const taskId = row.work.slice(0, 40) + '-follow-' + digest;
          const payload = { prompt: 'Worker-discovered follow-up from ' + row.id + ': ' + text.trim(), useLatestMain: true,
            requirementsChange: row.payload?.requirementsChange === true, changeRequestId: row.payload?.changeRequestId ?? null, parentTaskId: row.id };
          const inserted = db.prepare('INSERT OR IGNORE INTO tasks(project,id,work,kind,revision,payload) VALUES (?,?,?,?,?,?)')
            .run(row.project, taskId, row.work, 'implementation', row.revision, JSON.stringify(payload));
          if (inserted.changes) run('INSERT OR IGNORE INTO dependencies VALUES (?,?)', inserted.lastInsertRowid, row.seq);
        }
        return task(row.project, row.id);
      });
    },
  };
}

function inspectQueue(path, project, limit = 50) {
  required(path, 'database path');
  required(project, 'project');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('invalid status limit');
  const db = new DatabaseSync(resolve(path), { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
    const counts = db.prepare('SELECT status, COUNT(*) AS count FROM tasks WHERE project=? GROUP BY status ORDER BY status').all(project);
    const tasks = db.prepare('SELECT id, work, kind, status, attempts, checkpoint, evidence FROM tasks WHERE project=? ORDER BY seq DESC LIMIT ?').all(project, limit).map(row => {
      let checkpoint = null, evidence = null;
      try { checkpoint = row.checkpoint ? JSON.parse(row.checkpoint) : null; } catch {}
      try { evidence = row.evidence ? JSON.parse(row.evidence) : null; } catch {}
      return { id: row.id, work: row.work, kind: row.kind, status: row.status, attempts: row.attempts,
        checkpoint: checkpoint ? { nextAction: String(checkpoint.nextAction || '').slice(0, 500), completedSteps: Array.isArray(checkpoint.completedSteps) ? checkpoint.completedSteps.slice(0, 20) : [] } : null,
        evidence: evidence ? { summary: String(evidence.summary || '').slice(0, 500), commit: typeof evidence.commit === 'string' ? evidence.commit : undefined } : null };
    });
    return { project, integrity, counts: Object.fromEntries(counts.map(row => [row.status, row.count])), tasks };
  } finally { db.close(); }
}

module.exports = { openQueue, inspectQueue };
