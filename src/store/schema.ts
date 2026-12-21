import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, fsyncSync, openSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

function migrateUnversioned(db: DatabaseSync): void {
  db.exec(`
  CREATE TABLE IF NOT EXISTS tickets (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, brief TEXT NOT NULL, kind TEXT NOT NULL,
    repo TEXT NOT NULL, cwd TEXT NOT NULL, branch TEXT NOT NULL, state TEXT NOT NULL,
    attempts INTEGER NOT NULL, external_id TEXT, fallback_from TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, kind TEXT NOT NULL, external_id TEXT, host_id TEXT NOT NULL,
    pid INTEGER, pid_start TEXT, started_at INTEGER, finished_at INTEGER, outcome TEXT, reason TEXT,
    prompt_version TEXT, prompt_fragments TEXT, package_version TEXT, prompt_revision INTEGER, prompt_overrides TEXT,
    UNIQUE (ticket_id, generation)
  );
  CREATE INDEX IF NOT EXISTS runs_started ON runs (started_at) WHERE started_at IS NOT NULL;
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    payload TEXT NOT NULL CHECK (json_valid(payload)), created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS reports_ticket ON reports (ticket_id, id DESC);
  CREATE TABLE IF NOT EXISTS attention (
    attention_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE, generation INTEGER NOT NULL,
    question TEXT NOT NULL, options TEXT, state TEXT NOT NULL CHECK (state IN ('pending', 'answered', 'withdrawn')),
    request_id TEXT UNIQUE, answer TEXT, created_at INTEGER NOT NULL, answered_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS attention_pending_ticket ON attention (ticket_id) WHERE state = 'pending';
  CREATE INDEX IF NOT EXISTS attention_answer_generation ON attention (ticket_id, generation DESC) WHERE state = 'answered';
  CREATE TABLE IF NOT EXISTS inputs (
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, generation INTEGER NOT NULL,
    request_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('retry', 'input')),
    text TEXT NOT NULL, executor TEXT NOT NULL, attempts_before INTEGER NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (ticket_id, generation)
  );
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_ticket_action ON audit (ticket_id, action);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS session_models (
    session_id TEXT PRIMARY KEY, settings TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS deliveries (
    run_key TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, session_id TEXT NOT NULL,
    text TEXT NOT NULL, message_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'delivered', 'dropped')),
    attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, locked_at INTEGER,
    last_error TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries (next_at) WHERE state = 'pending';
  CREATE INDEX IF NOT EXISTS deliveries_sending ON deliveries (locked_at) WHERE state = 'sending';
  CREATE INDEX IF NOT EXISTS deliveries_ticket ON deliveries (ticket_id, created_at);
  `)
  const columns = new Set(db.prepare('PRAGMA table_info(tickets)').all().map(({ name }) => name))
  const settingColumns = db.prepare('PRAGMA table_info(settings)').all()
  if (!settingColumns.some(({ name }) => name === 'revision')) {
    db.exec('ALTER TABLE settings ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
  }
  for (const [name, type] of Object.entries({
    current_run_id: 'TEXT', generation: 'INTEGER NOT NULL DEFAULT 0',
    fallback_from: 'TEXT', write_scope: 'TEXT', initiator_session: 'TEXT', policy_revision: 'INTEGER',
    last_read_report_id: 'TEXT', model: 'TEXT', effort: 'TEXT',
    mode: "TEXT NOT NULL DEFAULT 'implement' CHECK (mode IN ('plan', 'implement'))",
  })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE tickets ADD COLUMN ${name} ${type}`)
  }
  const runColumns = new Set(db.prepare('PRAGMA table_info(runs)').all().map(({ name }) => name))
  for (const [name, type] of Object.entries({
    prompt_version: 'TEXT', prompt_fragments: 'TEXT', package_version: 'TEXT',
    prompt_revision: 'INTEGER', prompt_overrides: 'TEXT', progress_summary: 'TEXT',
    model: 'TEXT', effort: 'TEXT', model_source: 'TEXT', effort_source: 'TEXT',
  })) {
    if (!runColumns.has(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`)
  }
  if (!runColumns.has('progress_summary')) {
    // Older versions could persist waiting while keeping the finished run bound.
    db.exec(`UPDATE tickets SET current_run_id = NULL WHERE state = 'waiting' AND EXISTS (
      SELECT 1 FROM runs WHERE run_id = tickets.current_run_id AND finished_at IS NOT NULL
    )`)
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS tickets_current_run ON tickets (current_run_id) WHERE current_run_id IS NOT NULL')
}

function addReportRunIdentity(db: DatabaseSync): void {
  const columns = new Set(db.prepare('PRAGMA table_info(reports)').all().map(({ name }) => name))
  if (!columns.has('run_id')) db.exec('ALTER TABLE reports ADD COLUMN run_id TEXT REFERENCES runs(run_id)')
  if (!columns.has('generation')) db.exec('ALTER TABLE reports ADD COLUMN generation INTEGER')
}

function addDsTurn(db: DatabaseSync): void {
  if (!db.prepare('PRAGMA table_info(runs)').all().some(({ name }) => name === 'ds_turn')) {
    db.exec('ALTER TABLE runs ADD COLUMN ds_turn TEXT')
  }
}

function addTicketBindings(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS cancellations (
    request_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    cancelled INTEGER
  )`)
  const columns = new Set(db.prepare('PRAGMA table_info(deliveries)').all().map(({ name }) => name))
  for (const [name, type] of Object.entries({ report_id: 'INTEGER', generation: 'INTEGER', attention_id: 'TEXT' })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE deliveries ADD COLUMN ${name} ${type}`)
  }
  // Legacy keys identify the first report of a run. Queued keys used the generation before settlement.
  db.exec(`UPDATE deliveries AS d SET (report_id, generation, attention_id) = (
    SELECT r.id, r.generation, a.attention_id FROM reports r
      JOIN runs ON runs.run_id = r.run_id
      LEFT JOIN attention a ON a.run_id = r.run_id
      WHERE r.ticket_id = d.ticket_id AND (d.run_key = r.run_id OR (runs.started_at IS NULL AND
        d.run_key IN ('queued.' || d.ticket_id || '.' || r.generation, 'queued.' || d.ticket_id || '.' || (r.generation - 1))))
      ORDER BY r.id LIMIT 1
  ) WHERE report_id IS NULL`)
}

