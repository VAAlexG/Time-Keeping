import { boundedJson, requireSuccess, send } from '../xpm-read/http';
import { record, requireUuid, XpmProblem } from '../xpm/types';

const GROUP_URL = 'https://api.xero.com/practicemanager/3.1/clientgroup.api/';
const MAX_GROUPS = 40;
const MAX_MEMBERSHIPS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const CONCURRENCY = 3;

type Phase = 'list' | 'detail';
type Identity = { uuid: string; name: string };
export type XpmGroup = Identity & { clients: Identity[] };

interface Options {
  fetcher?: typeof fetch;
  clock?: () => number;
  beforeRequest?: () => Promise<void>;
  afterResponse?: (response: Response) => Promise<void>;
}

function invalid(phase: Phase, reason: string): never {
  throw new XpmProblem(
    phase === 'list' ? 'GROUP_LIST_RESPONSE' : 'GROUP_DETAIL_RESPONSE',
    `The XPM client group ${phase} response ${reason}.`,
    502,
  );
}

function limit(phase: Phase, reason: string): never {
  throw new XpmProblem(
    'GROUP_LIMIT',
    `The XPM client group ${phase} exceeded ${reason}. No partial result was saved.`,
    502,
  );
}

function fields(value: Record<string, unknown>, allowed: string[], phase: Phase) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    invalid(phase, 'included unsupported fields or pagination');
}

function identity(value: unknown, phase: Phase, member = false): Identity {
  if (!record(value)) invalid(phase, 'contained an invalid record');
  if (member) fields(value, ['uuid', 'name'], phase);
  else {
    fields(
      value,
      phase === 'list' ? ['uuid', 'name', 'taxable'] : ['uuid', 'name', 'taxable', 'clients'],
      phase,
    );
    if (value.taxable !== undefined && value.taxable !== 'Yes' && value.taxable !== 'No')
      invalid(phase, 'contained an invalid taxable flag');
  }
  const { name } = value;
  if (typeof name !== 'string' || !name.trim() || name.length > 512 || /\p{Cc}/u.test(name))
    invalid(phase, member ? 'contained an invalid client name' : 'contained an invalid group name');
  try {
    return { uuid: requireUuid(value.uuid), name };
  } catch {
    invalid(phase, member ? 'contained an invalid client UUID' : 'contained an invalid group UUID');
  }
}

function uniqueSorted(rows: unknown[], phase: Phase): Identity[] {
  const seen = new Set<string>();
  const result = rows.map((item) => {
    const row = identity(item, phase, phase === 'detail');
    if (seen.has(row.uuid)) invalid(phase, 'contained duplicate UUIDs');
    seen.add(row.uuid);
    return row;
  });
  return result.sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0));
}

/** Read memberships only. The caller verifies the selected practice and persists any throttle. */
export async function fetchXpmGroups(
  auth: { accessToken: string; tenantId: string },
  options: Options = {},
): Promise<XpmGroup[]> {
  if (
    !record(auth) ||
    typeof auth.accessToken !== 'string' ||
    auth.accessToken.length > 16_384 ||
    !/^[a-z0-9._~+/-]+=*$/i.test(auth.accessToken)
  )
    throw new XpmProblem('GROUP_AUTH', 'A validated XPM connection is required.');
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    'Xero-Tenant-Id': requireUuid(auth.tenantId),
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  let totalBytes = 0;
  async function get(group?: Identity) {
    const phase = group ? 'detail' : 'list';
    const url = new URL(group ? `get/${group.uuid}` : 'list', GROUP_URL);
    url.searchParams.set('fields', group ? 'uuid,name,clients.uuid,clients.name' : 'uuid,name');
    await options.beforeRequest?.();
    const response = await send(options.fetcher ?? fetch, url.href, { method: 'GET', headers });
    try {
      await options.afterResponse?.(response);
      requireSuccess(response, (options.clock ?? Date.now)());
      if (response.status !== 200 || response.headers.has('Content-Range'))
        invalid(phase, 'was incomplete');
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }

    const counted = response.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_TOTAL_BYTES) limit(phase, 'the total response size limit');
          controller.enqueue(chunk);
        },
      }),
    );
    let body: unknown;
    try {
      body = await boundedJson(
        new Response(counted ?? null, { headers: response.headers }),
        MAX_RESPONSE_BYTES,
      );
    } catch (error) {
      await counted?.cancel().catch(() => undefined);
      if (error instanceof XpmProblem && error.code === 'GROUP_LIMIT') throw error;
      if (error instanceof XpmProblem && error.code === 'RESPONSE_LIMIT')
        limit(phase, 'the response size limit');
      invalid(phase, 'was not readable JSON');
    }
    if (!record(body) || body.status !== 'OK') invalid(phase, 'did not confirm success');
    fields(body, ['status', group ? 'group' : 'groups'], phase);
    return body;
  }

  const list = await get();
  if (!Array.isArray(list.groups)) invalid('list', 'did not include the groups array');
  if (list.groups.length > MAX_GROUPS) limit('list', `${MAX_GROUPS} groups`);
  const groups = uniqueSorted(list.groups, 'list');
  let memberships = 0;
  async function detail(group: Identity): Promise<XpmGroup> {
    const body = await get(group);
    const current = identity(body.group, 'detail');
    if (current.uuid !== group.uuid || current.name !== group.name)
      invalid('detail', 'did not match the listed group');
    if (!record(body.group) || !Array.isArray(body.group.clients))
      invalid('detail', 'did not include the clients array');
    memberships += body.group.clients.length;
    if (memberships > MAX_MEMBERSHIPS) limit('detail', `${MAX_MEMBERSHIPS} memberships`);
    return { ...current, clients: uniqueSorted(body.group.clients, 'detail') };
  }

  const result: XpmGroup[] = [];
  // Drain each wave, including all throttle hooks, before any error leaves the collector.
  for (let offset = 0; offset < groups.length; offset += CONCURRENCY) {
    const wave = await Promise.allSettled(groups.slice(offset, offset + CONCURRENCY).map(detail));
    let failure: XpmProblem | undefined;
    for (const item of wave) {
      if (item.status === 'fulfilled') {
        result.push(item.value);
        continue;
      }
      const problem =
        item.reason instanceof XpmProblem
          ? item.reason
          : new XpmProblem(
              'GROUP_DETAIL_RESPONSE',
              'The XPM client group detail check failed.',
              502,
            );
      if (!failure || problem.retryAfterSeconds > failure.retryAfterSeconds) failure = problem;
    }
    if (failure) throw failure;
  }
  return result;
}
