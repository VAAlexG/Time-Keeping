import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import type { User } from '../server/types';
import {
  catalogueReconciliation,
  linkClientsForReports,
  reconcileCatalogue,
} from '../server/xpm-catalogue/reconciliation';
import {
  catalogueRun,
  localCatalogueItems,
  previewCatalogue,
  promoteCatalogue,
  saveCatalogueMappings,
} from '../server/xpm-catalogue/runtime';
import type {
  CatalogueEnv,
  CatalogueKind,
  CatalogueReconciliation,
  MappingInput,
  ReconcileCatalogueInput,
} from '../server/xpm-catalogue/runtime-types';
import { groupReportWithStaff } from '../server/xpm-groups/report';
import { catalogueSource } from '../server/xpm-catalogue/source';
import { parseReconciliation } from '../src/xpm-catalogue-reconciliation';
import { xpmCatalogueRoutes } from '../worker/xpm-catalogue-routes';

const NOW = Date.parse('2026-12-16T01:00:00Z');
const uuid = (kind: number, n = 1) =>
  `${kind.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const TENANT = uuid(1);
const OTHER_TENANT = uuid(1, 2);
const CONNECTION = uuid(2);
const CLIENT = uuid(3);
const CLIENT_B = uuid(3, 2);
const JOB = uuid(4);
const LOCAL_CLIENT = uuid(5);
const LOCAL_CLIENT_B = uuid(5, 2);
const LOCAL_JOB = uuid(6);
const actor = { id: uuid(7), email: 'reconciliation@example.test', role: 'admin' };
const bindings = (overrides: Partial<CatalogueEnv> = {}): CatalogueEnv => ({
  DB: env.DB,
  XPM_ENABLED: 'true',
  XPM_CATALOGUE_ENABLED: 'true',
  ...overrides,
});

interface ClientFixture {
  id?: string;
  name?: string;
  code?: string | null;
  exportCode?: string | null;
}
interface JobFixture extends ClientFixture {
  parent?: string;
}
async function stage(clients: ClientFixture[] = [{}], jobs: JobFixture[] = []) {
  const id = crypto.randomUUID();
  const items = [
    ...clients.map((client, i) => ({
      kind: 'client',
      uuid: client.id ?? uuid(3, i + 1),
      parent: null,
      data: {
        clientUuid: client.id ?? uuid(3, i + 1),
        name: client.name ?? 'Northstar Account',
        clientCode: client.code ?? null,
        exportCode: client.exportCode ?? null,
        isArchived: false,
        isDeleted: false,
      },
    })),
    ...jobs.map((job, i) => ({
      kind: 'job',
      uuid: job.id ?? uuid(4, i + 1),
      parent: job.parent ?? CLIENT,
      data: {
        jobUuid: job.id ?? uuid(4, i + 1),
        name: job.name ?? 'Annual return',
        jobNumber: job.code ?? `J${i + 1}`,
        state: 'Planned',
        clientUuid: job.parent ?? CLIENT,
        clientName: 'Synthetic parent',
      },
    })),
  ];
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO xpm_catalogue_runs(id,tenant_id,connection_id,connection_revision,base_generation,state,actor_id,started_at)
      VALUES(?,?,?,7,0,'running',?,?)`,
    ).bind(id, TENANT, CONNECTION, actor.id, NOW),
    env.DB.prepare(
      `INSERT INTO xpm_catalogue_items(run_id,kind,xpm_uuid,parent_uuid,data_json)
      SELECT ?,json_extract(value,'$.kind'),json_extract(value,'$.uuid'),json_extract(value,'$.parent'),json_extract(value,'$.data') FROM json_each(?)`,
    ).bind(id, JSON.stringify(items)),
    env.DB.prepare(
      `UPDATE xpm_catalogue_runs SET state='staged',completed_at=?,snapshot_sha256=?,client_count=?,job_count=? WHERE id=?`,
    ).bind(NOW, 'a'.repeat(64), clients.length, jobs.length, id),
  ]);
  return id;
}
async function localClient(
  id = LOCAL_CLIENT,
  name = 'Northstar Account',
  code: string | null = null,
  active = 1,
) {
  await env.DB.prepare(
    `INSERT INTO clients(id,external_id,source,name,client_code,active,created_at,updated_at,synced_at)
    VALUES(?,?,'fyi',?,?,?,?,?,?)`,
  )
    .bind(id, `fixture:${id}`, name, code, active, NOW - 1, NOW - 1, NOW - 1)
    .run();
}
async function localJob(
  id = LOCAL_JOB,
  parent = LOCAL_CLIENT,
  name = 'Annual return',
  code: string | null = 'J1',
) {
  await env.DB.prepare(
    `INSERT INTO jobs(id,external_id,client_id,source,name,job_code,status,active,created_at,updated_at,synced_at)
    VALUES(?,?,?,'fyi',?,?,'Planned',1,?,?,?)`,
  )
    .bind(id, `fixture:${id}`, parent, name, code, NOW - 1, NOW - 1, NOW - 1)
    .run();
}
const analyze = (id: string) => catalogueReconciliation(bindings(), actor, id, NOW);
function body(
  plan: CatalogueReconciliation,
  kind: CatalogueKind,
  action: 'link' | 'create',
  xpmUuids = plan.items
    .filter(
      (item) => item.kind === kind && item.category === (action === 'link' ? 'suggested' : 'new'),
    )
    .map((item) => item.xpmUuid),
): ReconcileCatalogueInput {
  return {
    planHash: plan.planHash,
    expectedReviewRevision: plan.reviewRevision,
    expectedLocalRevision: plan.localRevision,
    kind,
    action,
    xpmUuids,
  };
}
async function approve(
  plan: CatalogueReconciliation,
  kind: CatalogueKind,
  action: 'link' | 'create',
  xpmUuids?: string[],
) {
  return reconcileCatalogue(bindings(), actor, plan.runId, body(plan, kind, action, xpmUuids), NOW);
}
async function manual(id: string, mappings: MappingInput[]) {
  const run = await catalogueRun(bindings(), actor, id);
  return saveCatalogueMappings(
    bindings(),
    actor,
    id,
    { expectedReviewRevision: run.reviewRevision, mappings },
    NOW,
  );
}