function addCheckpointAndUsage(db: DatabaseSync): void {
  if (!db.prepare('PRAGMA table_info(tickets)').all().some(({ name }) => name === 'base_commit')) {
    db.exec('ALTER TABLE tickets ADD COLUMN base_commit TEXT')
  }
  db.exec(`CREATE TABLE IF NOT EXISTS run_usage (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    source TEXT NOT NULL, seq INTEGER NOT NULL,
    input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
    PRIMARY KEY (run_id, source, seq)
  );
  INSERT OR IGNORE INTO run_usage
    SELECT r.run_id, 'executor', -1,
      json_extract(payload, '$.usage.inputTokens'), json_extract(payload, '$.usage.outputTokens'),
      coalesce(json_extract(payload, '$.usage.totalTokens'),
        json_extract(payload, '$.usage.inputTokens') + json_extract(payload, '$.usage.outputTokens'))
    FROM reports r JOIN runs ON runs.run_id = r.run_id AND runs.ticket_id = r.ticket_id
    WHERE json_type(payload, '$.usage') = 'object' ORDER BY r.id DESC`)
}

function addRunContext(db: DatabaseSync): void {
  for (const [table, column, type] of [
    ['tickets', 'model_kind', 'TEXT'], ['inputs', 'retry_model', 'TEXT'],
    ['runs', 'permissions', 'TEXT'], ['audit', 'generation', 'INTEGER'],
  ]) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(({ name }) => name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
    }
  }
  // Older audit rows lack a generation. Only attribute them when a single run covers the timestamp.
  db.exec(`UPDATE audit SET generation = (
    SELECT min(generation) FROM runs WHERE ticket_id = audit.ticket_id
      AND started_at <= audit.created_at AND (finished_at IS NULL OR finished_at >= audit.created_at)
    HAVING count(*) = 1
  ) WHERE generation IS NULL AND actor IN ('policy', 'judge', 'l3')`)
}

function addAcknowledgedGeneration(db: DatabaseSync): void {
  if (!db.prepare('PRAGMA table_info(tickets)').all().some(({ name }) => name === 'acknowledged_generation')) {
    db.exec('ALTER TABLE tickets ADD COLUMN acknowledged_generation INTEGER')
  }
}

function addTicketReviews(db: DatabaseSync): void {
  if (!db.prepare('PRAGMA table_info(tickets)').all().some(({ name }) => name === 'context')) {
    db.exec('ALTER TABLE tickets ADD COLUMN context TEXT CHECK (context IS NULL OR json_valid(context))')
  }
  db.exec(`CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, run_id TEXT NOT NULL REFERENCES runs(run_id),
    report_id INTEGER NOT NULL REFERENCES reports(id), base_commit TEXT NOT NULL, head TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'changes_requested', 'insufficient_evidence')),
    summary TEXT NOT NULL, findings TEXT NOT NULL CHECK (json_valid(findings)),
    reviewer TEXT, created_at INTEGER NOT NULL, evidence_digest TEXT NOT NULL,
    request_id TEXT NOT NULL UNIQUE, rework INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS reviews_ticket ON reviews (ticket_id, id DESC)`)
}

