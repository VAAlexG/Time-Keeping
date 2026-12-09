# Xero Practice Manager transition plan

## Direction and current state

Xero Practice Manager (XPM) is the sole planned practice integration. The software transition retires FYI catalogue imports and Xero Projects time dispatch through a controlled cutover. Neither is a fallback for the new design.

The current code implements FYI client/job reads and reviewed Projects exports. This plan does not disable either integration, establish an XPM connection, or claim that XPM time submission is complete. Earlier XPM code in `server/xero.ts` and historical migrations are starting material for review, not a production-ready connector. Subscription and deployment status are outside this software design document.

Preserve staff entry, timezone-aware close boundaries, immutable reports, audited corrections and amendment windows, role separation, and explicit billing review. Calendar reporting periods remain distinct from close periods, and ordinary reporting must not become another upload trigger. Keep invoicing within a reviewer-controlled workflow.

## 1. Prove security readiness and API access

- Demonstrate security readiness with evidence for identity verification, role enforcement, secret/token storage, dependency vulnerabilities, code scanning, audit records, and recovery. A successful scan job alone is not evidence that it found no issues. Keep credentials, assessment responses, and practice-specific approval evidence outside this public repository.
- Confirm supported XPM API access for the application and exact practice. Verify approved scopes, OAuth consent, the practice tenant identity, token rotation, reconnect, and revocation. Do not treat an Accounting/Projects connection as proof of XPM access or automatically select the first returned practice. Use Xero's [scopes](https://developer.xero.com/documentation/guides/oauth2/scopes/) and [connection guidance](https://developer.xero.com/documentation/best-practices/managing-connections/connections/) to verify the contract.
- Until access is demonstrated, continue local time capture and reviewed reporting. Preserve a verified local client/job catalogue before FYI disconnection, retaining its existing identities for this interim period. Where time must be entered into XPM manually, maintain an auditable register linking local entry revisions to the manual XPM record and operator. These entries must later be excluded from automatic export.

**Exit evidence:** reviewed security findings, confirmed application access, and a successful authorised read from the intended practice. No production time writes are needed for this gate.

## 2. Verify the XPM v3.1 contract

- Build a small contract spike against v3.1 before integrating the full workflow. Record the supported endpoints, scopes, UUIDs, pagination, archived-record handling, rate limits, error responses, and JSON request/response shapes for clients, jobs, staff, job tasks, and time. Explicitly set the required `Accept` and `Content-Type` headers; consult the current [Xero API changelog](https://developer.xero.com/changelog).
- Prove how an approved local entry maps to XPM staff, job, task, work date, duration, billable treatment, and permitted description. Verify rounding, timezone interpretation, inactive staff/tasks, remote edits, and whether accepted time can be read back by a stable remote identifier.
- Verify the exact write, retry, duplicate-detection, and correction contract in an authorised test environment. Do not assume a provider idempotency key, unique external reference, CSV import, or an update/delete facility exists. If the API cannot resolve an ambiguous write safely, require human reconciliation instead of retrying it.

**Exit evidence:** sanitised contract examples and tests of success, validation failure, rate limiting, lost responses, and read-back. Keep all production submission gated until the contract and review flow are accepted.

## 3. Preserve identities and replace the catalogue safely

- Add a durable crosswalk from each existing local client/job UUID and historical FYI identity to its reviewed XPM UUID. Preserve local UUIDs, entry/report snapshots, recurring-work links, defaults, and audit history. Match jobs within their verified parent client; names and codes are suggestions, not sufficient identity proof.
- Produce a frozen migration preview covering matched, ambiguous, unmatched, archived, and duplicate records. Record source revisions and require resolution of collisions before applying it. Do not archive unmatched records merely because a source request failed or returned an incomplete page set.
- Fence both scheduled and manual FYI imports using a source generation checked again when results are committed. Drain or reject in-flight responses so an old FYI sync cannot recreate or overwrite rows after cutover.
- Apply the approved crosswalk and authoritative-source switch transactionally, with revision checks and a recoverable checkpoint. Prevent imports and mapping changes from racing the switch. Test that rollback cannot silently reactivate retired imports or time dispatch.

**Exit evidence:** a reconciled preview, preserved local references/history, and a tested switch with no duplicate client/job rows or accepted stale imports. Catalogue migration does not archive external documents; preserve any required documents through a separate retention process.

## 4. Reconcile Projects before stopping future exports

Record the last allowed Projects dispatch cutoff, pause new dispatch, and resolve in-flight work before enabling XPM. Inventory every affected local entry and provider submission:

| State at cutover                    | Required treatment                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Accepted by Projects                | Preserve the remote ID, accepted payload, approval and receipt as historical evidence. Exclude the accepted time from automatic XPM export.     |
| Uncertain or in flight              | Confirm the remote result or hold for human reconciliation. Do not interpret a timeout as rejection or send the same time to XPM speculatively. |
| Pending and definitely not accepted | Cancel or supersede the Projects approval with an audit record. Map and explicitly review a new XPM payload; do not reuse a Projects approval.  |
| Entered manually in XPM             | Record the operator, local revision and XPM reference; exclude it from automatic dispatch and reconcile later corrections.                      |

Retain historical Projects receipts and reconciliation access as required, without continuing future time uploads. Pending rows must not disappear through deletion or a change of provider label.

**Exit evidence:** every pre-cutover entry has one documented disposition, and both new Projects dispatch and stale approvals are blocked after the cutoff.

## 5. Implement reviewed, durable XPM submission

- Map staff explicitly and verify job/task membership. Present the exact work date, duration, billable treatment and client-facing description for review. Private internal notes stay local.
- Bind approval to an immutable payload hash, local entry revision, catalogue/mapping revision and intended practice. A correction or mapping change invalidates unsent approval and sends it back for review.
- Use a durable outbox, one active writer per approved entry, a stable local idempotency identity, and stored remote acknowledgement/ID. Recover safely after crashes and token rotation. Provider duplicate protection must follow the proven contract; do not claim exactly-once delivery when a lost response cannot be resolved.
- Keep accepted records immutable. Handle post-export corrections through an audited, reviewed adjustment process verified against XPM behaviour. Reuse established reporting and review protections without reusing Projects payloads or approvals.

**Exit evidence:** tests show that concurrent processing, retries, stale approval, manual entry, amendment and correction cannot silently duplicate or change approved time. Complete one explicitly authorised pilot and reconcile its remote record before expanding volume.

## 6. Verify billing status and release the cutover

Prove the relationship between submitted time, XPM WIP, invoice lines and the specific resulting invoice. Keep unbilled, billed, written off, unknown and paid states distinct. Job completion or a final invoice must not, by itself, mark every time entry billed or paid. If payment verification requires Accounting access, obtain and store that separate connection and verify the exact invoice identity, credits, partial payments and outstanding balance. Use an unknown state where the API cannot substantiate a claim; the app does not create invoices as part of time submission.

Release only after access, migration, reconciliation and submission gates pass. Capture backups and source/outbox checkpoints; review the target deployment configuration, intended practice tenant, connection and pause states, and recorded cutoff; then enable XPM and retire FYI imports and future Projects uploads in the controlled sequence. This design does not establish the live state of either integration or completion of the cutover.

After the pilot, verify report totals, source identities, manual-entry exclusions and remote time/invoice evidence. Keep rollback focused on pausing new work and reconciling accepted external writes: rolling back Worker code does not undo provider writes or D1 migrations.