beforeEach(async () => {
  await env.DB.prepare(
    "UPDATE xpm_catalogue_control SET source='legacy',tenant_id=NULL,generation=0,active_run_id=NULL,promotion_run_id=NULL,collection_run_id=NULL,collection_lease_until=0 WHERE id=1",
  ).run();
  await env.DB.batch([
    ...[
      'xpm_catalogue_events',
      'xpm_catalogue_job_links',
      'xpm_catalogue_client_links',
      'xpm_catalogue_decisions',
      'xpm_catalogue_items',
      'xpm_catalogue_runs',
      'sync_runs',
      'time_entries',
      'jobs',
      'clients',
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare(
      "UPDATE xpm_connection SET tenant_id=?,connection_id=?,connected=1,reconnect_required=0,connection_revision=7,encrypted_tokens='synthetic-not-used',scopes_json='[]' WHERE id=1",
    ).bind(TENANT, CONNECTION),
    env.DB.prepare('UPDATE xpm_catalogue_control SET local_revision=0 WHERE id=1'),
  ]);
});

describe('complete reconciliation and explicit suggestions', () => {
  it('finds an exact candidate beyond the first 100 locals and preserves local state during approval', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({
      id: uuid(5, i + 1),
      name: i === 100 ? '  NORTHSTAR   Account ' : `Unrelated local ${i}`,
    }));
    await env.DB.prepare(
      `INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
      SELECT json_extract(value,'$.id'),'fixture:'||json_extract(value,'$.id'),'fyi',json_extract(value,'$.name'),1,?,?,? FROM json_each(?)`,
    )
      .bind(NOW, NOW, NOW, JSON.stringify(rows))
      .run();
    const run = await stage();
    const plan = await analyze(run);
    expect(plan.counts.client.suggested).toBe(1);
    expect(plan.items[0].match?.id).toBe(uuid(5, 101));
    const before = (await env.DB.prepare('SELECT * FROM clients ORDER BY id').all()).results;
    await approve(plan, 'client', 'link');
    expect((await env.DB.prepare('SELECT * FROM clients ORDER BY id').all()).results).toEqual(
      before,
    );
    expect(await catalogueSource(env.DB)).toMatchObject({ source: 'legacy', generation: 0 });
    expect((await analyze(run)).counts.client.reviewed).toBe(1);
  });

  it.each([
    {
      label: 'duplicate local names',
      names: ['Northstar Account', 'NORTHSTAR ACCOUNT'],
      active: 1,
      code: null,
    },
    { label: 'inactive existing record', names: ['Northstar Account'], active: 0, code: null },
    { label: 'contradictory client code', names: ['Northstar Account'], active: 1, code: 'OLD' },
    { label: 'code-only identity', names: ['Renamed elsewhere'], active: 1, code: 'NEW' },
  ])('requires manual review for $label', async ({ names, active, code }) => {
    for (const [i, name] of names.entries()) await localClient(uuid(5, i + 1), name, code, active);
    const run = await stage([{ code: 'NEW' }]);
    const plan = await analyze(run);
    expect(plan.items[0].category).toBe('conflict');
    expect(plan.items[0].candidateCount).toBe(names.length);
    await expect(approve(plan, 'client', 'create', [CLIENT])).rejects.toMatchObject({
      code: 'CATALOGUE_RECONCILIATION_CHANGED',
    });
  });

  it.each([
    ['Acme Holdings Pty Ltd', 'Acme Holdings'],
    ['Northstar Account', 'Northstar Acount'],
    ['Isherwood, Evita', 'Evita Isherwood'],
  ])('keeps similar names manual: %s / %s', async (existing, incoming) => {
    await localClient(LOCAL_CLIENT, existing);
    const plan = await analyze(await stage([{ name: incoming }]));
    expect(plan.items[0]).toMatchObject({ category: 'conflict', candidateCount: 1, match: null });
  });

  it('flags duplicate staged names even with no local candidate', async () => {
    const run = await stage([{ name: 'Shared label' }, { name: ' SHARED LABEL ' }]);
    const plan = await analyze(run);
    expect(plan.counts.client).toMatchObject({ conflict: 2, new: 0, suggested: 0 });
  });

  it('does not reuse a crosswalk from another practice or an identity without its crosswalk', async () => {
    await localClient();
    const run = await stage();
    await env.DB.prepare('INSERT INTO xpm_catalogue_client_links VALUES(?,?,?,?,?,?,?)')
      .bind(OTHER_TENANT, CLIENT_B, LOCAL_CLIENT, actor.id, NOW, run, NOW)
      .run();
    expect((await analyze(run)).items[0].category).toBe('conflict');
    await env.DB.prepare('DELETE FROM xpm_catalogue_client_links').run();
    await env.DB.prepare('UPDATE clients SET external_id=? WHERE id=?')
      .bind(`xpm:${TENANT}:client:${CLIENT}`, LOCAL_CLIENT)
      .run();
    expect((await analyze(run)).items[0].category).toBe('conflict');
  });

  it('preserves manual decisions and established identities, and excludes their reserved locals', async () => {
    await localClient();
    await localClient(LOCAL_CLIENT_B, 'Established account');
    const run = await stage([
      { name: 'Northstar Account' },
      { name: 'Established account' },
      { id: uuid(3, 3), name: 'Manual creation' },
      { id: uuid(3, 4), name: 'Northstar Account' },
      { id: uuid(3, 5), name: 'Wholly unrelated venture' },
    ]);
    await env.DB.prepare('INSERT INTO xpm_catalogue_client_links VALUES(?,?,?,?,?,?,?)')
      .bind(TENANT, CLIENT_B, LOCAL_CLIENT_B, actor.id, NOW, run, NOW)
      .run();
    await manual(run, [
      { kind: 'client', xpmUuid: CLIENT, action: 'link', localId: LOCAL_CLIENT },
      { kind: 'client', xpmUuid: CLIENT_B, action: 'link', localId: LOCAL_CLIENT_B },
      { kind: 'client', xpmUuid: uuid(3, 3), action: 'create' },
    ]);
    const before = (
      await env.DB.prepare('SELECT * FROM xpm_catalogue_decisions WHERE run_id=? ORDER BY xpm_uuid')
        .bind(run)
        .all()
    ).results;
    const plan = await analyze(run);
    expect(plan.counts.client).toMatchObject({ existing: 1, reviewed: 2, conflict: 1, new: 1 });
    await approve(plan, 'client', 'create', [uuid(3, 5)]);
    const after = (
      await env.DB.prepare('SELECT * FROM xpm_catalogue_decisions WHERE run_id=? ORDER BY xpm_uuid')
        .bind(run)
        .all()
    ).results;
    expect(after.slice(0, 3)).toEqual(before);
  });

  it('holds jobs until their client is reviewed, then restricts exact job numbers to that client', async () => {
    await localClient();
    await localClient(LOCAL_CLIENT_B, 'Another parent');
    await localJob();
    await localJob(uuid(6, 2), LOCAL_CLIENT_B);
    const run = await stage([{}], [{}]);
    const first = await analyze(run);
    expect(first.counts.job.parent_pending).toBe(1);
    await approve(first, 'client', 'link');
    const next = await analyze(run);
    expect(next.items.find((item) => item.kind === 'job')).toMatchObject({
      category: 'suggested',
      match: { id: LOCAL_JOB, clientId: LOCAL_CLIENT },
    });
    await approve(next, 'job', 'link');
    const preview = await previewCatalogue(
      bindings(),
      actor,
      run,
      { expectedReviewRevision: 2 },
      NOW,
    );
    expect(preview.counts).toMatchObject({ clientsUpdated: 1, jobsUpdated: 1, jobsCreated: 0 });
  });

  it('keeps duplicate staged job names from claiming one local job', async () => {
    await localClient();
    await localJob(LOCAL_JOB, LOCAL_CLIENT, 'Annual return', null);
    const run = await stage(
      [{}],
      [
        { id: JOB, name: 'Annual return', code: 'J1' },
        { id: uuid(4, 2), name: ' ANNUAL RETURN ', code: 'J2' },
      ],
    );
    await approve(await analyze(run), 'client', 'link');
    const plan = await analyze(run);
    expect(plan.counts.job).toMatchObject({ suggested: 0, conflict: 2 });
  });

  it('does not silently match or reparent a job number found only under another client', async () => {
    await localClient();
    await localClient(LOCAL_CLIENT_B, 'Another parent');
    await localJob(LOCAL_JOB, LOCAL_CLIENT_B);
    const run = await stage([{}], [{}]);
    await approve(await analyze(run), 'client', 'link');
    const plan = await analyze(run);
    expect(plan.items.find((item) => item.kind === 'job')).toMatchObject({
      category: 'conflict',
      match: null,
    });
    expect(
      await localCatalogueItems(bindings(), actor, { kind: 'job', clientId: LOCAL_CLIENT }),
    ).toEqual({ items: [], nextCursor: null });
    expect(
      (await localCatalogueItems(bindings(), actor, { kind: 'job', clientId: LOCAL_CLIENT_B }))
        .items,
    ).toHaveLength(1);
  });

  it('reconciles 347 clients and 49 jobs in explicit batches without changing the stage', async () => {
    const run = await stage(
      Array.from({ length: 347 }, (_, i) => ({ name: `Distinct client ${i}` })),
      Array.from({ length: 49 }, (_, i) => ({ parent: uuid(3, i + 1) })),
    );
    const before = (
      await env.DB.prepare(
        'SELECT * FROM xpm_catalogue_items WHERE run_id=? ORDER BY kind,xpm_uuid',
      )
        .bind(run)
        .all()
    ).results;
    const first = await analyze(run);
    expect(first.counts.client.new).toBe(347);
    expect(first.counts.job.parent_pending).toBe(49);
    await expect(approve(first, 'client', 'create')).rejects.toMatchObject({
      code: 'CATALOGUE_INPUT',
    });
    const saved = await approve(
      first,
      'client',
      'create',
      first.items.slice(0, 200).map((item) => item.xpmUuid),
    );
    expect(saved).toMatchObject({
      savedCount: 200,
      run: { reviewRevision: 1, resolvedCount: 200 },
    });
    await expect(approve(first, 'client', 'create', [CLIENT])).rejects.toMatchObject({
      code: 'CATALOGUE_RECONCILIATION_CHANGED',
    });
    const second = await analyze(run);
    expect(second.counts.client).toMatchObject({ reviewed: 200, new: 147 });
    await approve(second, 'client', 'create');
    const third = await analyze(run);
    expect(third.counts.job.new).toBe(49);
    await approve(third, 'job', 'create');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first()).toEqual({ n: 0 });
    expect(
      (
        await env.DB.prepare(
          'SELECT * FROM xpm_catalogue_items WHERE run_id=? ORDER BY kind,xpm_uuid',
        )
          .bind(run)
          .all()
      ).results,
    ).toEqual(before);
    expect(await catalogueSource(env.DB)).toMatchObject({ source: 'legacy', generation: 0 });
    const preview = await previewCatalogue(
      bindings(),
      actor,
      run,
      { expectedReviewRevision: 3 },
      NOW,
    );
    expect(preview.counts).toMatchObject({ clientsCreated: 347, jobsCreated: 49 });
    await promoteCatalogue(bindings(), actor, run, preview, NOW);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM clients').first()).toEqual({ n: 347 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs').first()).toEqual({ n: 49 });
  });

  it('rejects an incomplete inventory over the bound without classifying records as new', async () => {
    await env.DB.prepare(
      `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<20001)
      INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
      SELECT printf('00000005-0000-4000-8000-%012x',n),'bounded:'||n,'fyi','Bounded client '||n,1,0,0,0 FROM numbers`,
    ).run();
    const run = await stage();
    await expect(analyze(run)).rejects.toMatchObject({ code: 'CATALOGUE_RECONCILIATION_LIMIT' });
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_decisions').first(),
    ).toEqual({ n: 0 });
  });
});

