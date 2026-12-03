const version = 2

// 全新台账直接建立的完整结构（含历史整理所需的保全、整理批次与锚点表）。
const schema = `
  CREATE TABLE identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    audience TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    policy_digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE copies (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    label TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    state TEXT NOT NULL CHECK (json_valid(state))
  ) STRICT;
  CREATE TABLE events (
    sequence INTEGER PRIMARY KEY,
    copy_id TEXT NOT NULL REFERENCES copies(id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    sender TEXT NOT NULL,
    message_id TEXT NOT NULL,
    previous_hash TEXT NOT NULL,
    event_hash TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (copy_id, revision),
    UNIQUE (sender, message_id)
  ) STRICT;
  CREATE TABLE event_access (
    member TEXT NOT NULL,
    sequence INTEGER NOT NULL REFERENCES events(sequence),
    PRIMARY KEY (member, sequence)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX event_access_by_sequence ON event_access(sequence, member);
  CREATE TABLE transfers (
    id TEXT PRIMARY KEY,
    copy_id TEXT NOT NULL REFERENCES copies(id),
    opened_at INTEGER NOT NULL UNIQUE REFERENCES events(sequence),
    closed_at INTEGER UNIQUE REFERENCES events(sequence)
  ) STRICT;
  CREATE TABLE inspections (
    owner TEXT NOT NULL,
    inspection_id TEXT NOT NULL,
    sequence INTEGER NOT NULL UNIQUE REFERENCES events(sequence),
    PRIMARY KEY (owner, inspection_id)
  ) WITHOUT ROWID, STRICT;
  CREATE UNIQUE INDEX one_open_transfer ON transfers(copy_id) WHERE closed_at IS NULL;
  CREATE TABLE preservations (
    transfer_id TEXT PRIMARY KEY,
    requested_by TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('held', 'released', 'archived')),
    archive_id TEXT,
    released_at INTEGER
  ) STRICT;
  CREATE TABLE archives (
    id TEXT PRIMARY KEY,
    audience TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    through_sequence INTEGER NOT NULL,
    cutoff_at INTEGER,
    event_count INTEGER NOT NULL CHECK (event_count >= 0),
    transfer_count INTEGER NOT NULL CHECK (transfer_count >= 0),
    first_sequence INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL,
    manifest_digest TEXT NOT NULL,
    manifest TEXT NOT NULL CHECK (json_valid(manifest)),
    signature TEXT,
    package TEXT NOT NULL
  ) STRICT;
  CREATE TABLE archived_events (
    sequence INTEGER PRIMARY KEY,
    archive_id TEXT NOT NULL REFERENCES archives(id),
    copy_id TEXT NOT NULL,
    transfer_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    message_id TEXT NOT NULL,
    action TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    event_hash TEXT NOT NULL UNIQUE,
    previous_hash TEXT NOT NULL,
    intent_digest TEXT NOT NULL,
    receipt TEXT NOT NULL CHECK (json_valid(receipt)),
    accepted_at INTEGER NOT NULL,
    UNIQUE (sender, message_id)
  ) STRICT;
  CREATE INDEX archived_events_transfer ON archived_events(transfer_id);
  CREATE INDEX archived_events_archive ON archived_events(archive_id);
  CREATE TABLE archived_transfers (
    id TEXT PRIMARY KEY,
    copy_id TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    closed_at INTEGER NOT NULL,
    archive_id TEXT NOT NULL REFERENCES archives(id)
  ) STRICT;
  CREATE TABLE archived_inspections (
    owner TEXT NOT NULL,
    inspection_id TEXT NOT NULL,
    sequence INTEGER NOT NULL UNIQUE,
    archive_id TEXT NOT NULL,
    PRIMARY KEY (owner, inspection_id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE chain_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    next_sequence INTEGER NOT NULL CHECK (next_sequence > 0),
    head_hash TEXT
  ) STRICT;
`

