-- Isolated, admin-triggered read proof only. No catalogue, time or Projects changes.
CREATE TABLE xpm_read_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tenant_id TEXT,
  tenant_name TEXT,
  connection_id TEXT,
  encrypted_tokens TEXT,
  scopes_json TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0,
  connected INTEGER NOT NULL DEFAULT 0 CHECK (connected IN (0, 1)),
  reconnect_required INTEGER NOT NULL DEFAULT 0 CHECK (reconnect_required IN (0, 1)),
  connection_revision INTEGER NOT NULL DEFAULT 0,
  token_revision INTEGER NOT NULL DEFAULT 0,
  refresh_lease_token TEXT,
  refresh_lease_until INTEGER NOT NULL DEFAULT 0,
  throttle_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  CHECK (connected = 0 OR (
    tenant_id IS NOT NULL AND connection_id IS NOT NULL AND encrypted_tokens IS NOT NULL AND scopes_json IS NOT NULL
  ))
);
INSERT INTO xpm_read_connection(id) VALUES(1);

CREATE TABLE xpm_read_oauth_states (
  state_hash TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  pending_id TEXT UNIQUE,
  selection_expires_at INTEGER,
  encrypted_tokens TEXT,
  token_expires_at INTEGER,
  scopes_json TEXT,
  choices_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX xpm_read_oauth_expiry ON xpm_read_oauth_states(expires_at);

-- A false assertion aborts the complete selection/audit transaction.
CREATE TABLE xpm_read_transaction_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  asserted INTEGER NOT NULL CHECK (asserted = 1)
);
INSERT INTO xpm_read_transaction_guard VALUES(1, 1);

CREATE TABLE xpm_read_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  tenant_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE xpm_read_proofs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  connection_revision INTEGER NOT NULL,
  scopes_json TEXT NOT NULL,
  allowed_scopes_json TEXT NOT NULL,
  required_scopes_json TEXT NOT NULL,
  scope_evidence TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  client_count INTEGER,
  job_count INTEGER,
  client_pagination INTEGER,
  job_pagination INTEGER,
  error_code TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX xpm_read_proofs_started ON xpm_read_proofs(started_at DESC);
