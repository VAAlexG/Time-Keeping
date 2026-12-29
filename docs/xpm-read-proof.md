# XPM read-proof operating notes

## Scope and readiness

This is an isolated, administrator-triggered proof of access to Xero Practice Manager clients and current jobs. It does not synchronise a catalogue, write time, switch the FYI source, change Projects records or run on a schedule.

The feature is disabled unless `XPM_READ_ENABLED` is exactly `true`. The repository does not enable it. Code and passing tests do not establish Xero approval, successful consent or a deployed connection. See the [verified contract and limits](./xpm-read-contract.md) before attempting a supported test-practice connection.

The proof requests the documented empty `fields=` projection and retains only counts, selected-practice identifiers, grant metadata and outcomes. It validates the JSON envelopes and requires empty entity objects; populated objects fail the proof because the minimal projection was not honoured. It does not validate or map full client/job entity schemas. It never follows pagination links, and every result states `catalogueComplete: false`. A completed proof establishes that these bounded requests succeeded for the selected practice; it does not establish catalogue completeness, time-write access, invoice linkage or production readiness.

## Isolated configuration and storage

Use Node.js 22.12.0 or later and apply migration `0013_xpm_read_proof.sql` to the intended local/test database before exercising the proof. The additive migration creates only `xpm_read_*` tables. Existing FYI, legacy XPM and Projects tables remain separate.

Configure the read connection explicitly through the appropriate secret/configuration workflow:

- `XPM_READ_ENABLED`: explicit feature gate; unset or any value other than `true` disables remote reads and OAuth.
- `XPM_READ_CLIENT_ID` and `XPM_READ_CLIENT_SECRET`: credentials for the app whose XPM read permissions have been approved.
- `XPM_READ_REDIRECT_URI`: the exact registered HTTPS app callback ending `/api/xpm-read/oauth/callback`. It must share the request origin and contain no query, fragment or embedded credentials.
- `XPM_READ_TOKEN_KEY`: an independent base64-encoded 32-byte encryption key.

These values never fall back to the Projects configuration. Tokens are encrypted with a separate authenticated context, including the selected practice. State is random, hashed at rest, short lived, single use and bound to the initiating administrator and exact callback. A new authorisation does not replace the active read connection until that administrator explicitly confirms a practice UUID. A connection change invalidates earlier selections.

The requested allowlist is exactly:

```text
openid profile email offline_access practicemanager.client.read practicemanager.job.read
```

The two resource read scopes and `offline_access` must be evidenced by the token response or the documented scope claim in the access token returned directly by Xero. This is provider grant metadata; it is not used to authenticate application users. Refresh may retain a previously verified grant if the response omits grant metadata, as permitted by OAuth. Any additional scope outside the allowlist blocks this proof, including earlier additive Accounting or broad Practice Manager grants. That is an intentional isolation gate. The implementation never revokes an existing grant automatically.

## Complete the proof from the admin screen

Open **Practice Manager** in the admin navigation, or visit `/?setup=xpm-read` on the intended authenticated deployment. All setup routes are below the application's Access identity middleware and require an administrator. POST requests also require the existing session CSRF cookie/header. The screen performs status reads on load; it does not start consent, select a practice or run a proof automatically.

1. Review the configuration state. A disabled feature does not inspect stored connection records, so it does not establish that old credentials have been removed.
2. Select **Connect with Xero** when the app and intended practice are ready for consent. The browser only accepts Xero's exact HTTPS authorisation endpoint. Tokens stay on the server.
3. After returning from Xero, review the pending practice choices and confirm the exact intended practice UUID. Selection remains explicit even when there is only one choice. Expired or stale authorisations require a fresh start.
4. Review the selected practice and trigger the read check. The screen uses its current server-confirmed revision and displays the matching proof outcome and counts. It does not treat an old proof for another practice or revision as evidence for this connection.
5. If needed, explicitly remove the local connection. This clears local credentials and pending selections; it does not revoke Xero consent.

The callback returns to the fixed setup page after success or failure. Failures use only a fixed outcome code; provider descriptions, authorisation codes and state are never copied into the landing URL. The screen does not automatically retry failed or rate-limited actions.

