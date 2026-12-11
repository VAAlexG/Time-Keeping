# XPM 3.1 read-only access proof contract

**Official sources retrieved:** 9 December 2026.

**Scope:** A bounded client/job access proof. This document does not establish that any particular app has XPM approval, granted scopes, a connected practice or an accepted security assessment. It contains no account-specific evidence or credentials.

## Confirmed protocol and access prerequisites

Use `practicemanager.client.read` and `practicemanager.job.read`. Xero documents these as GET-only access to the respective endpoint families. Request `offline_access` only when the server must retain refresh capability. Do not add broad practice, time, staff, Accounting or Projects permissions to this proof. Generic Tasks resources require broader practice access; that is outside this milestone. XPM scopes require Xero's registration/security process and app enablement. A successful Accounting call does not establish XPM access. [1]

Xero's official XPM sample also requires use-case approval and the authorising practice user's **Connect third-party add-ons** permission. Its broad-scope and token-lifetime examples are older; use the current scope and OAuth references below instead. Read-only inspection can start at [My Apps](https://developer.xero.com/myapps). Do not create a replacement app, change a plan or begin consent merely to inspect the existing configuration. [2]

Xero consent scopes are additive: a narrower later request does not remove prior grants. A strict proof allowlist may therefore stop on legitimate earlier permissions. Treat that as a grant-review requirement, not evidence of malformed OAuth or permission to revoke another working connection. Reducing consent requires revocation and fresh authorisation, which is a separate decision. [1]

For resource GETs:

```http
Authorization: Bearer <server-held-access-token>
xero-tenant-id: <confirmed-PRACTICEMANAGER-tenantId>
Accept: application/json
Content-Type: application/json
```

The API version is in the URL path: `https://api.xero.com/practicemanager/3.1/`. The OAuth guide specifies the bearer and tenant headers. [3] Xero's 3 September 2026 changelog confirms strict JSON/XML negotiation and explicit format headers. The earlier `Xero-Features: practice-strict-content-type` entry described a temporary opt-in before enforcement; it is not a new API version header. Do not rely on the old behaviour of receiving XML despite requesting JSON. [4]

## Tenant discovery and selection

`GET https://api.xero.com/connections` uses the bearer token and returns a JSON array. Each connection has its own `id`, separately from `tenantId`. Select `tenantId` for resource requests. `tenantType` identifies the product: `PRACTICEMANAGER` is XPM; `ORGANISATION` is Accounting; `PRACTICE` is HQ. `tenantName` can be null. [5]

**Mixed tenant types are valid.** Xero's documented example contains Accounting and Practice Manager connections together, and prior connections can remain available to the most recent access token. Filter valid XPM candidates; do not reject an otherwise valid response just because another tenant type appears. Require explicit confirmation of the intended XPM tenant UUID, including when only one candidate exists. An optional `authEventId` query can restrict discovery to the latest authentication event. [5]

Accounting and Practice Manager scopes cannot share one authorisation request; their consent flows are separate. Do not reuse a connection merely because its name looks familiar. [5]

## Minimal proof requests

Xero's field-selection guide states that `fields` applies to requests generally. Leaving it empty removes entity fields while preserving the response status and endpoint metadata. It explicitly demonstrates the empty selection on the paginated client endpoint. Omitting `fields` is supported but returns the endpoint's default fields. [6]

| Request                                                  | Verified basis                                                                                                                            | Expected validation boundary                                                                       |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET /practicemanager/3.1/client.api/paged-list?fields=` | Exact endpoint and empty-field example in the official guide.                                                                             | JSON object with `status` equal to `OK` and `clients` as an array of objects; metadata may remain. |
| `GET /practicemanager/3.1/job.api/current?fields=`       | Official current-jobs endpoint and the guide's general empty-field rule. A captured job response with empty fields was **not** retrieved. | JSON object with `status` equal to `OK` and `jobs` as an array of objects.                         |

The guide's JSON examples establish the lower-camel-case wrappers `clients`, `jobs` and `pagination.links`; do not use the XML-shaped `Clients.Client` or `Jobs.Job` as a JSON contract. [6]

**Engineering boundary:** Preserve the empty query value, perform one response per resource, and retain only safe proof metadata and returned counts. Do not store or display record bodies. Validate that empty-field results actually contain no entity fields; an unexpected shape must stop the proof rather than silently broaden collection. Do not replace a malformed, XML, HTML or error response with an empty successful list.

The client request is a **single paged response**, and the job request is a **single current-jobs response**. Neither count proves a complete catalogue. This milestone must not loop, traverse pagination, perform a full synchronisation or imply that job/task/client mappings have been proven.

## Resource details verified for later work

The jobs reference documents the following GETs. These are reference facts, not additional requests authorised or required by the counts-only proof. [7]

| Endpoint                                 | Verified meaning or constraint                                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `job.api/current`                        | Current jobs; optional `detailed=true`.                                                                                                                      |
| `job.api/get/{job-number}`               | Detailed job. JSON uses `status` and a singular `job` object. The example distinguishes human job `id` from `uuid`; its nested client has `uuid` and `name`. |
| `job.api/list?from=YYYYMMDD&to=YYYYMMDD` | Jobs created within the specified dates; both dates required, maximum range one year.                                                                        |
| `job.api/client/{client-uuid}`           | Jobs assigned to that client.                                                                                                                                |

Field selection uses camelCase names and supports nested paths. Selecting a field does not make it available if it otherwise requires `detailed=true`. [6] Do not assume job `id`, job `uuid`, client UUID, task-instance UUID and generic task UUID are interchangeable.

## Contract gaps that remain explicit

The direct Clients and Content Negotiation reference pages returned JavaScript shells to the retrieval tool. Search-indexed official material supplied the facts above, but did not establish a complete client item schema, client cursor parameter, maximum/default page size, continuation rules or exhaustive error envelope. [8] No live XPM API response was obtained for this research.

The field-selection example contains `pagination.links.first`, including a documentation example host other than `api.xero.com`. That is not authorisation to forward tokens to that host or any returned URL. [6] Automatic continuation is deliberately excluded. Before implementing it, verify the actual production contract and enforce a fixed HTTPS origin/path and an allowlisted continuation structure.

The current general Xero FAQ lists five concurrent requests and 60 calls per minute per tenant, with daily limits dependent on plan. Those general figures do not establish a particular app's XPM entitlement or an account-specific quota. [9] This proof should make sequential, bounded calls. Treat non-success status codes and non-`OK` resource statuses as failures; handle a received `Retry-After` conservatively. No XPM-specific JSON error shape, retry entitlement or pagination rule is invented here.

## OAuth token handling

For a confidential server app, the current OAuth guide documents `https://login.xero.com/identity/connect/authorize` and `https://identity.xero.com/connect/token`. Resource tokens expire after 30 minutes. `offline_access` enables a refresh token; unused refresh tokens expire after 60 days. Refresh uses form encoding and the appropriate confidential-client authentication. A refresh response supplies replacement access and refresh tokens, both of which must be saved. The documented 30-minute old-token grace period covers a missing response or failed save; it should not be used as normal concurrent-refresh coordination. [3] [10]

The current Xero flow documents `token_type: Bearer`. It does not list an outer token-response `scope` field as mandatory. The separate Token Types guide documents an array-valued `scope` claim **inside the access-token JWT**, distinct from an ID token. Do not confuse that example with the token endpoint's outer JSON shape. [3] [12]

RFC 6749 permits the outer response scope to be omitted when unchanged. Its refresh rules prohibit requesting broader permissions and define an omitted request scope as the original grant. [13] **Implementation policy:** Preserve only a previously verified grant set when refresh omits scope; stop if no verified baseline exists. Independently validate any supplied/new token scope evidence against the proof's allowlist. Do not silently assume that a fresh narrow request erased previous permissions. The standard's omission rule is not a claim that Xero always includes or always omits this field.

**Implementation requirements:** Keep secrets and tokens server-side and encrypted; bind one-use OAuth state to the authenticated reviewer; coordinate refresh and atomically persist the new pair. Validate the granted scope set, selected practice identity and configuration before reading. Do not log tokens, authorisation codes, complete response bodies or private practice records. These are implementation safeguards, not claims of completed provider approval.

## Acceptance evidence for this milestone

Record source revision, time, request method/path, tenant-type selection outcome, negotiated content type, HTTP result, validated resource status, returned count and whether any pagination metadata exists. Keep the exact tenant ID in appropriate private evidence rather than public logs or fixtures. Mark coverage as **bounded access proof; catalogue completeness and item mapping unverified**.

An app listing, a configured client ID, a connection entry and two successful reads are distinct evidence. None alone closes the security assessment. Xero communicates assessment outcomes and remediation by email; use the current assigned assessment and existing case to obtain its actual task list. The sample questionnaire is not a substitute for that assigned task list. [11]

## Official references

[1]: https://developer.xero.com/documentation/guides/oauth2/scopes/
[2]: https://github.com/XeroAPI/xeropracticemanager-postman-oauth2
[3]: https://developer.xero.com/documentation/guides/oauth2/auth-flow/
[4]: https://developer.xero.com/changelog
[5]: https://developer.xero.com/documentation/guides/oauth2/tenants/
[6]: https://developer.xero.com/documentation/api/practice-manager-3-1/field-selection
[7]: https://developer.xero.com/documentation/api/practice-manager-3-1/jobs
[8]: https://developer.xero.com/documentation/api/practice-manager-3-1/clients
[9]: https://developer.xero.com/faq
[10]: https://developer.xero.com/faq/oauth2
[11]: https://developer.xero.com/faq/xero-ecosystem-security-requirements-update
[12]: https://developer.xero.com/documentation/guides/oauth2/token-types/
[13]: https://datatracker.ietf.org/doc/html/rfc6749

- [1 — OAuth scope catalogue][1]
- [2 — Official XPM OAuth sample and prerequisites; older example limitations noted above][2]
- [3 — Current standard authorisation-code flow and token handling][3]
- [4 — Xero API changelog, including strict negotiation effective 3 September 2026][4]
- [5 — Tenant types, connections response and separate consent flows][5]
- [6 — XPM 3.1 field selection, empty selections and JSON response examples][6]
- [7 — XPM 3.1 jobs reference][7]
- [8 — XPM 3.1 clients reference; full page content not retrieved in this review][8]
- [9 — General API limits FAQ][9]
- [10 — OAuth expiry, rotation and refresh-failure FAQ][10]
- [11 — Security assessment process and outcome communications][11]
- [12 — Xero access-token JWT claims and refresh-token replacement][12]
- [13 — OAuth 2.0 standard, sections 5.1 and 6; scope omission and refresh rules][13]
- [Content Negotiation reference](https://developer.xero.com/documentation/api/practice-manager-3-1/content-negotiation): direct page content was not retrievable; use the dated changelog for the verified enforcement facts.

All examples and validation requirements here are generic. A mock test can verify the implementation's chosen boundary; it cannot establish that Xero has enabled the app or that an undocumented response contract is correct.
