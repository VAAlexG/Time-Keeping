-- Additive catalogue staging and identity crosswalk. No source switch occurs in this migration.
CREATE TABLE xpm_catalogue_control (
  id INTEGER PRIMARY KEY CHECK (id=1),
  source TEXT NOT NULL DEFAULT 'legacy' CHECK (source IN ('legacy','xpm')),
  tenant_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation>=0),
  active_run_id TEXT,
  local_revision INTEGER NOT NULL DEFAULT 0 CHECK (local_revision>=0),
  collection_run_id TEXT,
  collection_lease_until INTEGER NOT NULL DEFAULT 0,
  promotion_run_id TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0,
  CHECK (source='legacy' OR tenant_id IS NOT NULL)
);
INSERT INTO xpm_catalogue_control(id) VALUES(1);

CREATE TABLE xpm_catalogue_guard (
  id INTEGER PRIMARY KEY CHECK (id=1),
  asserted INTEGER NOT NULL CHECK (asserted=1)
);

CREATE TABLE xpm_catalogue_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  connection_revision INTEGER NOT NULL,
  base_generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','staged','reviewed','applied','failed')),
  actor_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  snapshot_sha256 TEXT,
  client_count INTEGER NOT NULL DEFAULT 0,
  job_count INTEGER NOT NULL DEFAULT 0,
  request_count INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER NOT NULL DEFAULT 0,
  review_revision INTEGER NOT NULL DEFAULT 0,
  preview_hash TEXT,
  preview_local_revision INTEGER,
  preview_json TEXT,
  reviewed_by TEXT,
  reviewed_at INTEGER,
  applied_by TEXT,
  applied_at INTEGER,
  error_code TEXT,
  CHECK (state IN ('running','failed') OR (
    completed_at IS NOT NULL AND snapshot_sha256 IS NOT NULL
  ))
);
CREATE INDEX xpm_catalogue_runs_started ON xpm_catalogue_runs(started_at DESC);

CREATE TABLE xpm_catalogue_items (
  run_id TEXT NOT NULL REFERENCES xpm_catalogue_runs(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('client','job')),
  xpm_uuid TEXT NOT NULL,
  parent_uuid TEXT,
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  PRIMARY KEY(run_id,kind,xpm_uuid),
  CHECK ((kind='client' AND parent_uuid IS NULL) OR (kind='job' AND parent_uuid IS NOT NULL))
);

CREATE TABLE xpm_catalogue_decisions (
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  xpm_uuid TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('existing','link','create')),
  local_id TEXT NOT NULL,
  local_fingerprint TEXT,
  decided_by TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  PRIMARY KEY(run_id,kind,xpm_uuid),
  UNIQUE(run_id,kind,local_id),
  FOREIGN KEY(run_id,kind,xpm_uuid) REFERENCES xpm_catalogue_items(run_id,kind,xpm_uuid) ON DELETE RESTRICT
);

CREATE TABLE xpm_catalogue_client_links (
  tenant_id TEXT NOT NULL,
  client_uuid TEXT NOT NULL,
  client_id TEXT NOT NULL UNIQUE REFERENCES clients(id) ON DELETE RESTRICT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_run_id TEXT NOT NULL REFERENCES xpm_catalogue_runs(id) ON DELETE RESTRICT,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,client_uuid)
);
CREATE TABLE xpm_catalogue_job_links (
  tenant_id TEXT NOT NULL,
  job_uuid TEXT NOT NULL,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE RESTRICT,
  client_uuid TEXT NOT NULL,
  job_number TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_run_id TEXT NOT NULL REFERENCES xpm_catalogue_runs(id) ON DELETE RESTRICT,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,job_uuid),
  FOREIGN KEY(tenant_id,client_uuid) REFERENCES xpm_catalogue_client_links(tenant_id,client_uuid) ON DELETE RESTRICT
);

CREATE TABLE xpm_catalogue_events (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES xpm_catalogue_runs(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  tenant_id TEXT,
  details_json TEXT NOT NULL CHECK (json_valid(details_json)),
  created_at INTEGER NOT NULL
);

CREATE TRIGGER xpm_catalogue_item_insert_guard BEFORE INSERT ON xpm_catalogue_items
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_runs WHERE id=NEW.run_id AND state='running')
BEGIN SELECT RAISE(ABORT,'XPM_STAGING_IMMUTABLE'); END;
CREATE TRIGGER xpm_catalogue_item_update_guard BEFORE UPDATE ON xpm_catalogue_items
BEGIN SELECT RAISE(ABORT,'XPM_STAGING_IMMUTABLE'); END;
CREATE TRIGGER xpm_catalogue_client_identity_guard BEFORE UPDATE OF tenant_id,client_uuid,client_id ON xpm_catalogue_client_links
WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.client_uuid IS NOT OLD.client_uuid OR NEW.client_id IS NOT OLD.client_id
BEGIN SELECT RAISE(ABORT,'XPM_CROSSWALK_IMMUTABLE'); END;
CREATE TRIGGER xpm_catalogue_job_identity_guard BEFORE UPDATE OF tenant_id,job_uuid,job_id,client_uuid ON xpm_catalogue_job_links
WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.job_uuid IS NOT OLD.job_uuid OR NEW.job_id IS NOT OLD.job_id OR NEW.client_uuid IS NOT OLD.client_uuid
BEGIN SELECT RAISE(ABORT,'XPM_CROSSWALK_IMMUTABLE'); END;

-- Existing FYI/CSV paths begin a sync run before fetching/importing. Fail closed before that work.
CREATE TRIGGER xpm_catalogue_legacy_sync_guard BEFORE INSERT ON sync_runs
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy')
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;

