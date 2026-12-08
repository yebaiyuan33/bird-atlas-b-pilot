CREATE TABLE study_installation (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  condition TEXT NOT NULL CHECK(condition IN ('B','C'))
);
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  participant_id TEXT NOT NULL UNIQUE,
  condition TEXT NOT NULL CHECK(condition IN ('B','C')),
  token_hash TEXT NOT NULL UNIQUE,
  registration_hash TEXT NOT NULL UNIQUE,
  registration_nonce TEXT NOT NULL,
  registered_at_ms INTEGER NOT NULL,
  started_at_ms INTEGER,
  ended_at_ms INTEGER,
  limit_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('registered','active','ended')),
  reason TEXT,
  end_t_ms INTEGER,
  finalized_at_ms INTEGER,
  revision INTEGER NOT NULL DEFAULT 0,
  last_operation TEXT
);
CREATE INDEX by_condition_status ON sessions(condition,status);
CREATE TABLE identities (
  participant_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(participant_id),
  name TEXT NOT NULL,
  student_number TEXT NOT NULL DEFAULT '',
  registered_at_ms INTEGER NOT NULL
);
CREATE TABLE events (
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  event_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  t_ms INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  PRIMARY KEY (session_id,event_id),
  UNIQUE (session_id,seq)
);
CREATE INDEX event_time ON events(session_id,t_ms);
CREATE TABLE export_snapshots (
  snapshot TEXT PRIMARY KEY NOT NULL,
  condition TEXT NOT NULL,
  event_ceiling INTEGER NOT NULL,
  include_identities INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX snapshot_expiry ON export_snapshots(expires_at_ms);
CREATE TABLE export_sessions (
  snapshot TEXT NOT NULL REFERENCES export_snapshots(snapshot) ON DELETE CASCADE,
  cursor_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  condition TEXT NOT NULL,
  registered_at_ms INTEGER NOT NULL,
  started_at_ms INTEGER,
  ended_at_ms INTEGER,
  limit_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  end_t_ms INTEGER,
  finalized_at_ms INTEGER,
  PRIMARY KEY(snapshot,cursor_id),
  UNIQUE(snapshot,session_id)
);
