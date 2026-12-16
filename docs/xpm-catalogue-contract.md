# XPM catalogue foundation

The `catalogue.ts` transport fetches and validates a complete **in-memory snapshot of two limited endpoint scopes**. It has no database writes, scheduler or promotion behavior. The separate [runtime workflow](xpm-catalogue-runtime.md) stages and reviews this result before an explicitly gated catalogue promotion. The existing counts-only read proof remains separate. Tests use synthetic responses; live response shape and coverage remain to be verified.

## Request and identity contract

| Collection | Fixed GET endpoint                                                       | Selected fields                                        | Coverage                                                                           |
| ---------- | ------------------------------------------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Clients    | `https://api.xero.com/practicemanager/3.1/client.api/paged-list`         | `uuid,name,clientCode,exportCode,isArchived,isDeleted` | Non-archived, non-deleted clients, traversed using the returned continuation token |
| Jobs       | `https://api.xero.com/practicemanager/3.1/job.api/current?detailed=true` | `id,uuid,name,state,client.uuid,client.name`           | Current jobs only; this endpoint has no documented pagination parameters           |

`clientUuid` and `jobUuid` identify their respective XPM entities. `jobNumber` preserves the human job number returned in `id`. Codes and names are labels, never matching keys. The job's parent is the nested `client.uuid`; a human number is never substituted for a UUID. UUIDs are normalised to lowercase. Duplicate client UUIDs, job UUIDs or exact job numbers fail the whole read.

Both HTTP success and an exact JSON `status: "OK"` envelope are required. An HTTP 200 response with `status: "ERROR"` is a failure. XML, HTML, malformed JSON, absent arrays, unknown projection fields and unsupported pagination metadata also fail. Provider error text and raw response bodies are not included in errors or returned snapshots.

Names and required identities must be useful, bounded strings; no number, array or boolean coercion is permitted. Empty client/export codes are retained, while omitted codes become `null`. The documented `"No"` archive/delete flag maps to `false`; omission maps to `null`. An explicit `"Yes"` conflicts with this endpoint's scope and fails validation. Job state is retained as text or `null` when omitted. No hard-coded state label decides whether a job is active.

## Bounded traversal

Default limits are 200 clients per page, at most 50 client pages, 10,000 clients, 10,000 current jobs, 4 MiB per response and 16 MiB of response bodies across the entire collection. The maximum remains 51 resource GET attempts, including any supplemental parent lookups. Limits may be reduced; `pageSize` may be increased to the documented maximum of 500. Counts, pages and byte caps cause an explicit failure, never a truncated success.

Every client page must include `pagination.links.first`. Its URL and any `next` URL must use HTTPS, the exact `api.xero.com` origin and the client paged-list path, with no credentials or fragment. The only supported query parameters are `pageSize`, `pageToken` and the exact optional field projection. Duplicate query parameters, a changed page size/projection, a missing or repeated continuation token, an empty intermediate page and an unfinished traversal at a limit are rejected. The next request is reconstructed from the fixed endpoint, the original projection/page size and the validated opaque token; a returned URL is never fetched directly.

An absent `next` link on a validated page ends the traversal, including a full final page. The adapter cannot detect provider-side omissions that are not signalled in the response. See the live gates below: required first-link metadata and terminal-link handling are conservative adapter policies, not independently verified guarantees for every possible XPM response.

Requests reuse the reviewed HTTP transport: explicit GET, JSON content negotiation, the selected tenant header, omitted browser credentials, redirects rejected and a 15-second request timeout. A 429 stops immediately with a bounded `retryAfterSeconds` value parsed at response receipt. There is no automatic retry, sleep or advance to another page. Other transport/HTTP failures also stop. This pure transport does **not** persist a retry pause; the future server orchestrator must do so before another collection.

## Snapshot boundary and remaining live gates

`fetchXpmCatalogue` accepts a server-held token/tenant/connection/revision/read-scope context, validates its shape and creates a frozen result only after every client page and the current-job response pass validation. No partial arrays are exposed on failure. The output includes connection provenance, request/byte counts and collection times; it contains no token. It explicitly records:

