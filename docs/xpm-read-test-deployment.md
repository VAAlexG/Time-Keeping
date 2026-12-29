# Isolated XPM read test deployment

This procedure prepares a separate Worker for the administrator-operated Practice Manager read proof. The generator and preflight operate on local files only. They do not create resources, deploy code, configure Access, apply migrations, set secrets or contact Xero.

Use the dedicated `worker/xpm-read-test.ts` entry. It exports only `fetch`, restricts the API to the session, health and XPM read routes, and uses the setup-only application view. The [proof contract](./xpm-read-contract.md) and [connection procedure](./xpm-read-proof.md) describe the bounded Xero requests. Successful local checks do not establish a deployed boundary, successful consent or a complete catalogue.

## Isolation provided by the generated configuration

| Boundary           | Local configuration rule                                                                                                                      | Provider-side verification still needed                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker             | Explicit account and a separate name ending `-xpm-read-test`; dedicated entry                                                                 | Confirm the intended account and that this is a new test Worker, or inspect every existing binding before reusing it                          |
| D1                 | One explicit test database name and UUID; both must differ from every D1 resource in the source config; no remote D1 during local development | Confirm the UUID belongs to the intended fresh test database; apply the migration set there                                                   |
| Authentication     | Explicit Access team origin, separate audience, allowed domain and named administrators; no local identity setting                            | Protect the **whole hostname**, including static assets and the callback, with the intended Access application and restricted identity policy |
| Xero configuration | Exact same-origin callback; gate starts at `false`; no credentials in generated vars                                                          | Register the callback and set only the three separate `XPM_READ_*` secrets on the test Worker                                                 |
| Background work    | No cron triggers; dedicated entry has no scheduled handler; no report recipients, FYI or legacy Xero settings                                 | Verify that no old remote triggers or bindings remain if a Worker name is reused                                                              |
| Public URLs        | One exact custom hostname; `workers_dev: false`, `preview_urls: false`, custom-domain previews disabled                                       | Confirm route ownership and Access coverage before publication                                                                                |
| Logging            | `observability.enabled: false`; preflight rejects logging overrides                                                                           | Check any account-level logging or external destinations before OAuth; callback URLs contain transient authorisation parameters               |

Cloudflare Access must cover the whole hostname before publishing it. Static assets are still served by the assets binding. API authentication alone does not protect those assets. The Worker verifies the Access token and audience; the actual policy and identity-provider restrictions are managed separately in Cloudflare.

The generator never copies the production configuration. It reads `wrangler.jsonc` only to exclude existing Worker and D1 identities and any audience defined there. The production hostnames and audience tags below must be obtained from the current provider configuration because they may be absent from source. A manually supplied exclusion list is a local safeguard, not proof that the provider configuration was inspected.

## 1. Prepare the non-secret settings

Use the lockfile-installed toolchain (`npm ci`, Node.js 22.12 or later). The implementation uses Wrangler's JSONC reader and is checked against the installed Wrangler configuration parser. This milestone was developed against Wrangler 4.172.1 and its `node_modules/wrangler/config-schema.json`.

Create a private settings file at `.codex-tmp/xpm-read-test/settings.json`. This directory is already ignored by Git. Replace **every synthetic value** in the example with deliberately selected test-resource values and verified production exclusions. The D1 UUID must identify an existing separate test database; the generator never provisions one. Worker and D1 names must end in `-xpm-read-test`.

```json
{
  "accountId": "11111111111111111111111111111111",
  "workerName": "sandbox-xpm-read-test",
  "hostname": "xpm-read-test.example.test",
  "databaseName": "sandbox-xpm-read-test",
  "databaseId": "22222222-2222-4222-8222-222222222222",
  "accessTeamDomain": "https://sandbox.cloudflareaccess.com",
  "accessAudience": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "allowedEmailDomain": "example.test",
  "adminEmails": ["operator@example.test"],
  "productionHostnames": ["app.example.test"],
  "productionAccessAudiences": ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]
}
```

Do not put credentials, tokens, an encryption key or additional Wrangler options in this file. Unknown fields and non-string scalar values are rejected. The Access audience is the application's audience tag, not a JWT. The Access team origin may belong to the same organisation as production; the audience must belong to a separate application protecting the test hostname. Use exact lowercase hostnames and explicit administrators in the allowed domain.

## 2. Generate, inspect and check locally

Run from the repository root:

```sh
node scripts/xpm-read-test-config.mjs generate --settings .codex-tmp/xpm-read-test/settings.json
node scripts/xpm-read-test-config.mjs check --settings .codex-tmp/xpm-read-test/settings.json
node --test scripts/xpm-read-test-config.test.mjs
```

