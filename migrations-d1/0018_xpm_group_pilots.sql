-- Private test data has no path to the time ledger, review, close or delivery tables.
-- Keep one bounded document per administrator. Every change is revision-checked.
CREATE TABLE xpm_group_pilots (
  actor_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  connection_revision INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  selected_json TEXT NOT NULL CHECK(json_valid(selected_json) AND json_type(selected_json)='array'
    AND json_array_length(selected_json)<=10 AND length(CAST(selected_json AS BLOB))<=65536),
  entries_json TEXT NOT NULL CHECK(json_valid(entries_json) AND json_type(entries_json)='array'
    AND json_array_length(entries_json)<=250 AND length(CAST(entries_json AS BLOB))<=524288),
  updated_at INTEGER NOT NULL
);

-- A token refresh keeps the grant. Disconnecting or replacing it ends its pilots.
CREATE TRIGGER xpm_pilots_retire AFTER UPDATE ON xpm_connection
WHEN OLD.connection_revision IS NOT NEW.connection_revision OR OLD.tenant_id IS NOT NEW.tenant_id
  OR OLD.connection_id IS NOT NEW.connection_id OR NEW.connected=0 OR NEW.reconnect_required=1
BEGIN
  DELETE FROM xpm_group_pilots;
END;
