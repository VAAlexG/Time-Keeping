import { boundedJson, requireSuccess, send } from '../xpm-read/http';
import { record, requireUuid, verifiedScopes, XpmReadProblem } from '../xpm-read/types';
import { verifiedScopes as verifiedRuntimeScopes } from '../xpm/types';
import type {
  CatalogueAuth,
  CatalogueClient,
  CatalogueCurrentJob,
  CatalogueLimits,
  CatalogueSnapshot,
} from './types';

const CLIENT_URL = 'https://api.xero.com/practicemanager/3.1/client.api/paged-list';
const JOB_URL = 'https://api.xero.com/practicemanager/3.1/job.api/current';
const CLIENT_DETAIL_URL = 'https://api.xero.com/practicemanager/3.1/client.api/get/';
const MAX_PARENT_LOOKUPS = 10;
export const CLIENT_FIELDS = 'uuid,name,clientCode,exportCode,isArchived,isDeleted';
export const CURRENT_JOB_FIELDS = 'id,uuid,name,state,client.uuid,client.name';

export const DEFAULT_CATALOGUE_LIMITS: Readonly<CatalogueLimits> = Object.freeze({
  pageSize: 200,
  maxClientPages: 50,
  maxClients: 10_000,
  maxCurrentJobs: 10_000,
  maxResponseBytes: 4 * 1024 * 1024,
  maxTotalResponseBytes: 16 * 1024 * 1024,
});

const CLIENT_KEYS = CLIENT_FIELDS.split(',');
const JOB_KEYS = ['id', 'uuid', 'name', 'state', 'client'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /\p{Cc}/u;

function invalid(message = 'XPM returned an invalid catalogue response.'): never {
  throw new XpmReadProblem('CATALOGUE_RESPONSE', message, 502);
}

function limit(): never {
  throw new XpmReadProblem(
    'CATALOGUE_LIMIT',
    'The bounded catalogue read was not complete. No partial snapshot is available.',
    502,
  );
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new XpmReadProblem(
      'CATALOGUE_PROJECTION',
      'XPM returned fields or metadata outside the supported catalogue projection.',
      502,
    );
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value))
    invalid('XPM did not return the required catalogue UUIDs. No identity was inferred.');
  return value.toLowerCase();
}

function text(value: unknown, maximum: number, empty = false): string {
  if (
    typeof value !== 'string' ||
    value.length > maximum ||
    CONTROL.test(value) ||
    (!empty && !value.trim())
  )
    invalid('XPM returned an invalid required catalogue field.');
  return value;
}

function optionalText(value: unknown, maximum: number, empty = false): string | null {
  return value === undefined ? null : text(value, maximum, empty);
}

function activeFlag(value: unknown): false | null {
  if (value === undefined) return null;
  if (value === 'Yes')
    throw new XpmReadProblem(
      'CATALOGUE_SCOPE',
      'XPM returned an archived or deleted client in the active-client endpoint.',
      502,
    );
  if (value !== 'No') invalid('XPM returned an unsupported client archive/delete flag.');
  return false;
}

function parseClient(value: unknown): CatalogueClient {
  if (!record(value)) invalid();
  keys(value, CLIENT_KEYS);
  return Object.freeze({
    clientUuid: uuid(value.uuid),
    name: text(value.name, 512),
    clientCode: optionalText(value.clientCode, 255, true),
    exportCode: optionalText(value.exportCode, 255, true),
    isArchived: activeFlag(value.isArchived),
    isDeleted: activeFlag(value.isDeleted),
  });
}

function parseJob(value: unknown): CatalogueCurrentJob {
  if (!record(value) || !record(value.client)) invalid();
  keys(value, JOB_KEYS);
  keys(value.client, ['uuid', 'name']);
  const jobNumber = text(value.id, 128);
  if (jobNumber !== jobNumber.trim()) invalid('XPM returned an ambiguous job number.');
  return Object.freeze({
    jobUuid: uuid(value.uuid),
    jobNumber,
    name: text(value.name, 512),
    // Current-job membership comes from the endpoint, not a guessed list of state labels.
    state: optionalText(value.state, 128),
    clientUuid: uuid(value.client.uuid),
    clientName: text(value.client.name, 512),
  });
}

