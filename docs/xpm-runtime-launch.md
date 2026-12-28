# Practice Manager app integration

The production profile requests read access to clients and jobs for group reporting. The administrator must authorise the app in Xero and confirm the exact practice in Timekeeper. Deploying this profile does not grant access, publish a catalogue or start time delivery.

## Deployment and consent

Use the full application entry point, `worker/index.ts`, with the existing client assets and Access/session/CSRF configuration. The original read-proof entry point, `worker/xpm-read-test.ts`, deliberately denies the new app routes. Its pinned proof build commands are unchanged and cannot be used as the runtime deployment configuration.

Apply the additive D1 migrations in numerical order before enabling the runtime features:

- `0014_xpm_catalogue_runtime.sql`: source control, staged catalogue reviews, durable identity crosswalks and source-switch guards.
- `0015_xpm_time_delivery.sql`: explicit staff/task mappings, paused time control, immutable approvals, single-attempt deliveries, receipts and audit history.
- `0016_xpm_runtime_authorisation.sql`: separate runtime OAuth state and encrypted connection storage.
- `0017_xpm_client_groups.sql` adds the [client group directory](xpm-client-groups.md), scoped to the selected practice and connection revision.
- `0018_xpm_group_pilots.sql` isolates test entries for the [private group pilot](xpm-client-groups.md#private-test-pilot). The production hostname cannot use this mode.

The existing database binding and deployment name in the repository describe the existing app. An isolated validation deployment needs its own explicitly reviewed Worker name, D1 binding, Access audience, callback and delivery settings. Do not reuse the original proof deployment's inline commands for this app.

### Production group reporting

Use the live hostname and the exact HTTPS callback ending in `/api/xpm/oauth/callback` on the registered web app. Keep `XPM_ENABLED`, `XPM_CATALOGUE_ENABLED`, `XPM_CATALOGUE_ONLY` and `XPM_USE_REGISTERED_APP` set to `true`. Keep `XERO_ENABLED`, `XPM_TIME_ENABLED`, `XPM_READ_ENABLED` and `XPM_CONSENT_RESET_ENABLED` explicitly `false`. Omit the pilot roster. Redact request query strings in logs. Access and administrator checks still apply to the callback.

The registered-app option uses the live Worker's existing `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET` for the same Xero developer application. It requires a dedicated `XPM_TOKEN_KEY`. Create this independent 32-byte key once, store it as a Worker secret and retain it across deployments. No Projects tokens, private-test grant, consent resets or test encryption keys are used. The adapter refuses other hosts, conflicting credentials or permission settings.

The requested scopes are `openid profile email offline_access practicemanager.client.read practicemanager.job.read`. Extra staff, time, Accounting and HQ permissions are rejected. Inspect the consent screen before approving. If Xero returns a broader grant for a previously connected application, stop and review the app registration. Do not revoke a shared grant automatically.

After authorisation select the intended practice, sync the group directory and use a fresh catalogue review to [link existing clients for reports](xpm-client-groups.md#link-existing-clients-for-reports). Local client and job rows and the source remain unchanged.

### Separate full runtime for controlled testing

The following settings describe the separate runtime with the registered-app and catalogue-only options omitted.

| Setting                 | Purpose                                               | Initial value                                     |
| ----------------------- | ----------------------------------------------------- | ------------------------------------------------- |
| `XPM_ENABLED`           | Allows the separate runtime connection flow           | `false`                                           |
| `XPM_CATALOGUE_ENABLED` | Enables group reads, staging, mapping and promotion   | `false`                                           |
| `XPM_TIME_ENABLED`      | Allows staff/task review and explicit time operations | `false`                                           |
| `XPM_CLIENT_ID`         | Client for the runtime consent                        | Configure on the Worker                           |
| `XPM_CLIENT_SECRET`     | Runtime client credential                             | Worker secret                                     |
| `XPM_TOKEN_KEY`         | Independent 32-byte base64 encryption key             | Worker secret                                     |
| `XPM_REDIRECT_URI`      | Exact registered callback                             | `https://<runtime-origin>/api/xpm/oauth/callback` |

Keep runtime secrets out of client builds, command fields, logs and browser responses. The independent encryption key and the `timekeeper:xpm:tenant:<uuid>:v1` context separate runtime credentials from the earlier proof storage. Do not populate runtime credentials by copying encrypted proof rows.

This broader runtime requests the following scopes.

```text
openid profile email offline_access
practicemanager.client.read practicemanager.job.read
practicemanager.staff.read practicemanager.time
```

The existing read-proof verifier still rejects staff/time or broader scopes. Runtime consent has a separate unchecked permission acknowledgement and callback. A returned PRACTICEMANAGER connection must be selected explicitly by its server-confirmed UUID. Once an XPM catalogue is active, reconnecting a different practice is rejected, including in the selection transaction. Reconnecting the same practice changes its connection revision and requires a fresh catalogue/time review before new sends.

No Accounting, HQ or broad `practicemanager.read` scope is added. Whether the configured Xero client can obtain the exact runtime grant must be verified on the real account.

## Catalogue review and source switch

The Practice Manager tab is the primary setup path. An administrator reads a complete bounded catalogue snapshot, reviews every client/job identity and chooses an existing local record or explicitly creates one. Names and emails are review hints; the server does not infer an identity match from them.

Promotion requires a fresh exact preview and confirmation. The apply transaction checks the current connection, catalogue generation, local catalogue revision, complete mapping decisions and legacy activity. Existing local IDs, original `source` and `external_id` remain intact when linked. The durable practice/client/job UUID crosswalk identifies the XPM records separately. Existing job billable defaults are preserved. Missing records are not automatically deactivated, and historical time snapshots are not rewritten.

After promotion, new dashboard and catalogue selections join only the crosswalk rows seen in the active reviewed run. Existing unmapped local rows remain in the database for history. A local time insert or changed classification validates membership and places a source/generation/local-revision assertion in the same D1 batch as the time write. Unchanged historical classification keeps its saved display snapshots.

Manual and scheduled FYI imports, CSV imports, new Projects approvals and Projects dispatch are source-gated. Catalogue promotion also fences legacy in-flight delivery and pauses the old Projects control. Earlier accepted Projects receipts and deliberate read-only reconciliation remain available. No automatic source rollback is exposed.

## Reviewed time delivery

Turning on `XPM_TIME_ENABLED` does not start a send scheduler. Time control is durably paused by default. Saving a target keeps it paused. The administrator must explicitly record the practice, cutover date/time, practice time zone and live evidence for the task UUID meanings before unpausing explicit sends.

Both task-meaning fields start unselected. The application cannot certify the evidence merely because an administrator supplied a reference. The following must be demonstrated against the actual practice using an authorized disposable example before real sends:

- Whether create accepts the job-task instance UUID or the generic task UUID.
- Which task UUID the saved time readback returns.
- The practice work date, whole-minute behavior and handling of the client-facing note.
- That the returned billability matches the selected task and intended local billability.
- That an existing time UUID can be read back and reconciled without issuing another POST.

Review the exact staff record for each Timekeeper user and the exact incomplete task returned for each current mapped job. The Worker derives the job number from the authoritative catalogue crosswalk; a browser-supplied job number is not accepted. Approval and dispatch check practice, connection, catalogue, staff/task revisions and the local source fields.

Only completed, locked client/job entries at or after the reviewed cutover are eligible. Friday 8pm Brisbane closure, split lineage and report schedules remain in place. Cross-midnight entries must be split to one practice work date. Minute allocation follows the established split lineage. Internal notes are excluded; only the client-facing description can enter the approved provider payload. No unsupported billability override is sent.

The UI separates preview, approve/queue and **Send once**. Approval does not send. The delivery row records its one possible POST attempt before the provider request. A lost response, unreadable receipt or mismatched readback leaves a durable uncertain result; no automatic POST retry or reset to zero attempts exists. A later manual recovery can read an existing UUID in the same original practice after a same-practice reconnect or catalogue refresh. That recovery records the observed connection and any local source drift without changing the original payload.

Audited corrections must block in-flight or uncertain XPM deliveries. Unsent approvals are cancelled when their source changes; accepted receipts retain their original payload/UUID and are marked as changed locally. A duration correction also affects later segments whose minute allocation depends on that lineage. Corrections never automatically create another provider time record.

## Billing evidence and known limits

The XPM screen shows the confirmed time UUID and the provider's `invoiceTaskUuid` link when returned. Invoice creation, invoice status and payment status remain explicitly **unverified**. Billable time is not evidence of invoicing or payment. The current narrow grant does not provide the broader Invoice API access; any future permission expansion requires a separate explicit decision and provider contract review.

The former Projects billing screen is labelled as previous Projects deliveries after cutover. Its old status values are not used as XPM billing evidence. Its connection settings are available under the Practice admin advanced section for prior integration history.

Other deliberate limits are the bounded catalogue collector's documented limits, exact supported provider response shapes, explicit manual mapping, the 200-entry review window per date-range request and the 100 most recent delivery/receipt status rows. These do not justify assuming unseen provider data is complete. Catalogue overflow fails the staging review; the UI asks for a narrower time review range when needed.

## Verification before any live activation

Local verification includes the mounted Worker and its Access/admin/CSRF boundaries, exact runtime consent and encrypted token isolation, simultaneous practice confirmation, refresh/disconnect races and persisted 429 pauses. A mocked full-app flow stages and maps the catalogue, promotes it, verifies new selectors and source guards, reviews staff/tasks, approves locked time, performs one explicit create and verifies its UUID readback. It also verifies that a second dispatch does not create another record.

The full existing test suite remains the regression gate for Friday closure, amendments, reports and previous Projects history. All fixtures use synthetic credentials and mocked provider requests. No local pass should be reported as a live practice verification. Keep the three runtime gates off until the reviewed deployment and account checks are complete, and keep the durable time control paused until the live evidence is recorded.
