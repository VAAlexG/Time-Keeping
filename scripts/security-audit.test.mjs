import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assessAudit, commandForExecution, runSecurityAudit } from './security-audit.mjs';

function audit(severities = []) {
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: severities.length };
  const vulnerabilities = {};
  severities.forEach((severity, index) => {
    counts[severity] += 1;
    vulnerabilities['dependency-' + index] = { severity };
  });
  return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: counts } };
}

const result = (report, exitCode = 0, extra = {}) => ({
  stdout: JSON.stringify(report),
  stderr: '',
  exitCode,
  signal: null,
  executionError: null,
  ...extra,
});

test('a completed audit distinguishes no findings from non-blocking findings', () => {
  const clean = assessAudit(result(audit()));
  assert.equal(clean.completed, true);
  assert.equal(clean.passed, true);
  assert.equal(clean.outcome, 'completed_without_findings');
  const findings = assessAudit(result(audit(['low', 'moderate'])));
  assert.equal(findings.completed, true);
  assert.equal(findings.passed, true);
  assert.equal(findings.outcome, 'completed_with_findings_below_threshold');
  assert.deepEqual(findings.severityCounts, {
    info: 0,
    low: 1,
    moderate: 1,
    high: 0,
    critical: 0,
    total: 2,
  });
});

test('high and critical findings fail policy even if npm unexpectedly exits successfully', () => {
  for (const severity of ['high', 'critical']) {
    for (const exitCode of [0, 1]) {
      const assessment = assessAudit(result(audit([severity]), exitCode));
      assert.equal(assessment.completed, true);
      assert.equal(assessment.passed, false);
      assert.equal(assessment.outcome, 'high_or_critical_findings');
    }
  }
});

test('registry errors cannot be represented as a zero-finding scan', () => {
  for (const report of [
    { error: { code: 'ENOTFOUND', summary: 'Registry unavailable' } },
    { ...audit(), error: { code: 'EAUDITENDPOINT' } },
  ]) {
    const assessment = assessAudit(result(report, 1));
    assert.equal(assessment.completed, false);
    assert.equal(assessment.passed, false);
    assert.equal(assessment.severityCounts, null);
  }
});

test('truncated, unsupported and inconsistent reports fail closed', () => {
  const missingCount = audit();
  delete missingCount.metadata.vulnerabilities.critical;
  const negativeCount = audit();
  negativeCount.metadata.vulnerabilities.high = -1;
  const missingFinding = audit(['high']);
  missingFinding.vulnerabilities = {};
  const incorrectTotal = audit(['low']);
  incorrectTotal.metadata.vulnerabilities.total = 0;
  for (const entry of [
    { ...result(audit()), stdout: '{"auditReportVersion":2' },
    result({}),
    result({ ...audit(), auditReportVersion: 3 }),
    result(missingCount),
    result(negativeCount),
    result(missingFinding),
    result(incorrectTotal),
  ]) {
    assert.equal(assessAudit(entry).completed, false);
    assert.equal(assessAudit(entry).passed, false);
  }
});