/** Bounded administrator-facing explanation, not a provider body or a partial snapshot. */
function coverageProblem(jobs: readonly CatalogueCurrentJob[], reason: string): never {
  const parents = new Set(jobs.map((job) => job.clientUuid));
  const refs = jobs
    .map((job) => job.jobNumber)
    .filter((number) => /^[A-Za-z0-9_-]{1,32}$/.test(number))
    .slice(0, 5);
  const detail = refs.length ? ` Example job references: ${refs.join(', ')}.` : '';
  throw new XpmReadProblem(
    'CATALOGUE_UNRESOLVED_CLIENT',
    `${jobs.length} current job(s) refer to ${parents.size} missing client(s). ${reason}${detail} No catalogue was staged.`,
    502,
  );
}

function envelope(body: unknown, resource: 'clients' | 'jobs'): Record<string, unknown> {
  if (!record(body) || body.status !== 'OK' || !Array.isArray(body[resource]))
    invalid('XPM did not confirm a successful catalogue response.');
  keys(body, resource === 'clients' ? ['status', 'clients', 'pagination'] : ['status', 'jobs']);
  return body;
}

/** Parse a returned link only as metadata. Requests are always reconstructed at CLIENT_URL. */
function pageLink(value: unknown, pageSize: number, first: boolean): string | null {
  if (typeof value !== 'string' || value.length > 4096) invalid('Invalid XPM pagination link.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalid('Invalid XPM pagination link.');
  }
  const endpoint = new URL(CLIENT_URL);
  if (
    url.origin !== endpoint.origin ||
    url.pathname !== endpoint.pathname ||
    url.username ||
    url.password ||
    url.hash
  )
    invalid('XPM pagination did not stay on the approved client endpoint.');
  const allowed = ['pageSize', 'pageToken', 'fields'];
  if (
    [...url.searchParams.keys()].some((key) => !allowed.includes(key)) ||
    allowed.some((key) => url.searchParams.getAll(key).length > 1) ||
    url.searchParams.get('pageSize') !== String(pageSize) ||
    (url.searchParams.has('fields') && url.searchParams.get('fields') !== CLIENT_FIELDS)
  )
    invalid('XPM pagination changed the bounded request parameters.');
  const token = url.searchParams.get('pageToken');
  if (first) {
    if (token !== null) invalid('XPM returned an invalid first-page link.');
    return null;
  }
  if (token === null || !token.trim() || token.length > 2048 || CONTROL.test(token))
    invalid('XPM did not return a usable continuation token.');
  return token;
}

function nextPage(body: Record<string, unknown>, pageSize: number): string | null {
  if (!record(body.pagination) || !record(body.pagination.links))
    invalid('XPM did not return the pagination evidence required for a complete traversal.');
  keys(body.pagination, ['links']);
  keys(body.pagination.links, ['first', 'next']);
  pageLink(body.pagination.links.first, pageSize, true);
  return body.pagination.links.next === undefined
    ? null
    : pageLink(body.pagination.links.next, pageSize, false);
}

function limitsFrom(overrides: Partial<CatalogueLimits> | undefined): CatalogueLimits {
  if (overrides !== undefined && !record(overrides))
    throw new XpmReadProblem('CATALOGUE_CONFIG', 'Invalid catalogue read limits.');
  const limits = { ...DEFAULT_CATALOGUE_LIMITS, ...overrides };
  const maxima = { ...DEFAULT_CATALOGUE_LIMITS, pageSize: 500 };
  if (
    Object.keys(limits).some((key) => !Object.hasOwn(maxima, key)) ||
    (Object.keys(maxima) as (keyof CatalogueLimits)[]).some(
      (key) => !Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > maxima[key],
    )
  )
    throw new XpmReadProblem(
      'CATALOGUE_CONFIG',
      'Catalogue read limits are outside the allowed bounds.',
    );
  return limits;
}

