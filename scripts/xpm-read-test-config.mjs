import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const CONFIG_PATH = '.codex-tmp/xpm-read-test/wrangler.json';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS_KEYS = [
  'accountId',
  'workerName',
  'hostname',
  'databaseName',
  'databaseId',
  'accessTeamDomain',
  'accessAudience',
  'allowedEmailDomain',
  'adminEmails',
  'productionHostnames',
  'productionAccessAudiences',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUDIENCE = /^[A-Za-z0-9_-]{32,256}$/;
const TEST_NAME = /^[a-z0-9][a-z0-9-]{0,48}-xpm-read-test$/;
const REQUIRED_SECRETS = ['XPM_READ_CLIENT_ID', 'XPM_READ_CLIENT_SECRET', 'XPM_READ_TOKEN_KEY'];

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesString(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function hostname(value) {
  return (
    typeof value === 'string' &&
    value.length <= 253 &&
    value.includes('.') &&
    /^[a-z0-9.-]+$/.test(value) &&
    /^[a-z]{2,63}$/.test(value.split('.').at(-1)) &&
    value.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) &&
    !['localhost', 'workers.dev', 'pages.dev'].some(
      (suffix) => value === suffix || value.endsWith(`.${suffix}`),
    )
  );
}

function nonemptyUniqueList(value, valid) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(valid) &&
    new Set(value).size === value.length
  );
}

// Read the production config only for collisions. Never spread its settings or bindings.
function productionIdentities(production) {
  requireCondition(object(production), 'Production configuration is unavailable.');
  requireCondition(
    typeof production.name === 'string' && production.name.length > 0,
    'Production Worker identity is missing.',
  );
  const names = [production.name];
  const environments = [production];
  if (production.env !== undefined) {
    requireCondition(object(production.env), 'Production environment identities are invalid.');
    for (const [name, environment] of Object.entries(production.env)) {
      requireCondition(object(environment), 'Production environment identity is invalid.');
      environments.push(environment);
      names.push(environment.name ?? `${production.name}-${name}`);
    }
  }
  const databases = environments.flatMap((environment) => environment.d1_databases ?? []);
  requireCondition(
    databases.length > 0 &&
      databases.every(
        (database) =>
          object(database) &&
          typeof database.database_name === 'string' &&
          database.database_name.length > 0 &&
          matchesString(database.database_id, UUID),
      ),
    'Production D1 identities are missing or invalid; isolation cannot be checked.',
  );
  return {
    names,
    databases,
    audiences: environments.map((environment) => environment.vars?.ACCESS_AUD).filter(Boolean),
  };
}

export function makeTestConfig(settings, production) {
  requireCondition(
    object(settings) && isDeepStrictEqual(Object.keys(settings).sort(), [...SETTINGS_KEYS].sort()),
    'Settings must contain exactly the documented non-secret fields.',
  );
  requireCondition(
    matchesString(settings.accountId, /^[a-f0-9]{32}$/),
    'A lowercase account ID is required.',
  );
  requireCondition(
    matchesString(settings.workerName, TEST_NAME),
    'Worker name must end in -xpm-read-test.',
  );
  requireCondition(
    matchesString(settings.databaseName, TEST_NAME),
    'D1 name must end in -xpm-read-test.',
  );
  requireCondition(
    matchesString(settings.databaseId, UUID),
    'An existing test D1 UUID is required.',
  );
  requireCondition(hostname(settings.hostname), 'An exact custom test hostname is required.');
  requireCondition(
    matchesString(
      settings.accessTeamDomain,
      /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/,
    ),
    'Access team domain must be its exact HTTPS Cloudflare Access origin.',
  );
  requireCondition(
    matchesString(settings.accessAudience, AUDIENCE),
    'A test Access audience tag is required.',
  );
  requireCondition(
    hostname(settings.allowedEmailDomain),
    'A lowercase allowed email domain is required.',
  );
  requireCondition(
    nonemptyUniqueList(
      settings.adminEmails,
      (email) =>
        typeof email === 'string' &&
        email === email.toLowerCase() &&
        email.length <= 254 &&
        /^[^@\s,]+@[^@\s,]+$/.test(email) &&
        email.split('@')[1] === settings.allowedEmailDomain,
    ),
    'Explicit lowercase administrators in the allowed domain are required.',
  );
  requireCondition(
    nonemptyUniqueList(settings.productionHostnames, hostname),
    'List the existing production custom hostnames to exclude.',
  );
  requireCondition(
    nonemptyUniqueList(settings.productionAccessAudiences, (value) =>
      matchesString(value, AUDIENCE),
    ),
    'List the existing production Access audience tags to exclude.',
  );

  const existing = productionIdentities(production);
  requireCondition(!existing.names.includes(settings.workerName), 'Test Worker must be separate.');
  requireCondition(
    !existing.databases.some(
      (database) =>
        database.database_name.toLowerCase() === settings.databaseName ||
        database.database_id.toLowerCase() === settings.databaseId.toLowerCase(),
    ),
    'Test D1 name and UUID must both differ from every configured production database.',
  );
  requireCondition(
    !settings.productionHostnames.includes(settings.hostname),
    'Test hostname must differ from production.',
  );
  requireCondition(
    ![...settings.productionAccessAudiences, ...existing.audiences].includes(
      settings.accessAudience,
    ),
    'Use a separate Access application audience for the test hostname.',
  );

  return {
    $schema: '../../node_modules/wrangler/config-schema.json',
    name: settings.workerName,
    account_id: settings.accountId,
    main: '../../worker/xpm-read-test.ts',
    compatibility_date: '2026-08-08',
    compatibility_flags: ['nodejs_compat', 'fetch_redirect_error'],
    workers_dev: false,
    preview_urls: false,
    keep_vars: false,
    send_metrics: false,
    routes: [{ pattern: settings.hostname, custom_domain: true, previews_enabled: false }],
    rules: [{ type: 'Data', globs: ['**/*.woff'], fallthrough: true }],
    assets: {
      directory: '../../dist/client',
      binding: 'ASSETS',
      not_found_handling: 'single-page-application',
      run_worker_first: ['/api/*'],
    },
    d1_databases: [
      {
        binding: 'DB',
        database_name: settings.databaseName,
        database_id: settings.databaseId.toLowerCase(),
        migrations_dir: '../../migrations-d1',
        remote: false,
      },
    ],
    triggers: { crons: [] },
    observability: { enabled: false },
    vars: {
      ACCESS_TEAM_DOMAIN: settings.accessTeamDomain,
      ACCESS_AUD: settings.accessAudience,
      ALLOWED_EMAIL_DOMAIN: settings.allowedEmailDomain,
      ADMIN_EMAILS: settings.adminEmails.join(','),
      XPM_READ_ENABLED: 'false',
      XPM_READ_REDIRECT_URI: `https://${settings.hostname}/api/xpm-read/oauth/callback`,
    },
  };
}

