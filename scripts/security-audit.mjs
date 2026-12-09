import { execFile } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const severities = ['info', 'low', 'moderate', 'high', 'critical'];
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const scans = [
  {
    scope: 'full',
    args: ['audit', '--package-lock-only', '--include=dev', '--json', '--audit-level=high'],
  },
  {
    scope: 'production',
    args: ['audit', '--package-lock-only', '--omit=dev', '--json', '--audit-level=high'],
  },
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

// A usable report and a successful process are separate requirements.
// In particular, an npm registry error is never a report of zero vulnerabilities.
export function assessAudit({
  stdout,
  stderr = '',
  exitCode,
  signal = null,
  executionError = null,
}) {
  const incomplete = (reason) => ({
    completed: false,
    passed: false,
    outcome: 'incomplete',
    severityCounts: null,
    reason,
  });

  if (executionError || signal) return incomplete('Audit process did not complete.');
  if (![0, 1].includes(exitCode)) return incomplete('Unexpected audit process exit code.');
  if (/\bnpm\s+(?:ERR!|error\b)/i.test(stderr))
    return incomplete('npm reported an execution error.');

  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    return incomplete('Audit output is not valid JSON.');
  }
  if (!isObject(report) || Object.hasOwn(report, 'error'))
    return incomplete('Audit returned an error report.');
  if (report.auditReportVersion !== 2 || !isObject(report.vulnerabilities)) {
    return incomplete('Unsupported or incomplete audit report.');
  }

  const counts = report.metadata?.vulnerabilities;
  if (!isObject(counts) || ![...severities, 'total'].every((key) => isCount(counts[key]))) {
    return incomplete('Audit severity counts are missing or invalid.');
  }
  const actual = Object.fromEntries(severities.map((severity) => [severity, 0]));
  for (const vulnerability of Object.values(report.vulnerabilities)) {
    if (!isObject(vulnerability) || !severities.includes(vulnerability.severity)) {
      return incomplete('Audit vulnerability details are incomplete.');
    }
    actual[vulnerability.severity] += 1;
  }
  if (
    severities.some((severity) => actual[severity] !== counts[severity]) ||
    severities.reduce((total, severity) => total + counts[severity], 0) !== counts.total
  ) {
    return incomplete('Audit details and severity counts disagree.');
  }

  const exceedsThreshold = counts.high > 0 || counts.critical > 0;
  if (exitCode !== 0 && !exceedsThreshold) {
    return incomplete('npm failed without reporting a high or critical finding.');
  }
  return {
    completed: true,
    passed: !exceedsThreshold,
    outcome: exceedsThreshold
      ? 'high_or_critical_findings'
      : counts.total > 0
        ? 'completed_with_findings_below_threshold'
        : 'completed_without_findings',
    severityCounts: Object.fromEntries([...severities, 'total'].map((key) => [key, counts[key]])),
    reason: exceedsThreshold ? 'High or critical vulnerabilities require review.' : null,
  };
}

export function commandForExecution(command, args, platform = process.platform) {
  if (platform === 'win32' && command === 'npm.cmd') {
    // Windows cannot exec a .cmd file directly. Only these fixed, shell-safe
    // audit/version arguments reach cmd.exe; never interpolate caller paths.
    if (!args.every((arg) => /^[a-zA-Z0-9=._-]+$/.test(arg))) {
      throw new Error('Unexpected npm argument.');
    }
    return ['cmd.exe', ['/d', '/s', '/c', 'npm.cmd ' + args.join(' ')]];
  }
  return [command, args];
}

