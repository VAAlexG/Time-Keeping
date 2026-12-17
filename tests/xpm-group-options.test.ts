import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getXpmCatalogueSelection } from '../server/xpm-catalogue/selection';
import { groupOptions } from '../server/xpm-groups/runtime';

const runtime = { DB: env.DB, XPM_ENABLED: 'true', XPM_CATALOGUE_ENABLED: 'true' };
const sql = (query: string) => env.DB.prepare(query);
const member = (uuid: string) => ({ uuid, name: `Private Xero name ${uuid}`, active: true });
const directory = [
  { uuid: 'g1', name: 'Zulu', clients: [member('x1'), member('x3')] },
  { uuid: 'g2', name: 'alpha', clients: ['x2', 'x1', 'x3', 'x4', 'x5', 'x6'].map(member) },
  { uuid: 'g3', name: 'Unavailable', clients: ['x3', 'x4', 'x5', 'x6'].map(member) },
  { uuid: 'g4', name: 'Empty', clients: [] },
];
const available = {
  generation: 23,
  groups: [
    { uuid: 'g2', name: 'alpha', clientIds: ['local-a', 'local-b'] },
    { uuid: 'g1', name: 'Zulu', clientIds: ['local-a'] },
  ],
};
const hidden = { generation: null, groups: [] };

beforeAll(async () => {
  await env.DB.batch([
    sql(`INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
         VALUES('local-a','a','fyi','Private local name Z',1,1,1,1),
               ('local-b','b','fyi','Private local name A',1,1,1,1),
               ('inactive','c','fyi','Archived',0,1,1,1),
               ('stale','d','fyi','Missing from current run',1,1,1,1),
               ('foreign','e','fyi','Other practice',1,1,1,1),
               ('lookalike','xpm:practice:client:x6','xero','Private Xero name x6',1,1,1,1)`),
    sql(`INSERT INTO xpm_catalogue_runs
           (id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at,completed_at,snapshot_sha256)
         VALUES('current','practice','connection',7,22,'applied','admin',3,4,'hash'),
               ('previous','practice','connection',7,21,'applied','admin',1,2,'hash'),
               ('foreign','other','other-connection',6,20,'applied','admin',1,2,'hash')`),
    sql(`INSERT INTO xpm_catalogue_client_links
           (tenant_id,client_uuid,client_id,created_by,created_at,last_seen_run_id,last_seen_at)
         VALUES('practice','x1','local-a','admin',1,'current',4),
               ('practice','x2','local-b','admin',1,'current',4),
               ('practice','x3','inactive','admin',1,'current',4),
               ('practice','x4','stale','admin',1,'previous',2),
               ('other','x5','foreign','admin',1,'foreign',2)`),
  ]);
});

beforeEach(async () => {
  await env.DB.batch([
    sql(`UPDATE xpm_connection SET connected=1,reconnect_required=0,tenant_id='practice',
         connection_id='connection',connection_revision=7,encrypted_tokens='unused',scopes_json='[]' WHERE id=1`),
    sql(
      `UPDATE xpm_catalogue_control SET source='xpm',tenant_id='practice',generation=23,active_run_id='current' WHERE id=1`,
    ),
    sql(`UPDATE xpm_client_groups SET tenant_id='practice',connection_id='connection',connection_revision=7,
         revision=12,synced_at=1000,synced_by='admin',groups_json=?,lease_id=NULL,lease_until=0 WHERE id=1`).bind(
      JSON.stringify(directory),
    ),
  ]);
});