function addEvidenceSnapshots(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS evidence_snapshots (
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, generation INTEGER NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(run_id), report_id INTEGER NOT NULL REFERENCES reports(id),
    head TEXT NOT NULL, version INTEGER NOT NULL, audit TEXT NOT NULL CHECK (json_valid(audit)),
    PRIMARY KEY (ticket_id, generation, run_id, report_id, head, version)
  );
  CREATE TABLE IF NOT EXISTS verification_results (
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, generation INTEGER NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(run_id), head TEXT NOT NULL, commands_hash TEXT NOT NULL,
    tests TEXT NOT NULL CHECK (json_valid(tests)),
    PRIMARY KEY (ticket_id, generation, run_id, head, commands_hash)
  )`)
}

function addReviewGuards(db: DatabaseSync): void {
  const columns = new Set(db.prepare('PRAGMA table_info(reviews)').all().map(({ name }) => name))
  if (!columns.has('patch_digest')) db.exec('ALTER TABLE reviews ADD COLUMN patch_digest TEXT')
  if (!columns.has('verify_request')) db.exec('ALTER TABLE reviews ADD COLUMN verify_request TEXT')
}

function addAcceptanceChecks(db: DatabaseSync): void {
  if (!db.prepare('PRAGMA table_info(evidence_snapshots)').all().some(row => row.name === 'checks')) {
    db.exec("ALTER TABLE evidence_snapshots ADD COLUMN checks TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(checks))")
  }
}

function addPathLeases(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS path_leases (
    token TEXT PRIMARY KEY NOT NULL, repo TEXT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    run_id TEXT REFERENCES runs(run_id) ON DELETE SET NULL, path TEXT NOT NULL,
    acquired_at INTEGER NOT NULL, renewed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    UNIQUE (repo, path)
  );
  CREATE INDEX IF NOT EXISTS path_leases_ticket ON path_leases (ticket_id);
  CREATE INDEX IF NOT EXISTS path_leases_expiry ON path_leases (expires_at)`)
}

function addReviewModels(db: DatabaseSync): void {
  const columns = new Set(db.prepare('PRAGMA table_info(reviews)').all().map(({ name }) => name))
  if (!columns.has('degraded')) db.exec('ALTER TABLE reviews ADD COLUMN degraded INTEGER NOT NULL DEFAULT 0 CHECK (degraded IN (0, 1))')
  if (!columns.has('models')) db.exec('ALTER TABLE reviews ADD COLUMN models TEXT CHECK (models IS NULL OR json_valid(models))')
}

function addCostEvents(db: DatabaseSync): void {
  if (!db.prepare('PRAGMA table_info(runs)').all().some(row => row.name === 'context_bytes')) {
    db.exec('ALTER TABLE runs ADD COLUMN context_bytes INTEGER')
  }
  // run_id binds ticket and generation. Existing run_usage stays authoritative for workers and notifications.
  db.exec(`CREATE TABLE IF NOT EXISTS cost_events (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    stage TEXT NOT NULL, event_id TEXT NOT NULL, request_id TEXT,
    started_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    failed INTEGER NOT NULL, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
    scope_tier TEXT, patch_bytes INTEGER, context_bytes INTEGER, verifier_input_bytes INTEGER,
    cache_hit INTEGER, snapshot_hit INTEGER, replay INTEGER NOT NULL, target TEXT,
    PRIMARY KEY (run_id, stage, event_id)
  )`)
}

