# XPM time integration contract

This is the implementation contract for staff/task mapping and reviewed time export through Practice Manager 3.1. The existing [read proof](./xpm-read-proof.md) establishes bounded access only. Time export needs its own grant checks, persistent delivery state and acceptance evidence.

## Permissions and practice selection

The narrow resource grant for reading clients, jobs and staff and managing time is:

```text
practicemanager.client.read practicemanager.job.read practicemanager.staff.read practicemanager.time
```

Retain the existing identity scopes where needed and request `offline_access` for refresh. `practicemanager.time` covers time reads and writes; adding `practicemanager.time.read` is unnecessary. Reading the generic Tasks or Invoice APIs instead requires the broader `practicemanager.read` grant. These permissions are documented in the [scope catalogue][scopes].

The app needs XPM enablement and an authorising practice user with the **Connect third-party add-ons** permission. The official [OAuth sample][sample] documents that prerequisite; use current OAuth documentation for token handling. Discover connections at `https://api.xero.com/connections`, explicitly confirm a `PRACTICEMANAGER` tenant and use its `tenantId` as `xero-tenant-id`. Other connected tenant types may coexist. Accounting and XPM scopes need separate authorisation flows. [Tenant reference][tenants]

New consent must explicitly cover the export grant. Scopes are additive, so a narrow later consent does not erase earlier grants. The existing strict read-proof allowlist will reject staff/time permissions; do not silently widen that proof or infer write permission from its successful GETs. Preserve encrypted token storage, refresh leases, actor-bound state and explicit practice confirmation.

## Published routes and identifiers

All routes below use `https://api.xero.com/practicemanager/3.1/`.

| Purpose                  | Route                                                      | Published response or input                               |
| ------------------------ | ---------------------------------------------------------- | --------------------------------------------------------- |
| Staff list               | `GET staff.api/list`                                       | `status`, `staffList[]`: `uuid`, `name`, `email`          |
| Staff detail             | `GET staff.api/get/{staffUuid}`                            | `status`, `staff`                                         |
| Job and its tasks        | `GET job.api/get/{jobNumber}`                              | `status`, `job`; tasks contain both `uuid` and `taskUuid` |
| Generic task list/detail | `GET task.api/list`, `GET task.api/get/{taskUuid}`         | `taskList[]` or `task`; requires broader read scope       |
| Time for a job           | `GET time.api/job/{jobNumber}`                             | `times[]`; documented example includes `from` and `to`    |
| Time by date range       | `GET time.api/list?from=YYYYMMDD&to=YYYYMMDD`              | `times[]`; dates required, maximum range one year         |
| Time for staff           | `GET time.api/staff/{staffUuid}?from=YYYYMMDD&to=YYYYMMDD` | `times[]`; dates required                                 |
| Single time record       | `GET time.api/get/{timeUuid}`                              | `status`, `time`                                          |
| Create time              | `POST time.api/add`                                        | Duration or start/end body; detailed time response        |
| Update time              | `PUT time.api/update`                                      | Same body plus existing time `uuid`; detailed response    |
| Delete time              | `DELETE time.api/delete/{timeUuid}`                        | Delete response details require live verification         |

Sources: [Staff][staff], [Jobs][jobs], [Tasks][tasks], [Time][time].

Keep the human job number (`job.id`), job UUID, job-task instance UUID (`job.tasks[].uuid`), generic task UUID (`job.tasks[].taskUuid`), staff UUID and returned time UUID as distinct fields. Job data nests client identity under `client.uuid`. Preserve local UUIDs and history through explicit crosswalks.

**Unresolved task mapping:** the time request calls its field `taskUuid`, but the current Time documentation does not explicitly say which of the two job-task identifiers it accepts. Do not infer identity from equal-looking field names. Retain both IDs and prove the selected mapping with an authorised disposable time record and readback, or obtain Xero's written clarification. Generic task names are not unique identifiers.

Map authenticated local users to staff UUIDs through explicit review. Email can suggest a match; it must not silently assign another staff member. The documented staff response supplies no dependable active/disabled flag for automatic eligibility decisions.

## Time payload and response boundary

Example duration request with synthetic identifiers:

```json
{
  "job": "J000123",
  "taskUuid": "00000000-0000-4000-8000-000000000001",
  "staffUuid": "00000000-0000-4000-8000-000000000002",
  "date": "20260115",
  "minutes": 60,
  "note": "Reviewed work description"
}
```

The alternative uses `start` and `end` as `HH:mm` instead of `minutes`. Negative-duration examples exist. Time reads return `uuid`, nested job/task/staff references, date, minutes, note and `billable`; an invoiced record can include `invoiceTaskUuid`. [Time reference][time]