async function execute(command, args, cwd) {
  try {
    const [executable, commandArgs] = commandForExecution(command, args);
    const result = await execFileAsync(executable, commandArgs, {
      cwd,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { ...result, exitCode: 0, signal: null, executionError: null };
  } catch (error) {
    return {
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      exitCode: Number.isInteger(error.code) ? error.code : null,
      signal: error.signal ?? null,
      executionError:
        typeof error.code === 'string' ? error.code : error.killed ? 'PROCESS_TERMINATED' : null,
    };
  }
}

async function lockHash(cwd) {
  return createHash('sha256')
    .update(await readFile(resolve(cwd, 'package-lock.json')))
    .digest('hex');
}

export async function runSecurityAudit({
  cwd = process.cwd(),
  outputDir = '.codex-tmp/security-audit',
  run = execute,
} = {}) {
  const directory = resolve(cwd, outputDir);
  await mkdir(directory, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    policy: { auditLevel: 'high', packageLockOnly: true, automaticFixes: false },
    advisorySnapshot: {
      version: null,
      timestamp: null,
      status: 'not_exposed_by_npm_audit',
      note: 'Run timestamps describe this scan, not the registry advisory database snapshot.',
    },
    provenance: {
      nodeVersion: process.version,
      npmVersion: null,
      commitSha: null,
      dirty: null,
      lockfileSha256: null,
    },
    provenanceErrors: [],
    scans: [],
    completed: false,
    passed: false,
  };
  const saveManifest = () =>
    writeFile(resolve(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  // Replace the previous manifest before doing work, so an interrupted run cannot look successful.
  await saveManifest();
  for (const scan of scans) {
    await rm(resolve(directory, scan.scope + '.audit.json'), { force: true });
    await rm(resolve(directory, scan.scope + '.stderr.txt'), { force: true });
  }

  for (const [key, command, args] of [
    ['npmVersion', npmCommand, ['--version']],
    ['commitSha', 'git', ['rev-parse', 'HEAD']],
    ['dirty', 'git', ['status', '--porcelain=v1', '--untracked-files=normal']],
  ]) {
    const result = await run(command, args, cwd);
    const value = result.stdout.trim();
    if (
      result.exitCode !== 0 ||
      result.signal ||
      result.executionError ||
      (key === 'npmVersion' && !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value)) ||
      (key === 'commitSha' && !/^[a-f0-9]{40,64}$/i.test(value))
    ) {
      manifest.provenanceErrors.push('Could not establish ' + key + '.');
    } else {
      manifest.provenance[key] = key === 'dirty' ? value.length > 0 : value;
    }
  }
  try {
    manifest.provenance.lockfileSha256 = await lockHash(cwd);
  } catch {
    manifest.provenanceErrors.push('Could not read package-lock.json.');
  }
  await saveManifest();

  for (const scan of scans) {
    const startedAt = new Date().toISOString();
    const result = await run(npmCommand, scan.args, cwd);
    const stdoutFile = scan.scope + '.audit.json';
    const stderrFile = scan.scope + '.stderr.txt';
    await writeFile(resolve(directory, stdoutFile), result.stdout);
    await writeFile(resolve(directory, stderrFile), result.stderr);
    manifest.scans.push({
      scope: scan.scope,
      command: { executable: npmCommand, args: scan.args },
      startedAt,
      finishedAt: new Date().toISOString(),
      exitCode: result.exitCode,
      signal: result.signal,
      executionError: result.executionError,
      stdoutFile,
      stderrFile,
      ...assessAudit(result),
    });
    await saveManifest();
  }

  try {
    if ((await lockHash(cwd)) !== manifest.provenance.lockfileSha256) {
      manifest.provenanceErrors.push('package-lock.json changed during the audit.');
    }
  } catch {
    manifest.provenanceErrors.push('Could not verify package-lock.json after the audit.');
  }
  manifest.finishedAt = new Date().toISOString();
  manifest.completed =
    manifest.provenanceErrors.length === 0 && manifest.scans.every((scan) => scan.completed);
  manifest.passed = manifest.completed && manifest.scans.every((scan) => scan.passed);
  await saveManifest();
  return manifest;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length > 3) throw new Error('Unexpected arguments.');
    const manifest = await runSecurityAudit({ outputDir: process.argv[2] });
    for (const scan of manifest.scans) {
      console.log(
        scan.scope +
          ': ' +
          scan.outcome +
          (scan.severityCounts ? ' ' + JSON.stringify(scan.severityCounts) : ''),
      );
    }
    for (const reason of manifest.provenanceErrors) console.error(reason);
    console.log('Audit completed: ' + manifest.completed + '; policy passed: ' + manifest.passed);
    process.exitCode = manifest.passed ? 0 : 1;
  } catch {
    console.error(
      'Security audit evidence could not be completed. Inspect the output directory and retry after resolving the error.',
    );
    process.exitCode = 1;
  }
}
