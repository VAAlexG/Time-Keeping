import { fetchActiveClientIds } from '../xpm-catalogue/catalogue';
import { accessToken, parsePracticeChoices } from '../xpm/oauth';
import { requireAdmin, type XpmActor, type XpmEnv, XpmProblem } from '../xpm/types';
import { boundedJson, CONNECTIONS_URL, requireSuccess, retrySeconds, send } from '../xpm-read/http';
import { fetchXpmGroups } from './collector';
import { groupReportWithStaff } from './report';
import type { GroupMember, GroupOption, GroupReport } from './types';

const LEASE_MS = 5 * 60_000;
const CURRENT = `x.id=1 AND x.connected=1 AND x.reconnect_required=0`;
const SAME = `s.tenant_id=x.tenant_id AND s.connection_id=x.connection_id
  AND s.connection_revision=x.connection_revision`;

export function groupsEnabled(env: XpmEnv) {
  return env.XPM_ENABLED === 'true' && env.XPM_CATALOGUE_ENABLED === 'true';
}

function changed(): never {
  throw new XpmProblem(
    'GROUP_CHANGED',
    'The practice or groups changed, or a sync is in progress. Refresh groups before continuing.',
    409,
  );
}

export async function readGroups(
  env: XpmEnv,
  range: { from: string; to: string },
): Promise<GroupReport> {
  const enabled = groupsEnabled(env);
  const state = enabled
    ? await env.DB.prepare(
        `SELECT x.tenant_id, x.connection_revision, s.revision, s.synced_at, s.groups_json
       FROM xpm_connection x LEFT JOIN xpm_client_groups s ON s.id=1 AND ${SAME}
       WHERE ${CURRENT}`,
      ).first<{
        tenant_id: string;
        connection_revision: number;
        revision: number | null;
        synced_at: number | null;
        groups_json: string | null;
      }>()
    : null;
  const groups: { uuid: string; name: string; clients: Omit<GroupMember, 'time'>[] }[] = JSON.parse(
    state?.groups_json ?? '[]',
  );
  const { times, staff } = await groupReportWithStaff(env.DB, {
    ...range,
    tenantId: state?.tenant_id ?? '',
    clientUuids: groups.flatMap((group) => group.clients.map((client) => client.uuid)),
  });
  if (
    state?.revision &&
    !(await env.DB.prepare(
      `SELECT 1 FROM xpm_connection x JOIN xpm_client_groups s ON s.id=1 AND ${SAME}
      WHERE ${CURRENT} AND x.tenant_id=? AND x.connection_revision=? AND s.revision=?`,
    )
      .bind(state.tenant_id, state.connection_revision, state.revision)
      .first())
  )
    changed();
  return {
    ...range,
    enabled,
    staff,
    connectionRevision: state?.connection_revision ?? null,
    revision: state?.revision ?? 0,
    syncedAt: state?.synced_at ?? null,
    groups: groups.map((group) => ({
      ...group,
      clients: group.clients.map((client) => ({
        ...client,
        time: times.get(client.uuid) ?? null,
      })),
    })),
  };
}

// Staff may filter only the currently selectable, linked clients. This query never
// exposes unlinked members, historical clients, group-only names or report data.
export async function groupOptions(env: XpmEnv) {
  const groups = new Map<string, GroupOption>();
  let generation: number | null = null;
  if (groupsEnabled(env)) {
    const { results } = await env.DB.prepare(
      `SELECT a.generation, g.value->>'uuid' AS uuid, g.value->>'name' AS name, c.id AS clientId
       FROM xpm_connection x JOIN xpm_client_groups s ON s.id=1 AND ${SAME}
       JOIN xpm_catalogue_control a ON a.id=1 AND a.source='xpm' AND a.tenant_id=x.tenant_id
       JOIN json_each(s.groups_json) g JOIN json_each(g.value,'$.clients') m
       JOIN xpm_catalogue_client_links l ON l.tenant_id=x.tenant_id
          AND l.last_seen_run_id=a.active_run_id AND l.client_uuid=(m.value->>'uuid')
       JOIN clients c ON c.id=l.client_id AND c.active=1
       WHERE ${CURRENT} AND json_type(m.value,'$.active')='true' ORDER BY name COLLATE NOCASE,uuid,c.id`,
    ).all<{ generation: number; uuid: string; name: string; clientId: string }>();
    for (const row of results) {
      generation = row.generation;
      const option = groups.get(row.uuid) ?? {
        uuid: row.uuid,
        name: row.name,
        clientIds: [] as string[],
      };
      option.clientIds.push(row.clientId);
      groups.set(row.uuid, option);
    }
  }
  return { groups: [...groups.values()], generation };
}