// 从版本 1（整理功能上线前的台账）增量迁移：旧事件链原样保留，链序号只增不复用。
const migrationV1 = `
  CREATE TABLE preservations (
    transfer_id TEXT PRIMARY KEY,
    requested_by TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('held', 'released', 'archived')),
    archive_id TEXT,
    released_at INTEGER
  ) STRICT;
  CREATE TABLE archives (
    id TEXT PRIMARY KEY,
    audience TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    through_sequence INTEGER NOT NULL,
    cutoff_at INTEGER,
    event_count INTEGER NOT NULL CHECK (event_count >= 0),
    transfer_count INTEGER NOT NULL CHECK (transfer_count >= 0),
    first_sequence INTEGER NOT NULL,
    last_sequence INTEGER NOT NULL,
    manifest_digest TEXT NOT NULL,
    manifest TEXT NOT NULL CHECK (json_valid(manifest)),
    signature TEXT,
    package TEXT NOT NULL
  ) STRICT;
  CREATE TABLE archived_events (
    sequence INTEGER PRIMARY KEY,
    archive_id TEXT NOT NULL REFERENCES archives(id),
    copy_id TEXT NOT NULL,
    transfer_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    message_id TEXT NOT NULL,
    action TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    event_hash TEXT NOT NULL UNIQUE,
    previous_hash TEXT NOT NULL,
    intent_digest TEXT NOT NULL,
    receipt TEXT NOT NULL CHECK (json_valid(receipt)),
    accepted_at INTEGER NOT NULL,
    UNIQUE (sender, message_id)
  ) STRICT;
  CREATE INDEX archived_events_transfer ON archived_events(transfer_id);
  CREATE INDEX archived_events_archive ON archived_events(archive_id);
  CREATE TABLE archived_transfers (
    id TEXT PRIMARY KEY,
    copy_id TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    closed_at INTEGER NOT NULL,
    archive_id TEXT NOT NULL REFERENCES archives(id)
  ) STRICT;
  CREATE TABLE archived_inspections (
    owner TEXT NOT NULL,
    inspection_id TEXT NOT NULL,
    sequence INTEGER NOT NULL UNIQUE,
    archive_id TEXT NOT NULL,
    PRIMARY KEY (owner, inspection_id)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE chain_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    next_sequence INTEGER NOT NULL CHECK (next_sequence > 0),
    head_hash TEXT
  ) STRICT;
`

export function transaction(db, write, work) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], '事务处理及回滚均失败')
    }
    throw error
  }
}

function backfillChain(db) {
  const tip = db.prepare('SELECT sequence, event_hash FROM events ORDER BY sequence DESC LIMIT 1').get()
  db.prepare('INSERT INTO chain_state (singleton, next_sequence, head_hash) VALUES (1, ?, ?)')
    .run(tip ? tip.sequence + 1 : 1, tip ? tip.event_hash : null)
}

export function configure(db) {
  db.exec('PRAGMA busy_timeout = 4000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  transaction(db, true, () => {
    const actual = db.prepare('PRAGMA user_version').get().user_version
    if (actual === version) {
      return
    }
    if (actual === 0) {
      db.exec(schema)
      db.prepare('INSERT INTO chain_state (singleton, next_sequence, head_hash) VALUES (1, 1, NULL)').run()
      db.exec('PRAGMA user_version = 2')
      return
    }
    if (actual === 1) {
      db.exec(migrationV1)
      backfillChain(db)
      db.exec('PRAGMA user_version = 2')
      return
    }
    throw new Error('数据库版本与当前接力站不兼容')
  })
}

