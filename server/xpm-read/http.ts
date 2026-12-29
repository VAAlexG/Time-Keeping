import { record, XpmReadProblem } from './types';

export const TOKEN_URL = 'https://identity.xero.com/connect/token';
export const CONNECTIONS_URL = 'https://api.xero.com/connections';

/** Bounds memory and rejects XML/HTML instead of interpreting it as an empty list. */
export async function boundedJson(response: Response, maximumBytes = 256 * 1024): Promise<unknown> {
  const contentType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (!contentType || !(contentType === 'application/json' || contentType.endsWith('+json')))
    throw new XpmReadProblem('RESPONSE', 'Xero did not return the requested JSON format.', 502);
  if (!response.body) throw new XpmReadProblem('RESPONSE', 'Xero returned an empty response.', 502);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new XpmReadProblem(
          'RESPONSE_LIMIT',
          'The bounded read-proof response limit was exceeded.',
          502,
        );
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof XpmReadProblem) throw error;
    throw new XpmReadProblem('RESPONSE', 'Xero returned unreadable JSON.', 502);
  } finally {
    reader.releaseLock();
  }
}

export async function send(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    // Manual redirects work on older Worker compatibility dates too.
    // Do not follow a provider redirect with an OAuth credential or write payload.
    response = await fetcher(url, {
      ...init,
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new XpmReadProblem(
      'NETWORK',
      'The Xero request did not complete. No automatic retry was made.',
      503,
    );
  }
  if (
    [301, 302, 303, 307, 308].includes(response.status) ||
    response.redirected ||
    response.type === 'opaqueredirect'
  ) {
    if (response.body && !response.body.locked) {
      await response.body.cancel().catch(() => undefined);
    }
    throw new XpmReadProblem('XERO_HTTP', 'Xero returned an unexpected redirect.', 502);
  }
  return response;
}

export function retrySeconds(response: Response, now: number): number {
  const value = response.headers.get('Retry-After');
  const seconds =
    value && /^\d+$/.test(value)
      ? Number(value)
      : value
        ? Math.ceil((Date.parse(value) - now) / 1000)
        : 60;
  return Math.min(86400, Math.max(1, Number.isFinite(seconds) ? seconds : 60));
}

export function requireSuccess(response: Response, now: number): void {
  if (response.status === 429)
    throw new XpmReadProblem(
      'RATE_LIMIT',
      'Xero requested a pause before another read.',
      429,
      retrySeconds(response, now),
    );
  if (!response.ok)
    throw new XpmReadProblem(
      'XERO_HTTP',
      `Xero returned HTTP ${response.status}. Check the connection and approved permissions.`,
      502,
    );
}

/** Validate only the documented envelope; never guess entity fields or follow pagination URLs. */
export function proofEnvelope(body: unknown, resource: 'clients' | 'jobs') {
  if (!record(body) || body.status !== 'OK' || !Array.isArray(body[resource]))
    throw new XpmReadProblem(
      'RESPONSE',
      `Xero returned an invalid ${resource} proof envelope.`,
      502,
    );
  const items = body[resource];
  if (items.length > 5000 || items.some((item) => !record(item)))
    throw new XpmReadProblem(
      'RESPONSE',
      `Xero returned an invalid or excessive ${resource} result.`,
      502,
    );
  if (items.some((item) => Object.keys(item).length !== 0))
    throw new XpmReadProblem(
      'PROJECTION',
      'Xero did not honour the requested empty field projection. No entity data was retained.',
      502,
    );
  if (body.pagination !== undefined && !record(body.pagination))
    throw new XpmReadProblem('RESPONSE', 'Xero returned invalid pagination metadata.', 502);
  return { count: items.length, paginationPresent: body.pagination !== undefined };
}
