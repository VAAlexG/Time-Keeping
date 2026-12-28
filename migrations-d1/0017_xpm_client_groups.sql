-- A complete, replaceable snapshot independent of catalogue staging and promotion.
CREATE TABLE xpm_client_groups (
  id INTEGER PRIMARY KEY CHECK (id=1),
  tenant_id TEXT,
  connection_id TEXT,
  connection_revision INTEGER,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision>=0),
  synced_at INTEGER,
  synced_by TEXT,
  groups_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(groups_json) AND json_type(groups_json)='array'
    AND length(CAST(groups_json AS BLOB))<=1572864
  ),
  lease_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  CHECK (revision=0 OR (tenant_id IS NOT NULL AND connection_id IS NOT NULL
    AND connection_revision IS NOT NULL AND synced_at IS NOT NULL AND synced_by IS NOT NULL))
);
INSERT INTO xpm_client_groups(id) VALUES(1);

-- Retire the directory and any in-flight sync when the practice grant changes.
-- Routine token rotation keeps the same connection revision.
CREATE TRIGGER xpm_groups_retire AFTER UPDATE ON xpm_connection
WHEN OLD.connection_revision IS NOT NEW.connection_revision OR OLD.tenant_id IS NOT NEW.tenant_id
  OR OLD.connection_id IS NOT NEW.connection_id OR NEW.connected=0 OR NEW.reconnect_required=1
BEGIN
  UPDATE xpm_client_groups SET tenant_id=NULL, connection_id=NULL, connection_revision=NULL,
    revision=0, synced_at=NULL, synced_by=NULL, groups_json='[]', lease_id=NULL, lease_until=0
    WHERE id=1 AND (revision>0 OR lease_id IS NOT NULL);
END;