The output is `.codex-tmp/xpm-read-test/wrangler.json`. Its paths are relative to that fixed location. Generation refuses to overwrite an existing file or output symlink. To regenerate, review and remove only the earlier generated config first. The source `wrangler.jsonc` is never an output.

Preflight compares the entire parsed config with the allowlist. Extra environments, routes, bindings, secret vars, recipients, local identity bypasses, scheduled events, logging, public preview URLs and changes to the entry or database all fail. The generated `XPM_READ_ENABLED` is always `false`.

The summary prints no settings values. `configurationFingerprintSha256` hashes the compact parsed JSON, so it is a configuration fingerprint rather than the raw file's byte hash. `remoteChecks: "not_performed"` and the outstanding provider checks remain present on a successful local result. Keep settings, generated files and any later provider evidence private.

Build the client and check the isolated bundle without uploading it:

```sh
npm run build:client
npx --no-install wrangler deploy --dry-run --config .codex-tmp/xpm-read-test/wrangler.json --outdir .codex-tmp/xpm-read-test/bundle
```

Use this explicit config for every later test-target command. Do not add `--env`, `--name`, `--var`, route or binding overrides, and do not use a production deployment or migration script for this target. A preflight cannot constrain a different command or a config edited after the check. Local `.dev.vars` and `.env` files are not inputs to this generator; keep them out of the test-config directory to avoid introducing local development bindings in later Wrangler commands.

## 3. Complete the separate deployment prerequisites

These are later operator actions, not actions performed by the generator or by this code-preparation milestone:

1. Confirm the test account, Worker name, custom hostname and D1 name/UUID against the intended provider resources. Use a fresh test database with no copied production catalogue, timesheets, users, tokens or integration state. Create the Access application and restricted policy for the whole hostname before publishing the Worker. Record the test audience and authorised administrator identities.
2. Apply the **full required migration set**, including `0013_xpm_read_proof.sql`, to that test database through the explicit generated config. Migration 0013 alone does not create the base user schema required for authenticated sessions. Check migration history on the test resource; do not infer it from local test success.
3. Deploy the isolated configuration with its gate still `false`. Verify the real authentication boundary, intended audience and setup-only view. A session request can create/update a user in the test D1, and the proof persists connection, encrypted-token and audit state locally. “Read proof” describes the Xero operations; it does not mean an immutable local database.
4. Register exactly `https://<test-hostname>/api/xpm-read/oauth/callback` for the intended Xero app. Confirm the authorising XPM user has permission to connect third-party add-ons. Set `XPM_READ_CLIENT_ID`, `XPM_READ_CLIENT_SECRET` and an **independent base64-encoded 32-byte `XPM_READ_TOKEN_KEY`** using the secret workflow for this test Worker. Do not copy a token key, existing OAuth grants or the legacy `XERO_*` settings from production. Review the remote secret **names**, without retrieving or recording values. Only those three XPM read secrets are expected. `keep_vars: false` does not delete existing remote secrets.
5. After the deployment, authentication, migrations, callback and secret checks have passed, change only the generated `vars.XPM_READ_ENABLED` to the string `"true"`. Run the explicit activation check below before the separately authorised test deployment. The check does not enable the remote Worker and does not verify the secret values or Access policy.

```sh
node scripts/xpm-read-test-config.mjs check --settings .codex-tmp/xpm-read-test/settings.json --allow-enabled
```

`--allow-enabled` is accepted only by `check`; it permits the gate change and relaxes no other rule. Missing credentials still fail in the runtime. An incorrect encryption-key value or provider permission cannot be diagnosed by this local config check.

Use the setup screen in the authenticated administrator session to start consent, inspect the grant and explicitly select the intended Practice Manager tenant UUID. The proof performs one bounded minimal-projection request per endpoint and retains counts and connection metadata. It neither imports a catalogue nor writes time or invoices. A provider error, unexpected populated fields or broader grants stops the proof; do not expand scopes or substitute a different tenant to force success.

## References and limits

- [Cloudflare Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/): separate configs, bindings, routes, triggers and observability; the installed schema is the version-specific reference used here.
- [Cloudflare self-hosted Access applications](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/): hostname coverage, policy and identity-provider selection, and the application audience tag.
- [Runtime Access verifier](../worker/access.ts), [dedicated test entry](../worker/xpm-read-test.ts) and [XPM read proof](./xpm-read-proof.md): source controls and operational scope.

The preflight intentionally makes no live provider requests. It cannot establish that an exclusion list is complete, that a remote Worker is new, that a policy protects every URL, that a migration has been applied, that secret values are correct or independent, or that a given XPM practice will grant the requested scopes. Record those outcomes at the actual test deployment before enabling the gate or starting OAuth.
