// Offline upgrade rehearsal. These fixtures belong to a disposable in-memory database.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { URL } from 'node:url';

const directory = new URL('../migrations-d1/', import.meta.url);
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith('.sql'))
  .sort();
const tenant = '00000000-0000-0000-0000-000000000111';
const groups = '0017_xpm_client_groups.sql';
const pilot = '0018_xpm_group_pilots.sql';

function check(db) {
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
}

function migrate(db, file) {
  const sql = readFileSync(new URL(file, directory), 'utf8');
  db.exec(`BEGIN;\n${sql}\nCOMMIT;`);
}

function populatedBaseline(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON');
  assert.deepEqual(migrations.slice(15, 18), ['0016_xpm_runtime_authorisation.sql', groups, pilot]);
  for (const [i, file] of migrations.slice(0, 16).entries()) {
    assert.equal(file.slice(0, 4), String(i + 1).padStart(4, '0'));
    migrate(db, file);
  }
  db.exec(`
    INSERT INTO users(id,access_subject,email,display_name,role,created_at,updated_at,last_seen_at)
      VALUES('u','s','owner@example.test','Test','admin',1,1,1);
    INSERT INTO clients(id,external_id,source,name,created_at,updated_at,synced_at,active)
      VALUES('c','fyi:1','fyi','Active',2,2,2,1),('d','csv:1','csv','Old',2,2,2,0);
    INSERT INTO jobs(id,external_id,client_id,source,name,created_at,updated_at,synced_at)
      VALUES('j','fyi:1','c','fyi','Tax',3,3,3);
    INSERT INTO projects(id,name,name_key,created_at) VALUES('p','Synthetic','synthetic',4);
    INSERT INTO time_entries(
      id,project_id,start_at,end_at,notes,created_at,updated_at,user_id,work_type,client_id,job_id,
      billable,client_name_snapshot,job_name_snapshot,locked_at,close_period_id,segment_root_id)
      VALUES('e','p',1000,61000,'synthetic',5,5,'u','client','c','j',1,'Snapshot','Work',62000,'period','e');
    INSERT INTO time_entries(
      id,project_id,start_at,active_guard,created_at,updated_at,user_id,work_type,client_id,job_id,billable)
      VALUES('timer','p',65000,1,65000,65000,'u','client','c','j',0);

    INSERT INTO close_periods(
      id,coverage_from,cutoff_at,kind,status,entry_count,total_ms,closed_at,created_at,updated_at)
      VALUES('period',100,62000,'scheduled','closed',1,60000,62001,62001,62001);
    UPDATE close_control SET activated_at=62001,closed_through=62000 WHERE id=1;
    INSERT INTO report_versions(
      id,close_period_id,version,snapshot_json,snapshot_sha256,entry_count,total_ms,source_revision,created_at)
      VALUES('r','period',1,'{}','example',1,60000,0,62002);
    INSERT INTO report_artifacts(report_id,format,filename,content,content_sha256,byte_length,created_at)
      VALUES('r','pdf','p.pdf',X'0102','example',2,62003),('r','xlsx','x.xlsx',X'0103','example',2,62003);
    INSERT INTO report_delivery_outbox(
      id,report_id,recipient,state,next_attempt_at,idempotency_key,attachment_manifest_sha256,
      created_at,updated_at,attempts,accepted_at,provider_message_id)
      VALUES('mail','r','demo@example.test','provider_accepted',0,'key','example',62004,62004,1,62004,'receipt');
    INSERT INTO close_audit(id,action,entity_id,details_json,created_at)
      VALUES('audit','closed','period','{}',62004);

    -- A previously accepted Projects delivery, including all required source and mapping records.
    UPDATE xero_projects_connection SET tenant_id='${tenant}',mapping_revision=1 WHERE id=1;
    INSERT INTO xero_projects_client_links VALUES('${tenant}','c','c-ext','Client',1,'u',10);
    INSERT INTO xero_projects_user_links VALUES('${tenant}','u','staff-ext','staff@example.test',1,'u',10);
    INSERT INTO xero_projects_catalog VALUES
      ('${tenant}','project','project-ext','','{}',1,10,1),
      ('${tenant}','task','task-ext','project-ext','{}',1,10,1),
      ('${tenant}','user','staff-ext','','{}',1,10,1);
    INSERT INTO xero_projects_entry_selections
      VALUES('e','${tenant}','project-ext','task-ext','Project','Task','TIME','AUD',1,1,1,1,'u',10);
    INSERT INTO xero_projects_approvals(
      id,tenant_id,state,preview_hash,snapshot_json,warnings_json,approved_by_user_id,approved_by_email,approved_at)
      VALUES('app','${tenant}','approved','hash','{}','[]','u','owner@example.test',11);
    INSERT INTO xero_projects_approval_items(
      id,approval_id,tenant_id,entry_id,source_revision,selection_revision,client_id,client_link_revision,
      user_id,user_link_revision,project_id,task_id,xero_user_id,project_catalogue_revision,task_catalogue_revision,
      user_catalogue_revision,source_snapshot_json,mapping_revision,mapping_snapshot_json,exact_duration_ms,
      rounded_minutes,rounding_delta_seconds,payload_json,payload_hash,idempotency_key,created_at)
      VALUES('item','app','${tenant}','e',1,1,'c',1,'u',1,'project-ext','task-ext','staff-ext',1,1,1,
        '{"lineageDurationBeforeMs":0}',1,'{}',60000,1,0,'{}','hash','idem',63000);
    INSERT INTO xero_projects_upload_outbox(
      id,approval_item_id,approval_id,tenant_id,project_id,entry_id,payload_json,payload_hash,
      idempotency_key,state,attempts,next_attempt_at,remote_time_entry_id,created_at,updated_at)
      VALUES('delivery','item','app','${tenant}','project-ext','e','{}','hash','idem','provider_accepted',
        1,0,'receipt',63000,63000);
  `);
  check(db);
  return db;
}

