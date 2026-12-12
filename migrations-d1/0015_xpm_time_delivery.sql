-- Separate XPM delivery state. No Projects records are copied, reset or altered.
CREATE TABLE xpm_time_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  paused INTEGER NOT NULL DEFAULT 1 CHECK (paused IN (0, 1)),
  tenant_id TEXT,
  connection_id TEXT,
  connection_revision INTEGER,
  cutover_at INTEGER,
  time_zone TEXT,
  task_input_kind TEXT CHECK (task_input_kind IN ('job-task-instance', 'generic-task')),
  task_read_kind TEXT CHECK (task_read_kind IN ('job-task-instance', 'generic-task')),
  contract_evidence_ref TEXT,
  throttle_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO xpm_time_control(id) VALUES (1);

CREATE TABLE xpm_time_transaction_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  asserted INTEGER NOT NULL CHECK (asserted = 1)
);
INSERT INTO xpm_time_transaction_guard VALUES (1, 1);

CREATE TABLE xpm_time_staff_links (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  staff_uuid TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  reviewed_by TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id),
  UNIQUE (tenant_id, staff_uuid)
);

CREATE TABLE xpm_time_task_links (
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
  job_uuid TEXT NOT NULL,
  job_number TEXT NOT NULL,
  client_uuid TEXT NOT NULL,
  job_task_uuid TEXT NOT NULL,
  generic_task_uuid TEXT NOT NULL,
  billable INTEGER NOT NULL CHECK (billable IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision > 0),
  reviewed_by TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, job_id, job_task_uuid),
  UNIQUE (tenant_id, job_task_uuid)
);

CREATE TABLE xpm_time_deliveries (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES time_entries(id) ON DELETE RESTRICT,
  source_revision INTEGER NOT NULL,
  source_snapshot_json TEXT NOT NULL CHECK (json_valid(source_snapshot_json)),
  source_hash TEXT NOT NULL,
  lineage_before_ms INTEGER NOT NULL CHECK (lineage_before_ms >= 0),
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  connection_revision INTEGER NOT NULL,
  control_revision INTEGER NOT NULL,
  catalogue_generation INTEGER NOT NULL,
  catalogue_run_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  job_uuid TEXT NOT NULL,
  job_client_uuid TEXT NOT NULL,
  job_task_uuid TEXT NOT NULL,
  generic_task_uuid TEXT NOT NULL,
  staff_uuid TEXT NOT NULL,
  staff_mapping_revision INTEGER NOT NULL,
  task_mapping_revision INTEGER NOT NULL,
  expected_read_task_uuid TEXT NOT NULL,
  expected_billable INTEGER NOT NULL CHECK (expected_billable IN (0, 1)),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_hash TEXT NOT NULL,
  preview_hash TEXT NOT NULL,
  exact_duration_ms INTEGER NOT NULL CHECK (exact_duration_ms > 0),
  rounding_delta_seconds REAL NOT NULL,
  approved_by TEXT NOT NULL,
  approved_by_email TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','leased','sending','awaiting_readback','accepted','uncertain','blocked','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts IN (0, 1)),
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  post_started_at INTEGER,
  remote_time_uuid TEXT,
  remote_invoice_task_uuid TEXT,
  last_error_code TEXT,
  drift_fields_json TEXT,
  source_drift INTEGER NOT NULL DEFAULT 0 CHECK (source_drift IN (0, 1)),
  acceptance_mode TEXT CHECK (acceptance_mode IN ('initial-readback','manual-reconciliation')),
  accepted_at INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK ((attempts = 0 AND state IN ('queued','leased','blocked','cancelled')) OR
         (attempts = 1 AND state IN ('sending','awaiting_readback','accepted','uncertain'))),
  CHECK (state <> 'accepted' OR (remote_time_uuid IS NOT NULL AND accepted_at IS NOT NULL))
);
CREATE UNIQUE INDEX xpm_time_one_active_delivery_per_entry
  ON xpm_time_deliveries(entry_id) WHERE state <> 'cancelled';
CREATE UNIQUE INDEX xpm_time_one_owner_per_remote_record
  ON xpm_time_deliveries(tenant_id, remote_time_uuid) WHERE remote_time_uuid IS NOT NULL;
CREATE INDEX xpm_time_delivery_state ON xpm_time_deliveries(state, lease_until, approved_at);