describe('reconciliation races and creation provenance', () => {
  it('rejects changed local inventory and stale review revisions before saving', async () => {
    const run = await stage();
    const plan = await analyze(run);
    await localClient();
    await expect(approve(plan, 'client', 'create')).rejects.toMatchObject({
      code: 'CATALOGUE_RECONCILIATION_CHANGED',
    });
    const revised = await analyze(run);
    await manual(run, [{ kind: 'client', xpmUuid: CLIENT, action: 'link', localId: LOCAL_CLIENT }]);
    await expect(approve(revised, 'client', 'link')).rejects.toMatchObject({
      code: 'CATALOGUE_RECONCILIATION_CHANGED',
    });
  });

  it.each(['local', 'review'] as const)(
    'atomically rejects a %s change after reanalysis and before the save batch',
    async (change) => {
      const run = await stage([{}, { name: 'Independent venture' }]);
      const plan = await analyze(run);
      let batches = 0;
      const db = new Proxy(env.DB, {
        get(target, property) {
          if (property === 'batch')
            return async (statements: D1PreparedStatement[]) => {
              if (++batches === 2) {
                await env.DB.prepare('DELETE FROM xpm_catalogue_guard').run();
                if (change === 'local') await localClient();
                else await manual(run, [{ kind: 'client', xpmUuid: CLIENT, action: 'create' }]);
              }
              return env.DB.batch(statements);
            };
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(
        reconcileCatalogue(bindings({ DB: db }), actor, run, body(plan, 'client', 'create'), NOW),
      ).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
      expect(batches).toBe(2);
      expect(
        await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_decisions').first(),
      ).toEqual({ n: change === 'review' ? 1 : 0 });
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM xpm_catalogue_events WHERE action='reconciliation_saved'",
        ).first(),
      ).toEqual({ n: 0 });
    },
  );

  it('rolls back the complete bulk decision set if the final audit write fails', async () => {
    const run = await stage([{}, { name: 'Independent venture' }]);
    const plan = await analyze(run);
    await env.DB.exec(
      "CREATE TRIGGER reconciliation_fixture_failure BEFORE INSERT ON xpm_catalogue_events BEGIN SELECT RAISE(ABORT,'fixture failure'); END;",
    );
    try {
      await expect(approve(plan, 'client', 'create')).rejects.toMatchObject({
        code: 'CATALOGUE_CONFLICT',
      });
      expect(
        await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_decisions').first(),
      ).toEqual({ n: 0 });
      expect((await catalogueRun(bindings(), actor, run)).reviewRevision).toBe(0);
    } finally {
      await env.DB.exec('DROP TRIGGER reconciliation_fixture_failure;');
    }
  });

  it('requires fresh review when a matching local record appears after bulk creation approval', async () => {
    const run = await stage();
    await approve(await analyze(run), 'client', 'create');
    await localClient();
    await expect(
      previewCatalogue(bindings(), actor, run, { expectedReviewRevision: 1 }, NOW),
    ).rejects.toMatchObject({ code: 'CATALOGUE_RECONCILIATION_CHANGED' });
    const refreshed = await analyze(run);
    expect(refreshed.items[0]).toMatchObject({
      category: 'suggested',
      decision: { action: 'create' },
      match: { id: LOCAL_CLIENT },
    });
    await approve(refreshed, 'client', 'link');
    expect(
      (await previewCatalogue(bindings(), actor, run, { expectedReviewRevision: 2 }, NOW)).counts,
    ).toMatchObject({ clientsCreated: 0, clientsUpdated: 1 });
  });

  it('reconfirms still-new bulk decisions after unrelated changes while retaining reserved UUIDs', async () => {
    const run = await stage();
    await approve(await analyze(run), 'client', 'create');
    const before = (await analyze(run)).items[0].decision?.localId;
    await localClient(LOCAL_CLIENT, 'Different venture');
    const next = await analyze(run);
    expect(next.items[0].category).toBe('new');
    await approve(next, 'client', 'create');
    expect((await analyze(run)).items[0].decision?.localId).toBe(before);
    expect(
      (await previewCatalogue(bindings(), actor, run, { expectedReviewRevision: 2 }, NOW)).counts
        .clientsCreated,
    ).toBe(1);
  });

  it('invalidates a new-job conclusion when the reviewed parent changes without a local write', async () => {
    await localClient();
    await localClient(LOCAL_CLIENT_B, 'Different client');
    await localJob(LOCAL_JOB, LOCAL_CLIENT_B, 'Annual return', null);
    const run = await stage([{}], [{}]);
    await approve(await analyze(run), 'client', 'link');
    await approve(await analyze(run), 'job', 'create');
    const revision = (await catalogueSource(env.DB)).local_revision;
    await manual(run, [
      { kind: 'client', xpmUuid: CLIENT, action: 'link', localId: LOCAL_CLIENT_B },
    ]);
    expect((await catalogueSource(env.DB)).local_revision).toBe(revision);
    await expect(
      previewCatalogue(bindings(), actor, run, { expectedReviewRevision: 3 }, NOW),
    ).rejects.toMatchObject({ code: 'CATALOGUE_RECONCILIATION_CHANGED' });
    const plan = await analyze(run);
    expect(plan.items.find((item) => item.kind === 'job')).toMatchObject({
      category: 'suggested',
      match: { id: LOCAL_JOB },
    });
    await approve(plan, 'job', 'link');
    expect(
      (await previewCatalogue(bindings(), actor, run, { expectedReviewRevision: 4 }, NOW)).counts
        .jobsUpdated,
    ).toBe(1);
  });

  it('retains explicit manual creates and refuses invalid non-null create provenance', async () => {
    const run = await stage();
    await manual(run, [{ kind: 'client', xpmUuid: CLIENT, action: 'create' }]);
    await localClient();
    expect((await analyze(run)).items[0].category).toBe('reviewed');
    await expect(
      previewCatalogue(bindings(), actor, run, { expectedReviewRevision: 1 }, NOW),
    ).resolves.toMatchObject({ counts: { clientsCreated: 1 } });
    await env.DB.prepare('UPDATE xpm_catalogue_decisions SET local_fingerprint=? WHERE run_id=?')
      .bind('invalid-marker', run)
      .run();
    expect((await analyze(run)).items[0].category).toBe('conflict');
    await expect(
      previewCatalogue(bindings(), actor, run, { expectedReviewRevision: 1 }, NOW),
    ).rejects.toMatchObject({ code: 'CATALOGUE_RECONCILIATION_CHANGED' });
  });

  it('retains the stage expiry and selected-practice fences', async () => {
    const run = await stage();
    await expect(
      catalogueReconciliation(bindings(), actor, run, NOW + 86400000),
    ).rejects.toMatchObject({ code: 'CATALOGUE_EXPIRED' });
    await env.DB.prepare('UPDATE xpm_connection SET connection_revision=8 WHERE id=1').run();
    await expect(analyze(run)).rejects.toMatchObject({ code: 'CONNECTION_CHANGED' });
  });
});

const live = 'https://versatiletimekeeping.com.au';
const liveBindings = (overrides: Partial<CatalogueEnv> = {}) => ({
  ...bindings({
    XPM_REDIRECT_URI: live + '/api/xpm/oauth/callback',
    XPM_TIME_ENABLED: 'false',
    XERO_ENABLED: 'false',
  }),
  XPM_CATALOGUE_ONLY: 'true',
  ...overrides,
});
function linkBody(plan: CatalogueReconciliation, xpmUuids = [CLIENT]) {
  return {
    planHash: plan.planHash,
    expectedReviewRevision: plan.reviewRevision,
    expectedLocalRevision: plan.localRevision,
    xpmUuids,
  };
}
const link = (plan: CatalogueReconciliation, ids?: string[]) =>
  linkClientsForReports(liveBindings(), actor, live, plan.runId, linkBody(plan, ids), NOW);
const countLinks = () =>
  env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_client_links').first('n');

describe('durable client report links without catalogue promotion', () => {
  it('links 201 exact suggestions in two revision-checked batches without changing local clients, jobs or recorded time', async () => {
    const clients = Array.from({ length: 201 }, (_, i) => ({
      id: uuid(3, i + 1),
      name: `Account ${i}`,
    }));
    const rows = clients.map((c, i) => ({
      id: uuid(5, i + 1),
      name: '  ' + c.name.toUpperCase() + '  ',
    }));
    await env.DB.prepare(
      `INSERT INTO clients(id,external_id,source,name,active,created_at,updated_at,synced_at)
      SELECT value->>'$.id','fixture:'||(value->>'$.id'),'csv',value->>'$.name',1,1,1,1 FROM json_each(?)`,
    )
      .bind(JSON.stringify(rows))
      .run();
    await localJob();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO projects(id,name,name_key,created_at) VALUES('historical','Historical','historical',1)",
      ),
      env.DB.prepare(
        `INSERT INTO time_entries(id,project_id,client_id,job_id,start_at,end_at,work_type,billable,
         created_at,updated_at,segment_root_id,original_start_at,original_end_at)
         VALUES('e','historical',?1,?2,?3,?4,'client',1,1,1,'e',?3,?4)`,
      ).bind(LOCAL_CLIENT, LOCAL_JOB, NOW, NOW + 1500000),
    ]);
    const run = await stage(clients, [{}]);
    const frozen = async () =>
      Promise.all(
        [
          'clients',
          'jobs',
          'time_entries',
          'xpm_time_control',
          'xpm_catalogue_items',
          'xpm_connection',
        ].map(
          async (table) =>
            (await env.DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results,
        ),
      );
    const before = await frozen();
    const plan = await analyze(run);
    expect(plan.items.filter((item) => item.reportLinkEligible)).toHaveLength(201);
    await expect(
      link(
        plan,
        clients.map((c) => c.id),
      ),
    ).rejects.toMatchObject({ status: 400 });
    const first = await link(
      plan,
      clients.slice(0, 200).map((c) => c.id),
    );
    expect(first).toMatchObject({
      savedCount: 200,
      run: { state: 'staged', resolvedCount: 200, reviewRevision: 1 },
    });
    const next = await analyze(run);
    expect(next.localRevision).toBe(plan.localRevision + 1);
    expect(next.items[0]).toMatchObject({
      category: 'existing',
      decision: { action: 'existing', localId: LOCAL_CLIENT },
    });
    await expect(link(plan, [clients[200].id])).rejects.toMatchObject({ status: 409 });
    await expect(link(next, [CLIENT])).rejects.toMatchObject({ status: 409 });
    await link(next, [clients[200].id]);
    expect(await countLinks()).toBe(201);
    expect(await catalogueSource(env.DB)).toMatchObject({
      source: 'legacy',
      generation: 0,
      active_run_id: null,
      local_revision: plan.localRevision + 2,
    });
    expect(await frozen()).toEqual(before);
    const report = await groupReportWithStaff(env.DB, {
      tenantId: TENANT,
      clientUuids: [CLIENT],
      from: '2026-12-16',
      to: '2026-12-16',
    });
    expect(report.times.get(CLIENT)).toMatchObject({ localId: LOCAL_CLIENT, billableMs: 1500000 });
    expect(report.staff).toHaveLength(1);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM xpm_catalogue_events WHERE action='clients_linked_for_reports' AND actor_id=? AND run_id=?",
      )
        .bind(actor.id, run)
        .first('n'),
    ).toBe(2);
    expect(
      await env.DB.prepare('SELECT count(*) AS n FROM xpm_catalogue_job_links').first('n'),
    ).toBe(0);
    expect((await analyze(run)).items.find((item) => item.kind === 'job')?.decision).toBeNull();
    await expect(
      manual(run, [{ kind: 'client', xpmUuid: CLIENT, action: 'create' }]),
    ).rejects.toMatchObject({ code: 'CATALOGUE_MAPPING_LOCKED' });
  }, 45_000);

  it('refuses guessed, manually reviewed, stale create, unrecognised and conflicting rows as one unit', async () => {
    await localClient();
    await localClient(LOCAL_CLIENT_B, 'Second');
    await env.DB.prepare("UPDATE clients SET export_code='local' WHERE id=?")
      .bind(LOCAL_CLIENT_B)
      .run();
    const run = await stage(
      [{}, { name: 'Second', exportCode: 'different' }, { name: 'Unrelated venture' }],
      [{}],
    );
    const plan = await analyze(run);
    expect(plan.items[1].category).toBe('suggested');
    expect(plan.items[1].reportLinkEligible).not.toBe(true);
    for (const id of [CLIENT_B, uuid(3, 3), JOB, uuid(8)]) {
      await expect(link(plan, [CLIENT, id])).rejects.toMatchObject({ status: 409 });
    }
    await expect(link(plan, [CLIENT, CLIENT])).rejects.toMatchObject({ status: 400 });
    await approve(plan, 'client', 'create', [uuid(3, 3)]);
    await localClient(uuid(5, 3), 'Unrelated venture');
    await expect(link(await analyze(run), [uuid(3, 3)])).rejects.toMatchObject({ status: 409 });
    await approve(await analyze(run), 'client', 'link', [CLIENT]);
    await expect(link(await analyze(run))).rejects.toMatchObject({ status: 409 });
    expect(await countLinks()).toBe(0);
  });

  it('rejects superseded snapshots and invalidates other open previews without publishing a source switch', async () => {
    await localClient();
    const old = await stage();
    const previous = await analyze(old);
    const run = await stage();
    await expect(link(previous)).rejects.toMatchObject({ status: 409 });
    await approve(previous, 'client', 'link');
    await previewCatalogue(bindings(), actor, old, { expectedReviewRevision: 1 }, NOW);
    expect((await catalogueRun(bindings(), actor, old)).state).toBe('reviewed');
    await link(await analyze(run));
    expect(await catalogueRun(bindings(), actor, old)).toMatchObject({
      state: 'staged',
      preview: null,
      reviewRevision: 2,
    });
    const next = await stage();
    const existing = await analyze(next);
    expect(existing.items[0].reportLinkEligible).not.toBe(true);
    await expect(link(existing)).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    'local',
    'review',
    'connection',
    'digest',
    'source',
    'running sync',
    'delivery',
    'audit',
  ])('rolls back or refuses the entire write on a concurrent %s change', async (change) => {
    await localClient();
    await localClient(LOCAL_CLIENT_B, 'Second');
    const run = await stage([{}, { name: 'Second' }]);
    const plan = await analyze(run);
    let batches = 0;
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            if (++batches === 2) {
              const writes: Record<string, string> = {
                local: 'UPDATE clients SET active=0',
                review: 'UPDATE xpm_catalogue_runs SET review_revision=10',
                connection: 'UPDATE xpm_connection SET connection_revision=9',
                digest: "UPDATE xpm_catalogue_runs SET snapshot_sha256='changed'",
                source: `UPDATE xpm_catalogue_control SET source='xpm',tenant_id='${TENANT}'`,
                'running sync': `UPDATE xpm_catalogue_control SET collection_lease_until=${NOW + 1}`,
                delivery: 'UPDATE xpm_time_control SET paused=0',
                audit:
                  "CREATE TRIGGER client_links_fail BEFORE INSERT ON xpm_catalogue_events BEGIN SELECT RAISE(ABORT,'fixture'); END;",
              };
              await env.DB.exec(writes[change]);
            }
            return env.DB.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    try {
      await expect(
        linkClientsForReports(
          liveBindings({ DB: db }),
          actor,
          live,
          run,
          linkBody(plan, [CLIENT, CLIENT_B]),
          NOW,
        ),
      ).rejects.toMatchObject({ code: 'CATALOGUE_CONFLICT' });
      expect(batches).toBe(2);
      expect(await countLinks()).toBe(0);
      expect(
        await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_decisions').first('n'),
      ).toBe(0);
      expect(
        await env.DB.prepare('SELECT COUNT(*) AS n FROM xpm_catalogue_events').first('n'),
      ).toBe(0);
    } finally {
      if (change === 'audit') await env.DB.exec('DROP TRIGGER IF EXISTS client_links_fail;');
      if (change === 'delivery') await env.DB.exec('UPDATE xpm_time_control SET paused=1;');
    }
  });
});