function authFrom(input: CatalogueAuth): CatalogueAuth {
  if (
    !record(input) ||
    typeof input.token !== 'string' ||
    input.token.length > 16_384 ||
    !/^[a-z0-9._~+/-]+=*$/i.test(input.token) ||
    !Number.isSafeInteger(input.connectionRevision) ||
    input.connectionRevision < 1 ||
    (input.scopeProfile !== undefined &&
      input.scopeProfile !== 'read' &&
      input.scopeProfile !== 'runtime') ||
    !Array.isArray(input.scopes) ||
    input.scopes.some((scope) => typeof scope !== 'string' || /\s/.test(scope))
  )
    throw new XpmReadProblem(
      'CATALOGUE_AUTH',
      'A validated server-side XPM read connection is required.',
    );
  const grant = input.scopes.join(' ');
  const scopes =
    input.scopeProfile === 'runtime'
      ? verifiedRuntimeScopes(grant, input.catalogueOnly)
      : verifiedScopes(grant);
  return {
    token: input.token,
    tenantId: requireUuid(input.tenantId),
    connectionId: requireUuid(input.connectionId),
    connectionRevision: input.connectionRevision,
    scopes,
  };
}

interface Options {
  fetcher?: typeof fetch;
  clock?: () => number;
  /** Limits may be reduced; only pageSize may increase, to XPM's documented maximum of 500. */
  limits?: Partial<CatalogueLimits>;
  /** Internal orchestration hooks. They cannot change URLs, methods or projections. */
  beforeRequest?: () => Promise<void>;
  afterResponse?: (response: Response) => Promise<void>;
}

// The catalogue continues with job reads using the same request and byte budgets.
async function fetchClientPages(input: CatalogueAuth, options: Options) {
  const auth = authFrom(input);
  const limits = limitsFrom(options.limits);
  const fetcher = options.fetcher ?? fetch;
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const usage = { requests: 0, responseBytes: 0 };
  async function get(url: string, allowNotFound = false): Promise<unknown> {
    await options.beforeRequest?.();
    usage.requests++;
    const response = await send(fetcher, url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Xero-Tenant-Id': auth.tenantId,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    });
    try {
      await options.afterResponse?.(response);
      if (allowNotFound && response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      // Sample at receipt; Retry-After HTTP dates must not use a stale collection-start time.
      requireSuccess(response, clock());
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
    const counted = response.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          usage.responseBytes += chunk.byteLength;
          if (usage.responseBytes > limits.maxTotalResponseBytes) limit();
          controller.enqueue(chunk);
        },
      }),
    );
    try {
      return await boundedJson(
        new Response(counted ?? null, { headers: response.headers }),
        limits.maxResponseBytes,
      );
    } catch (error) {
      // Format validation can fail before boundedJson acquires a reader.
      // Release the counted stream (and its upstream body) on that path too.
      await counted?.cancel().catch(() => undefined);
      if (error instanceof XpmReadProblem && error.code === 'RESPONSE_LIMIT') limit();
      throw error;
    }
  }

  const clients: CatalogueClient[] = [];
  const clientIds = new Set<string>();
  const continuations = new Set<string>();
  let token: string | null = null;
  let clientPages = 0;
  do {
    if (clientPages >= limits.maxClientPages) limit();
    const url = new URL(CLIENT_URL);
    url.searchParams.set('pageSize', String(limits.pageSize));
    url.searchParams.set('fields', CLIENT_FIELDS);
    if (token !== null) url.searchParams.set('pageToken', token);
    const body = envelope(await get(url.toString()), 'clients');
    const items = body.clients as unknown[];
    if (items.length > limits.pageSize || clients.length + items.length > limits.maxClients)
      limit();
    const next = nextPage(body, limits.pageSize);
    if (next !== null && (!items.length || continuations.has(next)))
      invalid('XPM returned an empty intermediate page or a repeated continuation.');
    for (const item of items) {
      const client = parseClient(item);
      if (clientIds.has(client.clientUuid))
        throw new XpmReadProblem(
          'CATALOGUE_DUPLICATE',
          'XPM returned duplicate client identities.',
          502,
        );
      clientIds.add(client.clientUuid);
      clients.push(client);
    }
    clientPages++;
    token = next;
    if (token !== null) continuations.add(token);
  } while (token !== null);

  return { auth, limits, clock, startedAt, usage, get, clients, clientIds, clientPages };
}

/** Group membership is compared only with the complete active list, without job or parent reads. */
export async function fetchActiveClientIds(
  input: CatalogueAuth,
  options: Options = {},
): Promise<Set<string>> {
  if (input?.scopeProfile !== 'runtime')
    throw new XpmReadProblem('CATALOGUE_AUTH', 'The XPM runtime grant is required.');
  const { clientIds } = await fetchClientPages(input, {
    ...options,
    async afterResponse(response) {
      await options.afterResponse?.(response);
      if (response.ok && (response.status !== 200 || response.headers.has('Content-Range')))
        invalid('XPM returned an incomplete active client page.');
    },
  });
  return clientIds;
}