export function statements(db) {
  return {
    identity: db.prepare('SELECT audience, policy_revision, policy_digest FROM identity WHERE singleton = 1'),
    insertIdentity: db.prepare('INSERT INTO identity VALUES (1, ?, ?, ?)'),
    updatePolicy: db.prepare('UPDATE identity SET policy_revision = ?, policy_digest = ? WHERE singleton = 1'),
    copy: db.prepare('SELECT id, owner, label, revision, state FROM copies WHERE id = ?'),
    allCopies: db.prepare('SELECT id, owner, label, revision, state FROM copies ORDER BY id'),
    insertCopy: db.prepare('INSERT INTO copies VALUES (?, ?, ?, 0, ?)'),
    changeCopy: db.prepare('UPDATE copies SET revision = ?, state = ? WHERE id = ? AND revision = ?'),
    head: db.prepare('SELECT sequence, event_hash FROM events ORDER BY sequence DESC LIMIT 1'),
    chainState: db.prepare('SELECT next_sequence, head_hash FROM chain_state WHERE singleton = 1'),
    advanceChain: db.prepare('UPDATE chain_state SET next_sequence = ?, head_hash = ? WHERE singleton = 1'),
    message: db.prepare('SELECT sequence, payload, event_hash FROM events WHERE sender = ? AND message_id = ?'),
    eventSequence: db.prepare('SELECT sequence, payload, event_hash FROM events WHERE sequence = ?'),
    allEvents: db.prepare('SELECT sequence, copy_id, revision, sender, message_id, previous_hash, event_hash, payload FROM events ORDER BY sequence'),
    insertEvent: db.prepare(`
      INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    addAccess: db.prepare('INSERT INTO event_access VALUES (?, ?)'),
    accessForSequence: db.prepare('SELECT member FROM event_access WHERE sequence = ? ORDER BY member'),
    deleteAccessForSequence: db.prepare('DELETE FROM event_access WHERE sequence = ?'),
    deleteEventSequence: db.prepare('DELETE FROM events WHERE sequence = ?'),
    transfer: db.prepare('SELECT copy_id, opened_at, closed_at FROM transfers WHERE id = ?'),
    allTransfers: db.prepare('SELECT id, copy_id, opened_at, closed_at FROM transfers ORDER BY opened_at'),
    openTransfers: db.prepare(`
      SELECT t.id, t.copy_id, t.opened_at, t.closed_at, c.owner AS owner, c.state AS state
      FROM transfers t JOIN copies c ON c.id = t.copy_id
      WHERE t.closed_at IS NULL ORDER BY t.opened_at
    `),
    startTransfer: db.prepare('INSERT INTO transfers VALUES (?, ?, ?, NULL)'),
    deleteTransfer: db.prepare('DELETE FROM transfers WHERE id = ?'),
    inspection: db.prepare('SELECT sequence FROM inspections WHERE owner = ? AND inspection_id = ?'),
    addInspection: db.prepare('INSERT INTO inspections VALUES (?, ?, ?)'),
    deleteInspection: db.prepare('DELETE FROM inspections WHERE owner = ? AND inspection_id = ?'),
    listInspections: db.prepare('SELECT owner, inspection_id, sequence FROM inspections ORDER BY sequence'),
    closeTransfer: db.prepare('UPDATE transfers SET closed_at = ? WHERE id = ? AND copy_id = ? AND closed_at IS NULL'),
    activity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ?
      ORDER BY a.sequence LIMIT ?
    `),
    copyActivity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ? AND e.copy_id = ?
      ORDER BY a.sequence LIMIT ?
    `),
    hasHistory: db.prepare(`
      SELECT 1 FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND e.copy_id = ? LIMIT 1
    `),
    preservation: db.prepare('SELECT * FROM preservations WHERE transfer_id = ?'),
    listPreservations: db.prepare('SELECT * FROM preservations ORDER BY created_at, transfer_id'),
    insertPreservation: db.prepare(`
      INSERT INTO preservations (transfer_id, requested_by, reason, created_at, status, archive_id, released_at)
      VALUES (?, ?, ?, ?, 'held', NULL, NULL)
    `),
    reholdPreservation: db.prepare(`
      UPDATE preservations SET requested_by = ?, reason = ?, created_at = ?, status = 'held',
        archive_id = NULL, released_at = NULL WHERE transfer_id = ?
    `),
    archivePreservation: db.prepare("UPDATE preservations SET status = 'archived', archive_id = ? WHERE transfer_id = ?"),
    releasePreservation: db.prepare("UPDATE preservations SET status = 'released', released_at = ? WHERE transfer_id = ? AND status = 'held'"),
    archive: db.prepare('SELECT * FROM archives WHERE id = ?'),
    listArchives: db.prepare('SELECT * FROM archives ORDER BY created_at, id'),
    insertArchive: db.prepare(`
      INSERT INTO archives (id, audience, created_at, through_sequence, cutoff_at, event_count,
        transfer_count, first_sequence, last_sequence, manifest_digest, manifest, signature, package)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    archivedMessage: db.prepare('SELECT * FROM archived_events WHERE sender = ? AND message_id = ?'),
    archivedSequence: db.prepare('SELECT * FROM archived_events WHERE sequence = ?'),
    listArchivedEvents: db.prepare('SELECT * FROM archived_events ORDER BY sequence'),
    archivedEventsByArchive: db.prepare('SELECT * FROM archived_events WHERE archive_id = ? ORDER BY sequence'),
    archivedEventsByCopy: db.prepare('SELECT * FROM archived_events WHERE copy_id = ? ORDER BY sequence'),
    insertArchivedEvent: db.prepare(`
      INSERT INTO archived_events (sequence, archive_id, copy_id, transfer_id, sender, message_id,
        action, revision, event_hash, previous_hash, intent_digest, receipt, accepted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    archivedTransfer: db.prepare('SELECT * FROM archived_transfers WHERE id = ?'),
    listArchivedTransfers: db.prepare('SELECT * FROM archived_transfers ORDER BY opened_at'),
    insertArchivedTransfer: db.prepare('INSERT INTO archived_transfers VALUES (?, ?, ?, ?, ?)'),
    archivedInspection: db.prepare('SELECT sequence FROM archived_inspections WHERE owner = ? AND inspection_id = ?'),
    listArchivedInspections: db.prepare('SELECT owner, inspection_id, sequence, archive_id FROM archived_inspections ORDER BY sequence'),
    insertArchivedInspection: db.prepare('INSERT INTO archived_inspections VALUES (?, ?, ?, ?)'),
  }
}