-- A stale scheduler must not claim Projects work after catalogue cutover. An
-- existing claim, including an expired lease, must be resolved before cutover.
-- REVIEW_REQUIRED_NO_WRITE is the existing audited Projects cancellation
-- disposition; attempted/uncertain records are never treated as unsent here.
CREATE VIEW xpm_catalogue_unresolved_projects AS
SELECT id FROM xero_projects_upload_outbox
WHERE state='leased' OR lease_token IS NOT NULL OR lease_until<>0
   OR NOT (
     (state='provider_accepted' AND remote_time_entry_id IS NOT NULL)
     OR (remote_time_entry_id IS NULL AND (
       (attempts=0 AND first_attempt_at IS NULL AND state IN ('queued','retry_wait','failed','cancelled'))
       OR (state='cancelled' AND last_error_code IS 'REVIEW_REQUIRED_NO_WRITE')
     ))
   );
CREATE TRIGGER xpm_catalogue_projects_cutover_guard BEFORE UPDATE OF source ON xpm_catalogue_control
WHEN NEW.source='xpm' AND EXISTS(SELECT 1 FROM xpm_catalogue_unresolved_projects)
BEGIN SELECT RAISE(ABORT,'XPM_PROJECTS_UNRESOLVED'); END;
CREATE TRIGGER xpm_catalogue_projects_pause AFTER UPDATE OF source ON xpm_catalogue_control
WHEN NEW.source='xpm'
BEGIN UPDATE xero_projects_connection SET paused=1,updated_at=NEW.updated_at WHERE id=1; END;
CREATE TRIGGER xpm_catalogue_projects_resume_guard BEFORE UPDATE OF paused ON xero_projects_connection
WHEN NEW.paused=0 AND NOT EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy')
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;
CREATE TRIGGER xpm_catalogue_projects_insert_guard BEFORE INSERT ON xero_projects_upload_outbox
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy')
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;
CREATE TRIGGER xpm_catalogue_projects_dispatch_guard BEFORE UPDATE ON xero_projects_upload_outbox
WHEN NEW.state IN ('queued','retry_wait','leased')
  AND NOT EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy')
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;

-- The promotion marker exists only within one D1 batch transaction. Row provenance stays intact.
CREATE TRIGGER xpm_catalogue_client_insert_guard BEFORE INSERT ON clients
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control c WHERE c.id=1 AND (c.source='legacy' OR EXISTS(
  SELECT 1 FROM xpm_catalogue_runs r
  WHERE r.id=c.promotion_run_id AND r.state='reviewed' AND r.tenant_id=c.tenant_id AND r.base_generation=c.generation
)))
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;
CREATE TRIGGER xpm_catalogue_client_update_guard BEFORE UPDATE OF id,external_id,source,name,client_code,export_code,manager_name,partner_name,active,created_at,synced_at ON clients
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control c WHERE c.id=1 AND (c.source='legacy' OR EXISTS(
  SELECT 1 FROM xpm_catalogue_runs r
  WHERE r.id=c.promotion_run_id AND r.state='reviewed' AND r.tenant_id=c.tenant_id AND r.base_generation=c.generation
)))
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;
CREATE TRIGGER xpm_catalogue_client_delete_guard BEFORE DELETE ON clients
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy')
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;
CREATE TRIGGER xpm_catalogue_job_insert_guard BEFORE INSERT ON jobs
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control c WHERE c.id=1 AND (c.source='legacy' OR EXISTS(
  SELECT 1 FROM xpm_catalogue_runs r
  WHERE r.id=c.promotion_run_id AND r.state='reviewed' AND r.tenant_id=c.tenant_id AND r.base_generation=c.generation
)))
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;
CREATE TRIGGER xpm_catalogue_job_update_guard BEFORE UPDATE OF id,external_id,client_id,source,name,job_code,status,active,created_at,synced_at ON jobs
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control c WHERE c.id=1 AND (c.source='legacy' OR EXISTS(
  SELECT 1 FROM xpm_catalogue_runs r
  WHERE r.id=c.promotion_run_id AND r.state='reviewed' AND r.tenant_id=c.tenant_id AND r.base_generation=c.generation
)))
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;
CREATE TRIGGER xpm_catalogue_job_delete_guard BEFORE DELETE ON jobs
WHEN NOT EXISTS(SELECT 1 FROM xpm_catalogue_control WHERE id=1 AND source='legacy')
BEGIN SELECT RAISE(ABORT,'CATALOGUE_SOURCE_LOCKED'); END;

-- This revision also observes legacy writes before cutover, fencing stale mapping previews.
CREATE TRIGGER xpm_catalogue_client_insert_revision AFTER INSERT ON clients
BEGIN UPDATE xpm_catalogue_control SET local_revision=local_revision+1 WHERE id=1; END;
CREATE TRIGGER xpm_catalogue_client_update_revision AFTER UPDATE ON clients
BEGIN UPDATE xpm_catalogue_control SET local_revision=local_revision+1 WHERE id=1; END;
CREATE TRIGGER xpm_catalogue_client_delete_revision AFTER DELETE ON clients
BEGIN UPDATE xpm_catalogue_control SET local_revision=local_revision+1 WHERE id=1; END;
CREATE TRIGGER xpm_catalogue_job_insert_revision AFTER INSERT ON jobs
BEGIN UPDATE xpm_catalogue_control SET local_revision=local_revision+1 WHERE id=1; END;
CREATE TRIGGER xpm_catalogue_job_update_revision AFTER UPDATE ON jobs
BEGIN UPDATE xpm_catalogue_control SET local_revision=local_revision+1 WHERE id=1; END;
CREATE TRIGGER xpm_catalogue_job_delete_revision AFTER DELETE ON jobs
BEGIN UPDATE xpm_catalogue_control SET local_revision=local_revision+1 WHERE id=1; END;