- `scope.clients = "nonArchivedNonDeleted"` and `scope.jobs = "current"`.
- `endpointTraversalComplete = true` only after bounded traversal succeeds.
- `pointInTime = false`: independent requests are not an atomic provider snapshot.
- `authoritativeForDeactivation = false`: absence does not authorise local archiving or deletion.

Before using it for a real catalogue, verify these points on the explicitly selected practice:

1. **Detailed current-job UUIDs.** Xero documents `detailed=true` as returning the detail fields, and the job-detail example contains `uuid`. The non-detailed current-job example does not. This adapter requests detail plus a minimal projection and requires a UUID. If it is absent, resolve the actual supported contract; do not substitute the job number or fall back to the old permissive parser.
2. **Terminal pagination metadata.** The client documentation shows `first` and `next`; the field-selection example shows `first` alone. It does not explicitly guarantee `first` on every empty/final page. That example also contains an internal-looking `api.v3.practicemanager.web` link, unlike the public `api.xero.com` links in the client documentation. The adapter rejects any foreign origin. Confirm real links and last-page behaviour without broadening the destination allowlist to accommodate a documentation example.
3. **Parent coverage.** The current-job contract does not guarantee every parent client belongs to the non-archived/non-deleted client subset. The original narrow read profile still rejects unknown parents. The runtime profile may make at most ten additional fixed `client.api/get/<uuid>` reads, within the existing total request/byte/client limits. The individual JSON envelope and field projection remain live validation items. Only an exact UUID with explicit `isArchived: "No"` and `isDeleted: "No"` may supplement the active snapshot. Missing, inactive, mismatched or unconfirmed clients block staging and show a bounded administrator-only job-reference summary. Names are never used to repair the relationship; the collector never reactivates a client or silently drops a current job.

## Next integration steps

The module is an internal transport, not an authorisation boundary. A future server orchestrator must enforce the admin session and CSRF protection, explicit feature gate, current practice/connection revision before and after collection, connection availability, encrypted server-only credentials, persisted rate-limit pauses and a fenced staging generation. It must discard a result if the selected connection changes. This work does not acquire credentials or make the adapter remotely callable.

Stage and review before changing local catalogue records. Add a durable mapping keyed by tenant, entity kind and XPM UUID to the existing local client/job IDs. Preview unmatched, duplicate and conflicting relationships explicitly. Preserve local IDs, time-entry references, FYI provenance and already accepted Projects history. Neither this snapshot nor the old sync/migration helpers authorises wholesale archiving, rekeying history or re-exporting accepted time.

Catalogue promotion needs a transaction/batch with a generation and connection fence; the existing row-by-row sync should not be called unchanged. Switch the catalogue source and stop the old FYI sync together, including scheduled and manual entry points. The normal client/job selectors can then use the preserved local IDs. Staff/task mapping, approved-time writes and billing remain separate contracts and milestones; current client/job read permission does not establish any of them.

## Validation and primary references

`tests/xpm-catalogue.test.ts` exercises full traversal, scope/identity mapping, valid empty results, missing/invalid fields, HTTP-200 errors, projection rejection, unsafe/repeated/changed continuations, page/count/streamed-byte caps, cross-reference gaps, HTTP/network failures and Retry-After handling. All fixtures are synthetic. These tests do not prove live XPM entitlement, a deployed catalogue sync or production readiness.

Contract sources reviewed 12 December 2026:

- [Clients: paginated list](https://developer.xero.com/documentation/api/practice-manager-3-1/clients)
- [Jobs: current and detailed job responses](https://developer.xero.com/documentation/api/practice-manager-3-1/jobs)
- [Field selection](https://developer.xero.com/documentation/api/practice-manager-3-1/field-selection)
- [Content negotiation](https://developer.xero.com/documentation/api/practice-manager-3-1/content-negotiation)
- [Practice Manager API overview](https://developer.xero.com/documentation/api/practice-manager-3-1/overview-practice-manager)