/**
 * Internal, read-only transport and validation; it is not an authorisation or database boundary.
 * The future caller must enforce admin/gate, connection rechecks, persisted throttle and staging
 * generation fences. A failure exposes neither a partial snapshot nor provider response bodies.
 */
export async function fetchXpmCatalogue(
  input: CatalogueAuth,
  options: Options = {},
): Promise<CatalogueSnapshot> {
  const { auth, limits, clock, startedAt, usage, get, clients, clientIds, clientPages } =
    await fetchClientPages(input, options);
  const jobsUrl = new URL(JOB_URL);
  jobsUrl.searchParams.set('detailed', 'true');
  jobsUrl.searchParams.set('fields', CURRENT_JOB_FIELDS);
  const body = envelope(await get(jobsUrl.toString()), 'jobs');
  const items = body.jobs as unknown[];
  if (items.length > limits.maxCurrentJobs) limit();
  const currentJobs: CatalogueCurrentJob[] = [];
  const jobIds = new Set<string>();
  const jobNumbers = new Set<string>();
  for (const item of items) {
    const job = parseJob(item);
    if (jobIds.has(job.jobUuid) || jobNumbers.has(job.jobNumber))
      throw new XpmReadProblem(
        'CATALOGUE_DUPLICATE',
        'XPM returned duplicate job identities or numbers.',
        502,
      );
    jobIds.add(job.jobUuid);
    jobNumbers.add(job.jobNumber);
    currentJobs.push(job);
  }

  const missingJobs = currentJobs.filter((job) => !clientIds.has(job.clientUuid));
  const missingIds = [...new Set(missingJobs.map((job) => job.clientUuid))];
  if (missingIds.length && input.scopeProfile !== 'runtime')
    throw new XpmReadProblem(
      'CATALOGUE_UNRESOLVED_CLIENT',
      'A current job refers to a client outside this client snapshot. Resolve that coverage before staging.',
      502,
    );
  if (
    missingIds.length > MAX_PARENT_LOOKUPS ||
    (missingIds.length > 0 &&
      (usage.requests + missingIds.length > limits.maxClientPages + 1 ||
        clients.length + missingIds.length > limits.maxClients))
  )
    coverageProblem(missingJobs, 'Individual verification would exceed the bounded read limits.');

  // Only a validated job parent UUID may determine a supplemental read.
  // Never infer a client from the job label or expose an archived client as active.
  for (const id of missingIds) {
    const url = new URL(id, CLIENT_DETAIL_URL);
    url.searchParams.set('fields', CLIENT_FIELDS);
    const detail = await get(url.toString(), true);
    const affected = missingJobs.filter((job) => job.clientUuid === id);
    if (!record(detail) || detail.status !== 'OK' || !record(detail.client))
      coverageProblem(affected, 'XPM did not confirm the missing client by UUID.');
    keys(detail, ['status', 'client']);
    const item = detail.client;
    keys(item, CLIENT_KEYS);
    if (uuid(item.uuid) !== id)
      coverageProblem(affected, 'The individual client response did not match the requested UUID.');
    if (item.isArchived !== 'No' || item.isDeleted !== 'No')
      coverageProblem(affected, 'The client is archived, deleted or not confirmed active.');
    const client = parseClient(item);
    clientIds.add(client.clientUuid);
    clients.push(client);
  }

  return Object.freeze({
    schemaVersion: 1,
    source: 'xpm',
    tenantType: 'PRACTICEMANAGER',
    tenantId: auth.tenantId,
    connectionId: auth.connectionId,
    connectionRevision: auth.connectionRevision,
    scope: Object.freeze({ clients: 'nonArchivedNonDeleted', jobs: 'current' }),
    endpointTraversalComplete: true,
    pointInTime: false,
    authoritativeForDeactivation: false,
    startedAt,
    completedAt: clock(),
    clientPages,
    supplementalClientReads: missingIds.length,
    requests: usage.requests,
    responseBytes: usage.responseBytes,
    clients: Object.freeze(clients),
    currentJobs: Object.freeze(currentJobs),
  });
}