test('execution failures invalidate otherwise usable reports while npm warnings do not', () => {
  for (const extra of [
    { exitCode: 1 },
    { exitCode: 2 },
    { exitCode: null, signal: 'SIGTERM' },
    { executionError: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
    { stderr: 'npm error code ECONNRESET' },
    { stderr: 'npm ERR! audit endpoint unavailable' },
  ]) {
    assert.equal(assessAudit(result(audit(), 0, extra)).completed, false);
  }
  assert.equal(
    assessAudit(result(audit(), 0, { stderr: 'npm warn a configuration notice' })).passed,
    true,
  );
});

test('Windows npm uses the command interpreter without accepting shell syntax', () => {
  const args = ['audit', '--package-lock-only', '--include=dev', '--json', '--audit-level=high'];
  const [executable, commandArgs] = commandForExecution('npm.cmd', args, 'win32');
  assert.equal(executable, 'cmd.exe');
  assert.deepEqual(commandArgs, ['/d', '/s', '/c', 'npm.cmd ' + args.join(' ')]);
  for (const argument of ['audit & whoami', '%TOKEN%', '"audit"', 'audit\nwhoami']) {
    assert.throws(() => commandForExecution('npm.cmd', [argument], 'win32'));
  }
  assert.deepEqual(commandForExecution('npm', args, 'linux'), ['npm', args]);
});

test('both scopes preserve raw evidence when one audit fails, with verifiable provenance', async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), 'timekeeper-audit-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const lock = '{"lockfileVersion":3,"packages":{}}\n';
  await writeFile(join(cwd, 'package-lock.json'), lock);
  const calls = [];
  const registryFailure = result({ error: { code: 'ECONNRESET' } }, 1, {
    stderr: 'npm error code ECONNRESET\n',
  });
  const run = async (command, args) => {
    calls.push([command, args]);
    if (args[0] === '--version') return { ...result(null), stdout: '10.9.2\n' };
    if (args[0] === 'rev-parse') return { ...result(null), stdout: 'a'.repeat(40) + '\n' };
    if (args[0] === 'status') return { ...result(null), stdout: ' M package-lock.json\n' };
    return args.includes('--include=dev') ? registryFailure : result(audit(['moderate']));
  };
  const manifest = await runSecurityAudit({ cwd, outputDir: 'evidence', run });
  assert.equal(manifest.completed, false);
  assert.equal(manifest.passed, false);
  assert.equal(manifest.scans.length, 2);
  assert.equal(manifest.scans[0].severityCounts, null);
  assert.equal(manifest.scans[1].completed, true);
  assert.equal(manifest.scans[1].severityCounts.moderate, 1);
  assert.equal(manifest.provenance.dirty, true);
  assert.equal(manifest.provenance.commitSha, 'a'.repeat(40));
  assert.equal(manifest.provenance.lockfileSha256, createHash('sha256').update(lock).digest('hex'));
  assert.match(manifest.startedAt, /Z$/);
  assert.match(manifest.finishedAt, /Z$/);
  assert.equal(manifest.advisorySnapshot.version, null);
  assert.equal(manifest.advisorySnapshot.timestamp, null);
  assert.equal(manifest.advisorySnapshot.status, 'not_exposed_by_npm_audit');
  assert.equal(
    await readFile(join(cwd, 'evidence/full.audit.json'), 'utf8'),
    registryFailure.stdout,
  );
  assert.equal(
    await readFile(join(cwd, 'evidence/full.stderr.txt'), 'utf8'),
    registryFailure.stderr,
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(cwd, 'evidence/manifest.json'), 'utf8')),
    manifest,
  );
  const auditCalls = calls.filter(([, args]) => args[0] === 'audit');
  assert.equal(auditCalls.length, 2);
  assert.ok(
    auditCalls.every(
      ([, args]) => args.includes('--package-lock-only') && args.includes('--audit-level=high'),
    ),
  );
  assert.ok(auditCalls[1][1].includes('--omit=dev'));
  assert.ok(calls.every(([, args]) => !args.includes('fix')));
});

test('a changed lockfile or missing commit makes the evidence incomplete', async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), 'timekeeper-audit-provenance-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}\n');
  const run = async (command, args) => {
    if (args[0] === '--version') return { ...result(null), stdout: '10.9.2\n' };
    if (args[0] === 'rev-parse') return { ...result(null, 128), stderr: 'fatal: no repository\n' };
    if (args[0] === 'status') return { ...result(null), stdout: '' };
    await writeFile(join(cwd, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n');
    return result(audit());
  };
  const manifest = await runSecurityAudit({ cwd, outputDir: 'evidence', run });
  assert.equal(
    manifest.scans.every((scan) => scan.completed),
    true,
  );
  assert.equal(manifest.completed, false);
  assert.equal(manifest.passed, false);
  assert.equal(manifest.provenance.commitSha, null);
  assert.ok(manifest.provenanceErrors.some((error) => error.includes('commitSha')));
  assert.ok(manifest.provenanceErrors.some((error) => error.includes('changed during')));
});