export function validateTestConfig(config, settings, production, { allowEnabled = false } = {}) {
  const expected = makeTestConfig(settings, production);
  const enabled = config?.vars?.XPM_READ_ENABLED === 'true';
  if (allowEnabled && enabled) expected.vars.XPM_READ_ENABLED = 'true';
  requireCondition(
    isDeepStrictEqual(config, expected),
    'Config differs from the isolated allowlist. Regenerate, or explicitly allow only the enabled gate.',
  );
  return {
    status: 'local_config_valid',
    xpmReadEnabled: enabled,
    remoteChecks: 'not_performed',
    requiredSecretNames: REQUIRED_SECRETS,
    outstandingProviderChecks: [
      'Whole-host Access policy, correct audience and administrator sign-in',
      'Distinct Worker and empty test D1 identity; required migrations applied',
      'Remote secret names limited to the three XPM_READ secrets; no inherited integrations',
      'Registered same-origin callback and permission to authorise the intended practice',
    ],
  };
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    // Parser messages can contain input values. Do not print private settings or secrets.
    throw new Error(`${label} must be a readable strict JSON file.`);
  }
}

export async function runTestConfig({ action, settingsFile, root = ROOT, allowEnabled = false }) {
  requireCondition(['generate', 'check'].includes(action), 'Use generate or check.');
  requireCondition(
    typeof settingsFile === 'string' && settingsFile.length > 0,
    '--settings is required.',
  );
  requireCondition(!allowEnabled || action === 'check', '--allow-enabled is only valid for check.');
  const settings = await readJson(resolve(root, settingsFile), 'Settings');
  let production;
  try {
    const { experimental_readRawConfig } = await import('wrangler');
    ({ rawConfig: production } = experimental_readRawConfig(
      { config: join(root, 'wrangler.jsonc') },
      { useRedirectIfAvailable: false },
    ));
  } catch {
    throw new Error('The source Wrangler config could not be read; isolation was not checked.');
  }
  for (const file of ['worker/xpm-read-test.ts', 'migrations-d1/0013_xpm_read_proof.sql']) {
    let regularFile = false;
    try {
      regularFile = (await stat(join(root, file))).isFile();
    } catch {
      // Report only the known source path, never input file contents.
    }
    requireCondition(regularFile, `Required source file is missing: ${file}`);
  }
  const path = join(root, CONFIG_PATH);
  const config =
    action === 'generate' ? makeTestConfig(settings, production) : await readJson(path, 'Config');
  const summary = validateTestConfig(config, settings, production, { allowEnabled });
  if (action === 'generate') {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      // Refuse to overwrite an existing config or a symlink, including an earlier generated file.
      await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    } catch {
      throw new Error(
        'Config was not written. Review/remove the previous generated file before regenerating.',
      );
    }
  }
  return {
    ...summary,
    configPath: CONFIG_PATH,
    configurationFingerprintSha256: createHash('sha256')
      .update(JSON.stringify(config))
      .digest('hex'),
  };
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  let settingsFile;
  let allowEnabled = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--settings' && settingsFile === undefined) {
      settingsFile = args[++index];
    } else if (args[index] === '--allow-enabled' && !allowEnabled) {
      allowEnabled = true;
    } else {
      throw new Error(
        'Usage: generate|check --settings <private.json> [--allow-enabled for check]',
      );
    }
  }
  const summary = await runTestConfig({ action, settingsFile, allowEnabled });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`XPM test configuration failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
