import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  CONFIG_PATH,
  makeTestConfig,
  runTestConfig,
  validateTestConfig,
} from './xpm-read-test-config.mjs';

function settings() {
  return {
    accountId: '1'.repeat(32),
    workerName: 'sandbox-xpm-read-test',
    hostname: 'xpm-read-test.example.test',
    databaseName: 'sandbox-xpm-read-test',
    databaseId: '22222222-2222-4222-8222-222222222222',
    accessTeamDomain: 'https://sandbox.cloudflareaccess.com',
    accessAudience: 'a'.repeat(64),
    allowedEmailDomain: 'example.test',
    adminEmails: ['operator@example.test'],
    productionHostnames: ['app.example.test'],
    productionAccessAudiences: ['b'.repeat(64)],
  };
}

function production() {
  return {
    name: 'existing-app',
    d1_databases: [
      {
        binding: 'DB',
        database_name: 'existing-app',
        database_id: '11111111-1111-4111-8111-111111111111',
      },
    ],
    triggers: { crons: ['* * * * *'] },
    vars: {
      LOCAL_DEV_IDENTITY_EMAIL: 'operator@example.test',
      FYI_ACCESS_SECRET: 'synthetic-unusable-value',
      XERO_ENABLED: 'true',
      WEEKLY_REPORT_RECIPIENTS: 'reports@example.test',
    },
  };
}

test('generation uses only isolated bindings and keeps all remote-read activity disabled', () => {
  const config = makeTestConfig(settings(), production());
  assert.equal(config.main, '../../worker/xpm-read-test.ts');
  assert.deepEqual(config.compatibility_flags, ['nodejs_compat', 'fetch_redirect_error']);
  assert.equal(config.vars.XPM_READ_ENABLED, 'false');
  assert.equal(
    config.vars.XPM_READ_REDIRECT_URI,
    'https://xpm-read-test.example.test/api/xpm-read/oauth/callback',
  );
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.keep_vars, false);
  assert.deepEqual(config.triggers, { crons: [] });
  assert.deepEqual(config.observability, { enabled: false });
  assert.equal(config.d1_databases.length, 1);
  assert.equal(config.d1_databases[0].database_id, settings().databaseId);
  assert.equal(config.d1_databases[0].remote, false);
  assert.equal(config.d1_databases[0].migrations_dir, '../../migrations-d1');
  for (const key of Object.keys(production().vars)) assert.equal(key in config.vars, false);
  assert.equal(JSON.stringify(config).includes('synthetic-unusable-value'), false);
  const summary = validateTestConfig(config, settings(), production());
  assert.equal(summary.remoteChecks, 'not_performed');
  assert.equal(summary.outstandingProviderChecks.length, 4);
});

test('Worker, D1 name and D1 UUID collisions are rejected independently, including configured environments', () => {
  for (const mutate of [
    (source) => {
      source.name = settings().workerName;
    },
    (source) => {
      source.d1_databases[0].database_name = settings().databaseName.toUpperCase();
    },
    (source) => {
      source.d1_databases[0].database_id = settings().databaseId.toUpperCase();
    },
    (source) => {
      source.env = { other: { name: settings().workerName } };
    },
    (source) => {
      source.env = {
        other: {
          d1_databases: [{ ...source.d1_databases[0], database_id: settings().databaseId }],
        },
      };
    },
  ]) {
    const source = production();
    mutate(source);
    assert.throws(() => makeTestConfig(settings(), source), /separate|differ/);
  }
  for (const source of [{}, { name: 'existing-app' }, { ...production(), d1_databases: [{}] }]) {
    assert.throws(() => makeTestConfig(settings(), source), /identity|identities/);
  }
});

test('production hostname and audience exclusions cannot be omitted or reused', () => {
  for (const change of [
    { hostname: 'app.example.test' },
    { accessAudience: 'b'.repeat(64) },
    { productionHostnames: [] },
    { productionAccessAudiences: [] },
  ]) {
    assert.throws(() => makeTestConfig({ ...settings(), ...change }, production()));
  }
  const source = production();
  source.vars.ACCESS_AUD = settings().accessAudience;
  assert.throws(() => makeTestConfig(settings(), source), /separate Access/);
});

