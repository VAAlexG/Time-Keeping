import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  assertRepositoryUnchanged,
  assessSecretScan,
  repositoryState,
  snapshotTrackedFiles,
} from './secret-scan.mjs';

const execFileAsync = promisify(execFile);
const clean = {
  stdout: '[]',
  stderr: '12:00PM INF scanned ~120 bytes (120 B) in 1ms\n12:00PM INF no leaks found\n',
  exitCode: 0,
};
const sensitive = ['private', 'value', 'must', 'not', 'escape'].join('-');
const finding = {
  RuleID: 'generic-api-key',
  File: 'fixture.txt',
  StartLine: 1,
  EndLine: 1,
  Commit: 'a'.repeat(40),
  Secret: sensitive,
  Match: sensitive,
  Description: sensitive,
  Message: sensitive,
  Author: sensitive,
  Email: sensitive,
};
const found = {
  stdout: JSON.stringify([finding]),
  stderr: '12:00PM INF scanned ~120 bytes (120 B) in 1ms\n12:00PM WRN leaks found: 1\n',
  exitCode: 2,
};

test('a completed zero-finding scan requires a usable report and completion evidence', () => {
  const result = assessSecretScan(clean);
  assert.equal(result.completed, true);
  assert.equal(result.passed, true);
  assert.equal(result.findingCount, 0);
  assert.equal(result.scannedBytes, 120);
});

test('findings fail the policy and only private location metadata survives', () => {
  const result = assessSecretScan(found);
  assert.equal(result.completed, true);
  assert.equal(result.passed, false);
  assert.equal(result.findingCount, 1);
  assert.deepEqual(result.findings, [
    {
      ruleId: 'generic-api-key',
      file: 'fixture.txt',
      startLine: 1,
      endLine: 1,
      commit: 'a'.repeat(40),
    },
  ]);
  assert.equal(JSON.stringify(result).includes(sensitive), false);
  const { findings: privateMetadata, ...publicSummary } = result;
  assert.equal(privateMetadata.length, 1);
  assert.equal(JSON.stringify(publicSummary).includes('fixture.txt'), false);
});

test('process errors, timeouts, partial scans, and unexpected warnings never pass', () => {
  for (const override of [
    { exitCode: 1 },
    { exitCode: 126 },
    { executionError: 'PROCESS_FAILED' },
    { signal: 'SIGTERM' },
    { stderr: clean.stderr + '12:00PM ERR extraction failed\n' },
    { stderr: clean.stderr + '12:00PM WRN partial scan completed in 1ms\n' },
    { stderr: clean.stderr + '12:00PM WRN some files were skipped\n' },
  ]) {
    const result = assessSecretScan({ ...clean, ...override });
    assert.equal(result.completed, false);
    assert.equal(result.passed, false);
    assert.equal(result.findingCount, null);
  }
});