describe('bulk reconciliation HTTP boundary', () => {
  function app(role = 'admin') {
    const root = new Hono<{ Bindings: CatalogueEnv; Variables: { actor: User } }>();
    root.use('*', async (c, next) => {
      c.set('actor', { ...actor, role } as User);
      await next();
    });
    root.route('/api/xpm-catalogue', xpmCatalogueRoutes({ clock: () => NOW }));
    return root;
  }
  const headers = {
    'Content-Type': 'application/json',
    Cookie: 'timekeeper.csrf=synthetic',
    'x-csrf-token': 'synthetic',
  };
  it('offers immediate links only on the protected live app with matching grant, admin and CSRF', async () => {
    await localClient();
    const guid = '00000001-0000-9000-8000-000000000001';
    const id = await stage([{ id: guid }]);
    const plan = await analyze(id);
    const data = linkBody(plan, [guid]);
    const path = '/api/xpm-catalogue/runs/' + id + '/link-clients';
    const request = { method: 'POST', headers, body: JSON.stringify(data) };
    const endpoint = live + path;
    const available = async (origin: string, cfg: CatalogueEnv) => {
      const res = await app().request(origin + '/api/xpm-catalogue/status', {}, cfg);
      return ((await res.json()) as { canLinkClients: boolean }).canLinkClients;
    };
    for (const [origin, cfg] of [
      [live + '.example.test', liveBindings()],
      ['https://xpm-read-test.versatiletimekeeping.com.au', liveBindings()],
      [live, liveBindings({ XPM_REDIRECT_URI: live + '/other' })],
      [live, liveBindings({ XPM_PILOT_TEAM: '[]' })],
      [live, liveBindings({ XPM_CATALOGUE_ENABLED: 'false' })],
      [live, liveBindings({ XPM_ENABLED: 'false' })],
      [live, liveBindings({ XERO_ENABLED: 'true' })],
      [live, liveBindings({ XPM_TIME_ENABLED: 'true' })],
      [live, liveBindings({ XPM_TIME_ENABLED: undefined })],
    ] as const) {
      expect(await available(origin, cfg)).toBe(false);
      expect((await app().request(origin + path, request, cfg)).status).toBe(403);
    }
    expect(await available(live, liveBindings())).toBe(true);
    expect((await app('employee').request(endpoint, request, liveBindings())).status).toBe(403);
    expect(
      (await app().request(endpoint, { ...request, headers: {} }, liveBindings())).status,
    ).toBe(403);
    for (const extra of [
      { kind: 'client' },
      { localId: LOCAL_CLIENT },
      { action: 'create' },
      { xpmUuids: [guid.slice(1)] },
    ]) {
      expect(
        (
          await app().request(
            endpoint,
            { ...request, body: JSON.stringify({ ...data, ...extra }) },
            liveBindings(),
          )
        ).status,
      ).toBe(400);
    }
    expect(await countLinks()).toBe(0);
    const response = await app().request(endpoint, request, liveBindings());
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ savedCount: 1, run: { id, reviewRevision: 1 } });
    expect(await countLinks()).toBe(1);
  });

  it('resumes and saves staged XPM GUIDs without requiring RFC version or variant bits', async () => {
    const client = '00000001-0000-9000-8000-000000000001';
    const job = '00000002-0000-4000-7000-000000000001';
    const run = await stage(
      [{ id: client }, { id: CLIENT, name: 'Already reviewed' }],
      [{ id: job, parent: client }],
    );
    await manual(run, [{ kind: 'client', xpmUuid: CLIENT, action: 'create' }]);
    const url = `https://runtime.example.test/api/xpm-catalogue/runs/${run}`;
    const read = async () => {
      const response = await app().request(`${url}/reconciliation`, {}, bindings());
      expect(response.status).toBe(200);
      return parseReconciliation(await response.json());
    };
    const first = await read();
    expect(first.counts.client).toMatchObject({ new: 1, reviewed: 1 });
    expect(first.counts.job.parent_pending).toBe(1);
    const next = await app().request(`${url}/items?kind=client&after=${client}`, {}, bindings());
    expect(await next.json()).toMatchObject({ items: [{ xpmUuid: CLIENT }] });

    const saved = await app().request(
      `${url}/reconcile`,
      { method: 'POST', headers, body: JSON.stringify(body(first, 'client', 'create')) },
      bindings(),
    );
    expect(saved.status).toBe(200);
    const second = await read();
    expect(second.counts.job.new).toBe(1);
    const mapped = await app().request(
      `${url}/mappings`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          expectedReviewRevision: second.reviewRevision,
          mappings: [{ kind: 'job', xpmUuid: job, action: 'create' }],
        }),
      },
      bindings(),
    );
    expect(mapped.status).toBe(200);
    expect((await read()).counts.job.reviewed).toBe(1);
  });

  it('rejects malformed XPM identifiers and keeps local UUID validation strict', async () => {
    const run = await stage();
    const root = 'https://runtime.example.test/api/xpm-catalogue';
    const url = `${root}/runs/${run}`;
    const guid = '00000001-0000-9000-8000-000000000001';
    const plan = await analyze(run);
    const malformed = guid.slice(1);
    const item = plan.items[0];
    expect(() =>
      parseReconciliation({ ...plan, items: [{ ...item, xpmUuid: malformed }] }),
    ).toThrow();
    expect(() => parseReconciliation({ ...plan, runId: guid })).toThrow();
    expect(() =>
      parseReconciliation({
        ...plan,
        items: [{ ...item, decision: { action: 'create', localId: guid } }],
      }),
    ).toThrow();
    const local = await app().request(`${root}/local?kind=client&after=${guid}`, {}, bindings());
    expect(local.status).toBe(400);
    const invalid = await app().request(
      `${url}/reconcile`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body(plan, 'client', 'create', [malformed])),
      },
      bindings(),
    );
    expect(invalid.status).toBe(400);
    expect((await catalogueRun(bindings(), actor, run)).reviewRevision).toBe(0);
  });

  it('requires admin identity, CSRF, enabled gates and strict body fields', async () => {
    const run = await stage();
    const url = `https://runtime.example.test/api/xpm-catalogue/runs/${run}`;
    expect((await app('employee').request(`${url}/reconciliation`, {}, bindings())).status).toBe(
      403,
    );
    expect(
      (
        await app().request(
          `${url}/reconciliation`,
          {},
          bindings({ XPM_CATALOGUE_ENABLED: 'false' }),
        )
      ).status,
    ).toBe(503);
    const response = await app().request(`${url}/reconciliation`, {}, bindings());
    expect(response.status).toBe(200);
    const plan = (await response.json()) as CatalogueReconciliation;
    const data = body(plan, 'client', 'create');
    expect(
      (
        await app().request(
          `${url}/reconcile`,
          { method: 'POST', body: JSON.stringify(data) },
          bindings(),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app().request(
          `${url}/reconcile`,
          { method: 'POST', headers, body: JSON.stringify({ ...data, localId: LOCAL_CLIENT }) },
          bindings(),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app().request(
          `${url}/reconcile`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ ...data, xpmUuids: [CLIENT, CLIENT] }),
          },
          bindings(),
        )
      ).status,
    ).toBe(400);
    const saved = await app().request(
      `${url}/reconcile`,
      { method: 'POST', headers, body: JSON.stringify(data) },
      bindings(),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ savedCount: 1, run: { reviewRevision: 1 } });
  });
});