For an isolated test, follow the [test-deployment guide](./xpm-read-test-deployment.md). Its separate Worker entry exposes only session, health and XPM setup endpoints, with no scheduled handler. The screen in this deployment does not load the time dashboard, reports, billing, FYI or Projects controls. An administrator sign-in is still required.

## Same-session API reference

Use these requests only in an already authenticated administrator session on the intended app origin. They can be issued through the browser's developer console or an equivalent authorised same-session client. Do not copy production tokens or secrets into the console or a support message.

First define a same-origin helper. Repeat this setup after returning from OAuth because navigation clears console variables:

```javascript
const sessionResponse = await fetch('/api/session', { cache: 'no-store' });
if (!sessionResponse.ok) throw new Error('An authenticated administrator session is required.');
const session = await sessionResponse.json();
const post = async (path, body = {}) => {
  const response = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Request failed.');
  return result;
};
```

1. Inspect `GET /api/xpm-read/status`. Confirm the feature is enabled and configuration is valid. An off status intentionally does not inspect connection storage; it is not proof that stored credentials have been deleted.
2. When the app and test-practice consent have been authorised, call `POST /api/xpm-read/oauth/start`. Navigate to the returned `authorisationUrl` to complete Xero consent. The callback redirects to `/?setup=xpm-read` and leaves practice selection pending. Fetch `/api/xpm-read/status` to inspect it through this API reference.
3. Review the returned pending ID and practice choices. Connections belonging to Accounting or HQ are excluded even when they coexist in Xero's connection list. Practice names may be null. Independently confirm the intended practice UUID; there is no automatic first-tenant selection.
4. Call `POST /api/xpm-read/practice` with the pending ID and exact verified UUID:

```javascript
await post('/api/xpm-read/practice', {
  pendingId: 'REPLACE_WITH_PENDING_UUID_FROM_STATUS',
  tenantId: 'REPLACE_WITH_VERIFIED_PRACTICE_UUID',
  confirmation: 'REPLACE_WITH_THE_SAME_VERIFIED_PRACTICE_UUID',
});
```

5. Fetch status again, review the selected practice, then submit the explicit read proof using its current revision:

```javascript
const proofStatus = await fetch('/api/xpm-read/status', { cache: 'no-store' }).then((r) =>
  r.json(),
);
const proof = await post('/api/xpm-read/proof', {
  tenantId: proofStatus.connection.tenantId,
  expectedRevision: proofStatus.connection.revision,
});
```

The proof checks that the selected connection still exists as `PRACTICEMANAGER`, then performs only these practice-data GET requests:

```text
https://api.xero.com/practicemanager/3.1/client.api/paged-list?fields=
https://api.xero.com/practicemanager/3.1/job.api/current?fields=
```

It uses explicit JSON negotiation, a fixed destination allowlist, bounded response size, timeouts and rejected redirects. Client-supplied paths, request methods, payloads and pagination destinations are not accepted. A failed second request does not become a completed proof or an empty catalogue. Check `latestProof` in status for its outcome; counts remain unset for failed runs.

## Refresh, errors and local removal

Refresh has a database lease and revision checks. A concurrent refresh returns a retryable busy result; a stale refresh cannot restore credentials after disconnect or replace a newer selected practice. Rate limits for every proof GET, including the connection check, are persisted from response receipt time and checked before each subsequent GET. Requests are not automatically retried. Lost token-exchange responses and permissions errors require review of the returned status. Do not run a retry loop around the proof.

`POST /api/xpm-read/disconnect` with `{"confirmation": true}` clears only the local XPM credentials and pending selections, retaining proof metadata. It does not revoke consent at Xero or alter the Projects connection. Local removal remains available to an administrator when the feature gate is off. Treat loss or replacement of the encryption key as a controlled reconnect.

## Validation

```sh
npm run typecheck
npx vitest run tests/xpm-read.test.ts
npm test
npm run build
```

The tests cover authentication/role/CSRF gates, explicit tenant confirmation, mixed connection types, scope isolation, one-use state, encrypted-context binding, refresh races, partial/invalid responses, pagination-host rejection by non-following, and the separation from existing catalogue/Projects storage. The build command remains a deployment dry run. No test uses live Xero consent or practice data.