export async function syncGroups(
  env: XpmEnv,
  actor: XpmActor,
  input: { expectedConnectionRevision: number; expectedRevision: number },
  fetcher: typeof fetch = fetch,
  clock: () => number = Date.now,
) {
  requireAdmin(actor);
  if (!groupsEnabled(env))
    throw new XpmProblem('GROUP_DISABLED', 'Client group sync is disabled.', 503);
  const lease = crypto.randomUUID(),
    now = clock();
  const { expectedConnectionRevision, expectedRevision } = input;
  const claimed = await env.DB.prepare(
    `UPDATE xpm_client_groups SET lease_id=?, lease_until=?
     WHERE id=1 AND lease_until<=? AND revision=? AND EXISTS (
       SELECT 1 FROM xpm_connection x WHERE ${CURRENT} AND x.connection_revision=?
     ) RETURNING id`,
  )
    .bind(lease, now + LEASE_MS, now, expectedRevision, expectedConnectionRevision)
    .first();
  if (!claimed) changed();
  let saved = false;
  try {
    const auth = await accessToken(env, fetcher, clock);
    if (auth.connectionRevision !== expectedConnectionRevision) changed();
    const key = [auth.tenantId, auth.connectionId, auth.connectionRevision];
    const practice = `${CURRENT} AND x.tenant_id=? AND x.connection_id=? AND x.connection_revision=?`;
    const beforeRequest = async () => {
      const at = clock();
      const current = await env.DB.prepare(
        `SELECT x.throttle_until FROM xpm_connection x,xpm_client_groups s
         WHERE ${practice} AND s.id=1 AND s.lease_id=? AND s.lease_until>?`,
      )
        .bind(...key, lease, at)
        .first<{ throttle_until: number }>();
      if (!current) changed();
      if (current.throttle_until > at)
        throw new XpmProblem(
          'RATE_LIMIT',
          'Xero reads are paused until the retry time.',
          429,
          Math.ceil((current.throttle_until - at) / 1000),
        );
    };
    const afterResponse = async (response: Response) => {
      const at = clock();
      if (response.status === 429)
        await env.DB.prepare(
          'UPDATE xpm_connection SET throttle_until=MAX(throttle_until,?) WHERE id=1 AND connection_revision=?',
        )
          .bind(at + retrySeconds(response, at) * 1000, auth.connectionRevision)
          .run();
      if (response.status === 401)
        await env.DB.prepare(
          'UPDATE xpm_connection SET expires_at=0 WHERE id=1 AND connection_revision=? AND token_revision=?',
        )
          .bind(auth.connectionRevision, auth.tokenRevision)
          .run();
    };
    await beforeRequest();
    const available = await send(fetcher, CONNECTIONS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${auth.token}`, Accept: 'application/json' },
    });
    let choices: ReturnType<typeof parsePracticeChoices>;
    try {
      await afterResponse(available);
      requireSuccess(available, clock());
      choices = parsePracticeChoices(await boundedJson(available));
    } catch (error) {
      await available.body?.cancel().catch(() => undefined);
      throw error;
    }
    if (
      !choices.some(
        (item) => item.tenantId === auth.tenantId && item.connectionId === auth.connectionId,
      )
    ) {
      await env.DB.prepare(
        'UPDATE xpm_connection SET reconnect_required=1 WHERE id=1 AND connection_revision=?',
      )
        .bind(auth.connectionRevision)
        .run();
      throw new XpmProblem(
        'PRACTICE_REVOKED',
        'The selected Practice Manager connection is no longer available.',
        409,
      );
    }
    const groups = await fetchXpmGroups(
      { accessToken: auth.token, tenantId: auth.tenantId },
      { fetcher, clock, beforeRequest, afterResponse },
    );
    // Group details can include members absent from Partner Hub's active client list.
    // Read that list independently, discard its fields and keep all group memberships.
    const activeIds = groups.some((group) => group.clients.length)
      ? await fetchActiveClientIds(
          { ...auth, scopeProfile: 'runtime' },
          { fetcher, clock, beforeRequest, afterResponse },
        )
      : new Set<string>();
    const json = JSON.stringify(
      groups.map((group) => ({
        ...group,
        clients: group.clients.map((client) => ({ ...client, active: activeIds.has(client.uuid) })),
      })),
    );
    if (new TextEncoder().encode(json).byteLength > 1572864)
      throw new XpmProblem(
        'GROUP_LIMIT',
        'The complete directory exceeds the storage limit. No partial result was saved.',
        502,
      );
    const finished = clock();
    const published = await env.DB.prepare(
      `UPDATE xpm_client_groups SET tenant_id=?,connection_id=?,connection_revision=?,
        revision=revision+1,synced_at=?,synced_by=?,groups_json=?,lease_id=NULL,lease_until=0
       WHERE id=1 AND lease_id=? AND lease_until>? AND revision=?
       AND EXISTS(SELECT 1 FROM xpm_connection x WHERE ${practice}) RETURNING revision`,
    )
      .bind(...key, finished, actor.id, json, lease, finished, expectedRevision, ...key)
      .first();
    if (!published) changed();
    saved = true;
    return { success: true };
  } finally {
    if (!saved)
      await env.DB.prepare(
        'UPDATE xpm_client_groups SET lease_id=NULL,lease_until=0 WHERE id=1 AND lease_id=?',
      )
        .bind(lease)
        .run();
  }
}