describe('staff XPM group filters', () => {
  it('returns only group identifiers, names and current selectable local IDs, with the catalogue generation', async () => {
    expect(await groupOptions(runtime)).toStrictEqual(available);
  });

  it('excludes a member missing from the XPM active list even when the local catalogue still offers the client', async () => {
    const snapshot = [
      { uuid: 'g1', name: 'Example', clients: [{ ...member('x1'), active: false }, member('x2')] },
    ];
    await sql('UPDATE xpm_client_groups SET groups_json=? WHERE id=1')
      .bind(JSON.stringify(snapshot))
      .run();
    expect(await groupOptions(runtime)).toStrictEqual({
      generation: 23,
      groups: [{ uuid: 'g1', name: 'Example', clientIds: ['local-b'] }],
    });
    await sql(
      "UPDATE xpm_client_groups SET groups_json=json_remove(groups_json,'$[0].clients[1].active') WHERE id=1",
    ).run();
    expect(await groupOptions(runtime)).toStrictEqual(hidden);
  });
  it('filters before the 2,000-client limit and keeps client search and jobs inside the group', async () => {
    await env.DB.batch([
      sql("UPDATE xpm_catalogue_control SET source='legacy' WHERE id=1"),
      sql(`INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
           SELECT 'outside-'||key,'ext-'||key,'fyi','AAA Other '||key,1,1,1,1 FROM json_each(?)`).bind(
        JSON.stringify(Array(2000).fill(0)),
      ),
      sql(`INSERT INTO xpm_catalogue_client_links
             (tenant_id,client_uuid,client_id,created_by,created_at,last_seen_run_id,last_seen_at)
           SELECT 'practice','uuid-'||id,id,'admin',1,'current',4 FROM clients WHERE id LIKE 'outside-%'`),
      sql(`INSERT INTO jobs(id,external_id,client_id,source,name,created_at,updated_at,synced_at)
           VALUES('inside-job','job-a','local-a','fyi','Member job',1,1,1),
                 ('outside-job','job-b','outside-0','fyi','Other job',1,1,1)`),
      sql(`INSERT INTO xpm_catalogue_job_links
             (tenant_id,job_uuid,job_id,client_uuid,job_number,created_by,created_at,last_seen_run_id,last_seen_at)
           VALUES('practice','j1','inside-job','x1','1','admin',1,'current',4),
                 ('practice','j2','outside-job','uuid-outside-0','2','admin',1,'current',4)`),
      sql("UPDATE xpm_catalogue_control SET source='xpm' WHERE id=1"),
    ]);
    const all = await getXpmCatalogueSelection(env.DB);
    expect(all?.clients).toHaveLength(2000);
    expect(all?.clients.every((client) => client.id.startsWith('outside-'))).toBe(true);
    expect(all?.jobs).toHaveLength(2);
    const { groups, generation } = await groupOptions(runtime);
    const allowedClientIds = groups[0].clientIds;
    const filtered = await getXpmCatalogueSelection(env.DB, { allowedClientIds });
    expect(filtered?.generation).toBe(generation);
    expect(filtered?.clients.map((client) => client.id)).toEqual(['local-b', 'local-a']);
    expect(filtered?.jobs.map((job) => job.id)).toEqual(['inside-job']);
    const match = await getXpmCatalogueSelection(env.DB, { allowedClientIds, search: 'NAME Z' });
    expect(match?.clients.map((client) => client.id)).toEqual(['local-a']);
    const miss = await getXpmCatalogueSelection(env.DB, { allowedClientIds, search: 'Other' });
    expect(miss?.clients).toEqual([]);
    await sql("UPDATE xpm_catalogue_control SET source='legacy' WHERE id=1").run();
    await expect(getXpmCatalogueSelection(env.DB, { allowedClientIds })).rejects.toMatchObject({
      code: 'GROUP_CHANGED',
      status: 409,
    });
  });

  it('follows the active run and its generation independently of the group snapshot revision', async () => {
    await sql(
      `UPDATE xpm_catalogue_control SET active_run_id='previous',generation=22 WHERE id=1`,
    ).run();
    expect(await groupOptions(runtime)).toStrictEqual({
      generation: 22,
      groups: [
        { uuid: 'g2', name: 'alpha', clientIds: ['stale'] },
        { uuid: 'g3', name: 'Unavailable', clientIds: ['stale'] },
      ],
    });
  });

  it.each(['XPM_ENABLED', 'XPM_CATALOGUE_ENABLED'])('requires %s', async (flag) => {
    expect(await groupOptions({ ...runtime, [flag]: 'false' })).toStrictEqual(hidden);
  });

  it.each([
    ['legacy catalogue', "UPDATE xpm_catalogue_control SET source='legacy'"],
    ['another catalogue practice', "UPDATE xpm_catalogue_control SET tenant_id='other'"],
    ['no active catalogue', 'UPDATE xpm_catalogue_control SET active_run_id=NULL'],
    ['another snapshot practice', "UPDATE xpm_client_groups SET tenant_id='other'"],
    ['another snapshot connection', "UPDATE xpm_client_groups SET connection_id='other'"],
    ['stale snapshot grant', 'UPDATE xpm_client_groups SET connection_revision=6'],
    ['no matching members', "UPDATE xpm_client_groups SET groups_json='[]'"],
  ])('hides options for %s', async (_scenario, statement) => {
    await sql(statement).run();
    expect(await groupOptions(runtime)).toStrictEqual(hidden);
  });

  it('keeps the snapshot through routine token refresh', async () => {
    await sql('UPDATE xpm_connection SET token_revision=token_revision+1 WHERE id=1').run();
    expect(await groupOptions(runtime)).toStrictEqual(available);
  });

  it.each([
    "tenant_id='other'",
    "connection_id='other-connection'",
    'connection_revision=8',
    'connected=0',
    'reconnect_required=1',
  ])('retires memberships and cancels in-flight sync on %s', async (change) => {
    await env.DB.batch([
      sql("UPDATE xpm_client_groups SET lease_id='pending',lease_until=1234 WHERE id=1"),
      sql(`UPDATE xpm_connection SET ${change} WHERE id=1`),
    ]);
    expect(await groupOptions(runtime)).toStrictEqual(hidden);
    expect(await sql('SELECT * FROM xpm_client_groups WHERE id=1').first()).toMatchObject({
      tenant_id: null,
      connection_id: null,
      connection_revision: null,
      groups_json: '[]',
      revision: 0,
      synced_by: null,
      synced_at: null,
      lease_id: null,
      lease_until: 0,
    });
  });
});