test('remote auth and hostname inputs reject bypasses, broad routes, partial origins and unrelated admins', () => {
  for (const change of [
    { accountId: '' },
    { databaseId: '00000000-0000-0000-0000-000000000000' },
    { workerName: 'existing-app' },
    { hostname: 'localhost' },
    { hostname: '127.0.0.1' },
    { hostname: '*.example.test' },
    { hostname: 'xpm.example.test/admin' },
    { hostname: 'xpm.example.test:443' },
    { hostname: 'xpm.example.test.' },
    { hostname: 'app.team.workers.dev' },
    { accessTeamDomain: 'http://sandbox.cloudflareaccess.com' },
    { accessTeamDomain: 'https://sandbox.cloudflareaccess.com/path' },
    { accessTeamDomain: 'https://sandbox.cloudflareaccess.com?ignore=1' },
    { accessTeamDomain: 'https://sandbox.cloudflareaccess.com.evil.test' },
    { accessAudience: '' },
    { adminEmails: [] },
    { adminEmails: ['operator@another.test'] },
    { adminEmails: ['operator@example.test,other@example.test'] },
    { allowedEmailDomain: '@example.test' },
  ]) {
    assert.throws(() => makeTestConfig({ ...settings(), ...change }, production()));
  }
});

test('unknown settings are rejected without reflecting potentially sensitive values', () => {
  for (const key of ['vars', 'env', 'XPM_READ_TOKEN_KEY', 'secrets', 'LOCAL_DEV_IDENTITY_EMAIL']) {
    assert.throws(
      () => makeTestConfig({ ...settings(), [key]: 'PRIVATE_SENTINEL' }, production()),
      (error) =>
        error.message.includes('non-secret fields') && !error.message.includes('PRIVATE_SENTINEL'),
    );
  }
});

test('scalar settings reject coerced arrays, including a production audience disguised as an array', () => {
  for (const key of [
    'accountId',
    'workerName',
    'databaseName',
    'databaseId',
    'hostname',
    'accessTeamDomain',
    'accessAudience',
    'allowedEmailDomain',
  ]) {
    const input = settings();
    for (const value of [[input[key]], null, {}, true, 123]) {
      assert.throws(() => makeTestConfig({ ...input, [key]: value }, production()));
    }
  }
  const input = settings();
  assert.throws(
    () =>
      makeTestConfig(
        { ...input, accessAudience: [input.productionAccessAudiences[0]] },
        production(),
      ),
    /audience tag/,
  );
  assert.throws(
    () =>
      makeTestConfig(
        { ...input, productionAccessAudiences: [[input.accessAudience]] },
        production(),
      ),
    /production Access audience/,
  );
});

test('preflight rejects unsafe config drift and extra settings instead of normalising them away', () => {
  const mutations = [
    (config) => {
      config.main = '../../worker/index.ts';
    },
    (config) => {
      config.workers_dev = true;
    },
    (config) => {
      config.preview_urls = true;
    },
    (config) => {
      config.keep_vars = true;
    },
    (config) => {
      config.observability.enabled = true;
    },
    (config) => {
      config.observability.logs = { enabled: true };
    },
    (config) => {
      config.triggers.crons.push('* * * * *');
    },
    (config) => {
      config.routes.push({ pattern: 'another.example.test', custom_domain: true });
    },
    (config) => {
      config.routes[0].previews_enabled = true;
    },
    (config) => {
      config.d1_databases[0].database_id = production().d1_databases[0].database_id;
    },
    (config) => {
      config.d1_databases[0].remote = true;
    },
    (config) => {
      config.vars.ACCESS_AUD = '';
    },
    (config) => {
      config.vars.XPM_READ_REDIRECT_URI =
        'https://another.example.test/api/xpm-read/oauth/callback';
    },
    (config) => {
      config.vars.LOCAL_DEV_IDENTITY_EMAIL = 'operator@example.test';
    },
    (config) => {
      config.vars.XERO_ENABLED = 'true';
    },
    (config) => {
      config.vars.FYI_ACCESS_SECRET = 'synthetic-unusable-value';
    },
    (config) => {
      config.vars.WEEKLY_REPORT_RECIPIENTS = 'reports@example.test';
    },
    (config) => {
      config.vars.XPM_READ_CLIENT_SECRET = 'synthetic-unusable-value';
    },
    (config) => {
      config.env = { production: {} };
    },
    (config) => {
      config.services = [{ binding: 'OTHER', service: 'existing-app' }];
    },
    (config) => {
      config.access = { dev: { aud: settings().accessAudience } };
    },
  ];
  for (const mutate of mutations) {
    const config = makeTestConfig(settings(), production());
    mutate(config);
    assert.throws(() => validateTestConfig(config, settings(), production()), /isolated allowlist/);
  }
});