CREATE TRIGGER xpm_time_delivery_immutable
BEFORE UPDATE OF entry_id, source_revision, source_snapshot_json, source_hash,
  lineage_before_ms, tenant_id, connection_id, connection_revision, control_revision, catalogue_generation, catalogue_run_id,
  user_id, client_id, job_id, job_uuid, job_client_uuid, job_task_uuid, generic_task_uuid, staff_uuid,
  staff_mapping_revision, task_mapping_revision, expected_read_task_uuid, expected_billable,
  payload_json, payload_hash, preview_hash, exact_duration_ms, rounding_delta_seconds,
  approved_by, approved_by_email, approved_at ON xpm_time_deliveries
BEGIN
  SELECT RAISE(ABORT, 'XPM_TIME_APPROVAL_IMMUTABLE');
END;
CREATE TRIGGER xpm_time_delivery_no_delete BEFORE DELETE ON xpm_time_deliveries
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER xpm_time_attempt_monotonic BEFORE UPDATE OF attempts ON xpm_time_deliveries
WHEN NEW.attempts < OLD.attempts
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_ATTEMPT_IMMUTABLE'); END;
CREATE TRIGGER xpm_time_remote_identity_immutable BEFORE UPDATE OF remote_time_uuid ON xpm_time_deliveries
WHEN OLD.remote_time_uuid IS NOT NULL AND NEW.remote_time_uuid IS NOT OLD.remote_time_uuid
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_REMOTE_ID_IMMUTABLE'); END;
CREATE TRIGGER xpm_time_state_transition BEFORE UPDATE OF state ON xpm_time_deliveries
WHEN NEW.state <> OLD.state AND NOT (
  (OLD.state = 'queued' AND NEW.state IN ('leased','blocked','cancelled')) OR
  (OLD.state = 'leased' AND NEW.state IN ('sending','blocked')) OR
  (OLD.state = 'sending' AND NEW.state IN ('awaiting_readback','uncertain')) OR
  (OLD.state = 'awaiting_readback' AND NEW.state IN ('accepted','uncertain')) OR
  (OLD.state = 'uncertain' AND NEW.state = 'awaiting_readback') OR
  (OLD.state = 'blocked' AND NEW.state = 'cancelled')
)
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_STATE_TRANSITION'); END;

-- Pending or previously attempted Projects delivery needs reconciliation first.
CREATE TRIGGER xpm_time_projects_history_guard BEFORE INSERT ON xpm_time_deliveries
WHEN EXISTS (
  SELECT 1 FROM xero_projects_upload_outbox p WHERE p.entry_id = NEW.entry_id
  AND (p.state <> 'cancelled' OR p.attempts > 0 OR p.remote_time_entry_id IS NOT NULL)
)
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_PROJECTS_HISTORY'); END;
CREATE TRIGGER xpm_time_projects_new_delivery_guard BEFORE INSERT ON xero_projects_upload_outbox
WHEN EXISTS (SELECT 1 FROM xpm_time_deliveries x WHERE x.entry_id = NEW.entry_id AND x.state <> 'cancelled')
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_OTHER_PROVIDER_ACTIVE'); END;
CREATE TRIGGER xpm_time_projects_reactivation_guard
BEFORE UPDATE OF state ON xero_projects_upload_outbox
WHEN NEW.state <> 'cancelled' AND OLD.state = 'cancelled' AND EXISTS (
  SELECT 1 FROM xpm_time_deliveries x WHERE x.entry_id = NEW.entry_id AND x.state <> 'cancelled'
)
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_OTHER_PROVIDER_ACTIVE'); END;

CREATE TABLE xpm_time_receipts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES xpm_time_deliveries(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL,
  remote_time_uuid TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('create', 'reconciliation')),
  received_at INTEGER NOT NULL
);
CREATE TRIGGER xpm_time_receipt_no_update BEFORE UPDATE ON xpm_time_receipts
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER xpm_time_receipt_no_delete BEFORE DELETE ON xpm_time_receipts
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_RECEIPT_IMMUTABLE'); END;

CREATE TABLE xpm_time_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details_json TEXT NOT NULL CHECK (json_valid(details_json)),
  created_at INTEGER NOT NULL
);
CREATE TRIGGER xpm_time_event_no_update BEFORE UPDATE ON xpm_time_events
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_EVENT_IMMUTABLE'); END;
CREATE TRIGGER xpm_time_event_no_delete BEFORE DELETE ON xpm_time_events
BEGIN SELECT RAISE(ABORT, 'XPM_TIME_EVENT_IMMUTABLE'); END;