test('missing, malformed, truncated, or contradictory reports never pass', () => {
  for (const override of [
    { stdout: '' },
    { stdout: '[{' },
    { stdout: '{}' },
    { stdout: '[null]' },
    { stdout: '[{"RuleID":"sample"}]' },
    { stdout: JSON.stringify([finding]) },
    { exitCode: 2 },
    { stderr: '' },
    { stderr: clean.stderr.replace('120 bytes', '0 bytes') },
    { stderr: clean.stderr.replace('no leaks found', 'leaks found: 1') },
  ]) {
    const result = assessSecretScan({ ...clean, ...override });
    assert.equal(result.completed, false);
    assert.equal(result.passed, false);
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'timekeeper-secret-scan-test-'));
  const repository = join(root, 'repository');
  const snapshot = join(root, 'snapshot');
  await execFileAsync('git', ['init', '--quiet', repository]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileAsync(
      'git',
      ['-c', 'user.name=Test fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd: repository },
    );
  return { repository, snapshot, git };
}

test('the snapshot reads tracked working-tree contents and excludes untracked private files', async (t) => {
  const { repository, snapshot, git } = await fixture(t);
  await writeFile(join(repository, 'tracked.txt'), 'index version');
  await git('add', 'tracked.txt');
  await writeFile(join(repository, 'tracked.txt'), 'working version');
  await writeFile(join(repository, 'untracked.txt'), sensitive);
  const result = await snapshotTrackedFiles(repository, snapshot);
  assert.deepEqual(await readdir(snapshot), ['tracked.txt']);
  assert.equal(await readFile(join(snapshot, 'tracked.txt'), 'utf8'), 'working version');
  assert.equal(result.trackedEntries, 1);
  assert.equal(result.filesCopied, 1);
  assert.equal(result.deletedTrackedFiles, 0);
  assert.match(result.snapshotSha256, /^[a-f0-9]{64}$/);
});

test('tracked deletions are explicit and change the snapshot digest', async (t) => {
  const { repository, snapshot, git } = await fixture(t);
  await writeFile(join(repository, 'tracked.txt'), 'tracked content');
  await git('add', 'tracked.txt');
  const before = await snapshotTrackedFiles(repository, snapshot);
  await rm(join(repository, 'tracked.txt'));
  const after = await snapshotTrackedFiles(repository, snapshot);
  assert.equal(after.filesCopied, 0);
  assert.equal(after.deletedTrackedFiles, 1);
  assert.notEqual(after.snapshotSha256, before.snapshotSha256);
});

test('tracked symlinks cannot pull private external files into the scan', async (t) => {
  const { repository, snapshot, git } = await fixture(t);
  await symlink('/outside-the-repository/private.txt', join(repository, 'link'));
  await git('add', 'link');
  await assert.rejects(snapshotTrackedFiles(repository, snapshot), /symlink|submodule/);
});

test('a symlinked tracked directory cannot pull private external files into the snapshot', async (t) => {
  const { repository, snapshot, git } = await fixture(t);
  const trackedDirectory = join(repository, 'tracked-directory');
  const externalDirectory = join(repository, '..', 'external');
  await mkdir(trackedDirectory);
  await writeFile(join(trackedDirectory, 'file.txt'), 'tracked content');
  await git('add', '.');
  await mkdir(externalDirectory);
  await writeFile(join(externalDirectory, 'file.txt'), sensitive);
  await rm(trackedDirectory, { recursive: true });
  await symlink(externalDirectory, trackedDirectory);
  await assert.rejects(snapshotTrackedFiles(repository, snapshot), /symlink/);
});

async function committedFixture(t) {
  const result = await fixture(t);
  await writeFile(join(result.repository, 'tracked.txt'), 'unchanged tree');
  await result.git('add', '.');
  await result.git('commit', '--quiet', '-m', 'First fixture commit');
  const first = (await result.git('rev-parse', 'HEAD')).stdout.trim();
  await result.git('commit', '--quiet', '--allow-empty', '-m', 'Second fixture commit');
  const second = (await result.git('rev-parse', 'HEAD')).stdout.trim();
  return { ...result, first, second };
}

test('moving detached HEAD with unchanged refs and tree invalidates recorded provenance', async (t) => {
  const { repository, git, first, second } = await committedFixture(t);
  await git('checkout', '--quiet', '--detach', first);
  const before = await repositoryState(repository);
  await git('checkout', '--quiet', '--detach', second);
  const after = await repositoryState(repository);
  assert.equal(before.refsSha256, after.refsSha256);
  assert.notEqual(before.commitSha, after.commitSha);
  await assert.rejects(assertRepositoryUnchanged(repository, before), /HEAD or history changed/);
});

test('replacement refs cannot hide original historical content', async (t) => {
  const { repository, git, first, second } = await committedFixture(t);
  await git('replace', second, first);
  await assert.rejects(repositoryState(repository), /replacement refs/);
});

test('graft files cannot hide original historical ancestry', async (t) => {
  const { repository, second } = await committedFixture(t);
  await writeFile(join(repository, '.git', 'info', 'grafts'), second + '\n');
  await assert.rejects(repositoryState(repository), /grafts/);
});

test('a repository suppression file cannot silently turn findings into a clean result', async (t) => {
  const { repository, snapshot, git } = await fixture(t);
  await writeFile(join(repository, '.gitleaksignore'), 'fixture.txt:generic-api-key:1\n');
  await git('add', '.gitleaksignore');
  await assert.rejects(snapshotTrackedFiles(repository, snapshot), /suppression/);
});

test('Git LFS pointer files fail rather than claiming their payload was scanned', async (t) => {
  const { repository, snapshot, git } = await fixture(t);
  await writeFile(
    join(repository, 'large.txt'),
    'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 120\n',
  );
  await git('add', 'large.txt');
  await assert.rejects(snapshotTrackedFiles(repository, snapshot), /Git LFS/);
});