**Implementation policy:** initially export reviewed, positive, whole-minute durations. Resolve rounding from local seconds before approval and persist the approved minutes; do not silently truncate. Define the practice-local work date, split cross-midnight work if necessary, and verify date interpretation through readback. Negative corrections and start/end export need separate tests. The current reference does not establish fractional-minute handling, practice rounding, date-boundary semantics, note limits or editing rules for invoiced/locked entries.

The documented create/update payload does not include a caller-generated time UUID, external reference field or `billable` override. Do not add unsupported properties. Prove the returned billability against the selected task and intended treatment before enabling non-billable export.

Send `Accept: application/json` and, for bodies, `Content-Type: application/json`. JSON uses camelCase; `Yes`/`No` remain strings while true/false values are booleans. A request may return HTTP 200 with `status: "ERROR"` and `errorDescription`. Require HTTP success **and** `status: "OK"`, then validate the endpoint-specific object. Never translate an error envelope into an empty successful list. [Negotiation][negotiation] · [API responses][overview]

## Duplicate prevention and reconciliation

Xero's general [idempotency guide][idempotency] describes an `Idempotency-Key` cache lasting six minutes, but the reviewed XPM endpoint contracts do not establish that guarantee for `time.api/add`. **Server-side XPM idempotency remains unproven.** A local unique key alone cannot prevent duplicates after an accepted request whose response was lost.

Implement a durable outbox before sending time:

1. Freeze the approved entry revision, practice, staff, job/task mapping, date, minutes and payload hash. A unique local constraint and delivery lease prevent concurrent sends for the same approved revision.
2. Send once and store the returned remote UUID. Validate the response, then fetch that UUID and compare the canonical values. Keep the receipt and mapping revisions for later reconciliation.
3. Treat a timeout, lost/malformed response or ambiguous server failure as **uncertain**. Block automatic reposting. A received provider error needs explicit classification; HTTP 200 alone is insufficient.
4. Reconcile using time reads and, if reviewed and proven to survive unchanged, a stable non-sensitive reference in the supported `note` field. A missing match in an incomplete or wrongly filtered list does not prove absence. The documentation describes range filters as creation dates; confirm backdated-entry behaviour before using them for absence checks. Multiple matches require review.
5. Update/delete only a known remote UUID after checking the latest remote values and invoice linkage. Do not overwrite external edits or use negative time as an automatic duplicate repair. No conditional-write/version guarantee is established by these references.

Honor returned rate-limit headers and `Retry-After`, persist backoff, and bound reconciliation reads. The [general limits FAQ][limits] documents per-tenant concurrency and minute limits; actual daily entitlement must be verified for the connection.

`billable` describes chargeability, not payment. The [Invoice API][invoices] exposes job invoices, invoice task UUIDs, status, paid/outstanding amounts and payment lists. Matching time `invoiceTaskUuid` to invoice task records requires live proof. Report these as XPM's invoice/payment state; they do not establish bank reconciliation or a one-to-one allocation of payments to time entries.

## Implementation and acceptance boundary

Implement now: typed staff/task/time readers and payload validation, reviewed identity crosswalks, explicit consent requirements, immutable approvals, outbox state and response/error tests. Keep new resource permissions distinct from the existing read-proof contract.

Before enabling export, capture evidence for the granted scopes and selected practice; task-identifier mapping; create and UUID readback; duration/date/note/billability treatment; uncertain-delivery reconciliation; and update/delete behaviour on authorised disposable records. Test an already-invoiced record without assuming it remains editable. General documentation or passing mocks cannot establish these account-specific outcomes. Do not claim exactly-once delivery until the server behaviour and recovery path are proven.

[scopes]: https://developer.xero.com/documentation/guides/oauth2/scopes/
[sample]: https://github.com/XeroAPI/xeropracticemanager-postman-oauth2
[tenants]: https://developer.xero.com/documentation/guides/oauth2/tenants/
[staff]: https://developer.xero.com/documentation/api/practice-manager-3-1/staff
[jobs]: https://developer.xero.com/documentation/api/practice-manager-3-1/jobs
[tasks]: https://developer.xero.com/documentation/api/practice-manager-3-1/tasks
[time]: https://developer.xero.com/documentation/api/practice-manager-3-1/time
[negotiation]: https://developer.xero.com/documentation/api/practice-manager-3-1/content-negotiation
[overview]: https://developer.xero.com/documentation/api/practice-manager-3-1/overview-practice-manager
[idempotency]: https://developer.xero.com/documentation/guides/idempotent-requests/idempotency/
[limits]: https://developer.xero.com/faq/limits
[invoices]: https://developer.xero.com/documentation/api/practice-manager-3-1/invoices