// Retain the full baseline, including blobs, empty queues and original schema definitions.
function baselineReader(db) {
  const original = db
    .prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
    .all();
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all();
  const definition = db.prepare('SELECT sql FROM sqlite_schema WHERE name=?');
  return () => {
    for (const { name, sql } of original) assert.equal(definition.get(name)?.sql, sql, name);
    return Object.fromEntries(
      tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]),
    );
  };
}

test('0017 and 0018 retain every original table and leave the existing workflow usable', (t) => {
  const db = populatedBaseline(t);
  const read = baselineReader(db);
  const initial = read();
  // Model a time write spanning the upgrade or coming from the previous Worker after rollback.
  const stop = db.prepare(
    "UPDATE time_entries SET end_at=?,active_guard=NULL,revision=revision+1 WHERE id='timer' AND end_at IS NULL",
  );
  for (const file of [groups, pilot]) {
    migrate(db, file);
    check(db);
    assert.deepEqual(read(), initial, file);
  }

  assert.equal(db.prepare('SELECT source FROM xpm_catalogue_control').get().source, 'legacy');
  assert.equal(db.prepare('SELECT paused FROM xpm_time_control').get().paused, 1);
  assert.equal(db.prepare('SELECT connected FROM xpm_connection').get().connected, 0);
  assert.equal(db.prepare('SELECT groups_json FROM xpm_client_groups').get().groups_json, '[]');
  assert.equal(db.prepare('SELECT count(*) n FROM xpm_group_pilots').get().n, 0);
  assert.throws(
    () => db.exec("UPDATE time_entries SET notes='tamper' WHERE id='e'"),
    /LOCKED_ENTRY/,
  );
  assert.throws(() => db.exec("DELETE FROM time_entries WHERE id='e'"), /LOCKED_ENTRY/);
  assert.equal(stop.run(125000).changes, 1);
  const expected = initial.time_entries.find((row) => row.id === 'timer');
  Object.assign(expected, { end_at: 125000, active_guard: null, revision: expected.revision + 1 });
  assert.deepEqual(read(), initial);
  check(db);
});

test('group and pilot data follow the practice connection independently of the live ledger', (t) => {
  const db = populatedBaseline(t);
  const read = baselineReader(db);
  const initial = read();
  migrate(db, groups);
  migrate(db, pilot);
  db.exec(`
    UPDATE xpm_connection SET tenant_id='${tenant}',connection_id='connection',connected=1,
      encrypted_tokens='fixture',scopes_json='[]',connection_revision=1 WHERE id=1;
    UPDATE xpm_client_groups SET tenant_id='${tenant}',connection_id='connection',
      connection_revision=1,revision=1,synced_at=25,synced_by='u',
      groups_json='[{"uuid":"group","clients":[{"uuid":"member","active":true}]}]' WHERE id=1;
    INSERT INTO xpm_group_pilots(actor_id,tenant_id,connection_id,connection_revision,
      revision,selected_json,entries_json,updated_at)
      VALUES('u','${tenant}','connection',1,1,'[{"uuid":"member"}]',
        '[{"id":"sample","clientUuid":"member","startAt":1000,"endAt":61000}]',26);
    UPDATE xpm_connection SET token_revision=token_revision+1 WHERE id=1;
  `);
  function verifyIsolation(expected) {
    check(db);
    const current = read();
    assert.deepEqual({ ...current, xpm_connection: initial.xpm_connection }, initial);
    assert.equal(
      db.prepare('SELECT json_array_length(groups_json) n FROM xpm_client_groups').get().n,
      expected,
    );
    assert.equal(db.prepare('SELECT count(*) n FROM xpm_group_pilots').get().n, expected);
  }
  verifyIsolation(1);
  db.exec('UPDATE xpm_connection SET connected=0,connection_revision=2 WHERE id=1');
  verifyIsolation(0);
});