test('activation is a distinct check-only acknowledgement and never relaxes other isolation rules', () => {
  const config = makeTestConfig(settings(), production());
  config.vars.XPM_READ_ENABLED = 'true';
  assert.throws(() => validateTestConfig(config, settings(), production()));
  assert.equal(
    validateTestConfig(config, settings(), production(), { allowEnabled: true }).xpmReadEnabled,
    true,
  );
  config.vars.LOCAL_DEV_IDENTITY_EMAIL = 'operator@example.test';
  assert.throws(() => validateTestConfig(config, settings(), production(), { allowEnabled: true }));
});

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), 'xpm-config-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'worker'));
  await mkdir(join(root, 'migrations-d1'));
  await writeFile(join(root, 'worker/xpm-read-test.ts'), 'export default { fetch() {} };\n');
  await writeFile(join(root, 'migrations-d1/0013_xpm_read_proof.sql'), '-- synthetic fixture\n');
  await writeFile(
    join(root, 'wrangler.jsonc'),
    `// existing config, never an output\n${JSON.stringify(production())}\n`,
  );
  await writeFile(join(root, 'settings.json'), JSON.stringify(settings()));
  await writeFile(
    join(root, '.dev.vars'),
    'LOCAL_DEV_IDENTITY_EMAIL=unwanted@example.test\nXERO_ENABLED=true\n',
  );
  return root;
}

test('file workflow reads JSONC baseline without loading local secrets and refuses overwrite', async (context) => {
  const root = await fixture(context);
  const before = await readFile(join(root, 'wrangler.jsonc'), 'utf8');
  const first = await runTestConfig({ action: 'generate', settingsFile: 'settings.json', root });
  const second = await runTestConfig({ action: 'check', settingsFile: 'settings.json', root });
  assert.equal(first.configurationFingerprintSha256, second.configurationFingerprintSha256);
  assert.equal(second.xpmReadEnabled, false);
  assert.equal(await readFile(join(root, 'wrangler.jsonc'), 'utf8'), before);
  assert.equal((await readFile(join(root, CONFIG_PATH), 'utf8')).includes('unwanted'), false);
  await assert.rejects(
    runTestConfig({ action: 'generate', settingsFile: 'settings.json', root }),
    /not written/,
  );
  await assert.rejects(
    runTestConfig({ action: 'generate', settingsFile: 'settings.json', root, allowEnabled: true }),
    /only valid for check/,
  );

  const { unstable_readConfig } = await import('wrangler');
  const normalised = unstable_readConfig(
    { config: join(root, CONFIG_PATH) },
    { useRedirectIfAvailable: false },
  );
  assert.equal(normalised.main, join(root, 'worker/xpm-read-test.ts'));
  assert.equal(normalised.workers_dev, false);
  assert.equal(normalised.preview_urls, false);
  assert.equal(normalised.d1_databases[0].database_id, settings().databaseId);
  assert.deepEqual(normalised.triggers.crons, []);
  assert.equal(normalised.observability.enabled, false);
});

test('generation cannot overwrite the source through a pre-existing output symlink', async (context) => {
  const root = await fixture(context);
  const source = join(root, 'wrangler.jsonc');
  const before = await readFile(source, 'utf8');
  await mkdir(dirname(join(root, CONFIG_PATH)), { recursive: true });
  await symlink(source, join(root, CONFIG_PATH));
  await assert.rejects(
    runTestConfig({ action: 'generate', settingsFile: 'settings.json', root }),
    /not written/,
  );
  assert.equal(await readFile(source, 'utf8'), before);
});

test('malformed input and missing read-proof migration fail without disclosing input contents', async (context) => {
  const root = await fixture(context);
  await writeFile(join(root, 'settings.json'), '{"secret":"PRIVATE_SENTINEL"');
  await assert.rejects(
    runTestConfig({ action: 'generate', settingsFile: 'settings.json', root }),
    (error) => /strict JSON/.test(error.message) && !error.message.includes('PRIVATE_SENTINEL'),
  );
  await writeFile(join(root, 'settings.json'), JSON.stringify(settings()));
  await rm(join(root, 'migrations-d1/0013_xpm_read_proof.sql'));
  await assert.rejects(
    runTestConfig({ action: 'generate', settingsFile: 'settings.json', root }),
    /Required source file/,
  );
});