function addTeams(db: DatabaseSync): void {
  // SQLite maintains lookup keys from the validated document. An index
  // constraint failure aborts the entire snapshot change.
  db.exec(`
    CREATE TABLE IF NOT EXISTS teams (
      team_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      payload TEXT NOT NULL CHECK (json_valid(payload) AND payload ->> '$.teamId' IS team_id),
      approval_id TEXT GENERATED ALWAYS AS (payload ->> '$.approval.approvalId') UNIQUE
    );
    CREATE TABLE IF NOT EXISTS team_tasks (
      team_id TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE,
      task_key TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (team_id, task_key)
    );
    CREATE TABLE IF NOT EXISTS team_attempts (
      request_id TEXT PRIMARY KEY NOT NULL, team_id TEXT NOT NULL, task_key TEXT NOT NULL,
      position INTEGER NOT NULL, ticket_id TEXT, generation INTEGER NOT NULL, run_id TEXT UNIQUE,
      FOREIGN KEY (team_id, task_key) REFERENCES team_tasks(team_id, task_key) ON DELETE CASCADE,
      UNIQUE (team_id, task_key, position), UNIQUE (ticket_id, generation)
    );
    CREATE TABLE IF NOT EXISTS team_imports (
      team_id TEXT PRIMARY KEY NOT NULL, digest TEXT, recorded_at INTEGER NOT NULL, error TEXT,
      denied TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(denied))
    );
    CREATE INDEX IF NOT EXISTS team_import_errors ON team_imports (team_id) WHERE error IS NOT NULL;
    CREATE VIEW IF NOT EXISTS team_denied AS
      SELECT i.team_id, b.value ->> '$.ticketId' AS ticket_id, b.value ->> '$.runId' AS run_id
      FROM team_imports i, json_each(i.denied) b WHERE i.error IS NOT NULL;
  `)
  for (const event of ['INSERT', 'UPDATE']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS teams_index_${event} AFTER ${event} ON teams BEGIN
      DELETE FROM team_tasks WHERE team_id = NEW.team_id;
      INSERT INTO team_tasks SELECT NEW.team_id, value ->> '$.taskKey', key
        FROM json_each(NEW.payload, '$.tasks');
      INSERT INTO team_attempts
        SELECT a.value ->> '$.requestId', NEW.team_id, t.value ->> '$.taskKey', a.key,
          coalesce(a.value ->> '$.ticketId', r.ticket_id), coalesce(a.value ->> '$.generation', r.generation, 1),
          a.value ->> '$.runId'
        FROM json_each(NEW.payload, '$.tasks') t, json_each(t.value, '$.attempts') a
        LEFT JOIN runs r ON r.run_id = a.value ->> '$.runId';
      SELECT RAISE(ABORT, 'Conflicting team run binding') WHERE EXISTS (
        SELECT 1 FROM team_attempts a JOIN runs r USING (run_id)
        WHERE a.team_id = NEW.team_id AND a.ticket_id <> r.ticket_id);
      -- A rework can reuse a ticket only within its original logical task.
      SELECT RAISE(ABORT, 'Conflicting team ticket binding') WHERE EXISTS (
        SELECT 1 FROM team_attempts a JOIN team_attempts b USING (ticket_id)
        WHERE a.team_id = NEW.team_id AND (a.team_id <> b.team_id OR a.task_key <> b.task_key));
    END`)
  }
}

function addChangeEvents(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS change_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, state TEXT NOT NULL,
      generation INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS change_events_ticket ON change_events (ticket_id);
  `)
}

function addDelegationRequests(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delegation_requests (
      initiator_session TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, created_at INTEGER NOT NULL,
      PRIMARY KEY (initiator_session, request_id)
    );
  `)
}

const migrations = [
  migrateUnversioned, addReportRunIdentity, addDsTurn, addTicketBindings, addCheckpointAndUsage, addRunContext,
  addAcknowledgedGeneration, addTicketReviews, addEvidenceSnapshots, addReviewGuards, addAcceptanceChecks,
  addPathLeases, addReviewModels, addCostEvents, addTeams, addDelegationRequests, addChangeEvents,
]
export const schemaVersion = migrations.length

function version(db: DatabaseSync): number {
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version)
  if (current < 0 || current > migrations.length) {
    throw new Error(`Unsupported Fleet database schema version ${current} (supported versions: 0–${migrations.length})`)
  }
  return current
}

function syncFile(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function backupDatabase(path: string, current: number): string | undefined {
  if (!statSync(path).size) return // A newly created database has no state to save.
  const backup = `${path}.bak-v${current}`
  const temporary = `${backup}.${randomUUID()}.tmp`
  try {
    // Create the temporary copy with restrictive permissions before copying bytes.
    closeSync(openSync(temporary, 'wx', 0o600))
    copyFileSync(path, temporary)
    chmodSync(temporary, 0o600)
    syncFile(temporary)
    renameSync(temporary, backup)
    if (process.platform !== 'win32') syncFile(dirname(path))
    return backup
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function migrateDatabase(db: DatabaseSync, path: string): void {
  if (version(db) === migrations.length) return
  const onDisk = path !== ':memory:' && path !== ''
  const checkpoint = onDisk ? db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() : undefined

  db.exec('BEGIN IMMEDIATE')
  let current: number | undefined
  let backup: string | undefined
  try {
    current = version(db)
    if (current < migrations.length && onDisk) {
      // The write lock keeps the checkpointed main file stable during the copy.
      if (checkpoint?.busy || statSync(`${path}-wal`, { throwIfNoEntry: false })?.size) {
        throw new Error('Could not checkpoint the WAL for backup. Close other Fleet database connections and retry')
      }
      backup = backupDatabase(path, current)
    }
    for (let next = current; next < migrations.length; next++) {
      migrations[next](db)
      db.exec(`PRAGMA user_version = ${next + 1}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    if (current === undefined) throw error
    const saved = backup ? ` Pre-upgrade backup: ${backup}.` : ''
    throw new Error(`Fleet database migration from schema version ${current} failed.${saved} ${String(error)}`, { cause: error })
  }
}
