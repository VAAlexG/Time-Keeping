import { execFile } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const configText = '[extend]\nuseDefault = true\n';
const historyOptions = '--all --full-history --diff-merges=separate';
const findingExitCode = 2;

// Published upstream archive, verified before extraction or execution. Deliberately
// support one reviewed CI platform instead of downloading an unverified fallback.
export const scannerRelease = Object.freeze({
  name: 'Gitleaks',
  version: '8.30.1',
  platform: 'linux-x64',
  url: 'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz',
  checksumUrl:
    'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_checksums.txt',
  archiveSha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
  binarySha256: '88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509',
});

async function execute(command, args, cwd) {
  try {
    const result = await execFileAsync(command, args, {
      cwd,
      encoding: 'utf8',
      timeout: 330_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1', GIT_NO_REPLACE_OBJECTS: '1' },
    });
    return { ...result, exitCode: 0, signal: null, executionError: null };
  } catch (error) {
    return {
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      exitCode: Number.isInteger(error.code) ? error.code : null,
      signal: error.signal ?? null,
      executionError: typeof error.code === 'string' || error.killed ? 'PROCESS_FAILED' : null,
    };
  }
}

async function git(cwd, args) {
  const result = await execute('git', args, cwd);
  if (result.exitCode !== 0 || result.signal || result.executionError)
    throw new Error('Git provenance or coverage could not be established.');
  return result.stdout;
}

export async function repositoryState(cwd) {
  const commitSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  if (!/^[a-f0-9]{40,64}$/.test(commitSha)) throw new Error('Git HEAD could not be established.');
  if ((await git(cwd, ['rev-parse', '--is-shallow-repository'])).trim() !== 'false')
    throw new Error('Full history is required; shallow repositories fail.');
  const refs = await git(cwd, ['for-each-ref', '--format=%(refname) %(objectname)']);
  if (/^refs\/replace\//m.test(refs))
    throw new Error('Git replacement refs require review before a complete history scan.');
  const graftPath = (await git(cwd, ['rev-parse', '--git-path', 'info/grafts'])).trim();
  try {
    const graft = await lstat(resolve(cwd, graftPath));
    if (!graft.isFile() || graft.size !== 0)
      throw new Error('Git grafts require review before a complete history scan.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const commits = (await git(cwd, ['rev-list', '--all', 'HEAD'])).trim().split('\n').sort();
  return {
    commitSha,
    refs,
    refCount: refs.trim().split('\n').filter(Boolean).length,
    refsSha256: sha256(refs),
    reachableCommitCount: commits.length,
    commitsSha256: sha256(commits.join('\n')),
  };
}

export async function assertRepositoryUnchanged(cwd, before) {
  const after = await repositoryState(cwd);
  if (
    before.commitSha !== after.commitSha ||
    before.refsSha256 !== after.refsSha256 ||
    before.commitsSha256 !== after.commitsSha256
  )
    throw new Error(
      'Git HEAD or history changed during scanning; repeat against a stable revision.',
    );
}

const nonnegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;

// Neither stdout nor stderr is copied to the evidence or console: even redacted
// scanner output can contain unrelated values in source lines or commit metadata.
export function assessSecretScan({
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
    findingCount: null,
    findings: [],
    reason,
  });
  if (signal || executionError) return incomplete('Scanner process did not complete.');
  if (![0, findingExitCode].includes(exitCode))
    return incomplete('Scanner returned an error exit code.');
  if (/(?:^|\s)(?:ERR|FTL|PNC)(?:\s|$)|partial scan/i.test(stderr))
    return incomplete('Scanner reported an error or partial scan.');
  if (
    stderr.split('\n').some((line) => /\bWRN\b/.test(line) && !/\bleaks found: \d+\s*$/.test(line))
  )
    return incomplete('Scanner reported a warning that requires review.');

  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    return incomplete('Scanner did not return a complete JSON report.');
  }
  if (
    !Array.isArray(report) ||
    !report.every(
      (finding) =>
        finding !== null &&
        typeof finding === 'object' &&
        typeof finding.RuleID === 'string' &&
        /^[a-z0-9-]+$/.test(finding.RuleID) &&
        typeof finding.File === 'string' &&
        finding.File.length > 0 &&
        nonnegativeInteger(finding.StartLine) &&
        nonnegativeInteger(finding.EndLine) &&
        finding.EndLine >= finding.StartLine &&
        (!finding.Commit || /^[a-f0-9]{40,64}$/.test(finding.Commit)),
    )
  )
    return incomplete('Scanner report has an unexpected structure.');
  if ((exitCode === findingExitCode) !== report.length > 0)
    return incomplete('Scanner exit code and findings disagree.');
  const scannedBytes = /\bscanned ~(\d+) bytes\b/.exec(stderr);
  if (!scannedBytes || Number(scannedBytes[1]) === 0)
    return incomplete('Scanner did not confirm that content was scanned.');
  if (
    (report.length === 0 && !/\bno leaks found\b/.test(stderr)) ||
    (report.length > 0 && !stderr.includes('leaks found: ' + report.length))
  )
    return incomplete('Scanner completion summary and report disagree.');

  return {
    completed: true,
    passed: report.length === 0,
    outcome: report.length ? 'findings_require_private_review' : 'completed_without_findings',
    findingCount: report.length,
    scannedBytes: Number(scannedBytes[1]),
    commitsWithScannedPatches: Number(/\b(\d+) commits scanned\b/.exec(stderr)?.[1] ?? 0),
    // Private triage metadata only. Never retain matched text, secret values,
    // descriptions, commit messages, author details, links, or the raw report.
    findings: report.map((finding) => ({
      ruleId: finding.RuleID,
      file: finding.File,
      startLine: finding.StartLine,
      endLine: finding.EndLine,
      commit: finding.Commit || null,
    })),
    reason: report.length ? 'Potential secrets require private review and disposition.' : null,
  };
}

async function ensureScanner(directory) {
  if (process.platform !== 'linux' || process.arch !== 'x64')
    throw new Error('This pinned scanner runner supports Linux x64 only.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const archive = join(directory, 'gitleaks.tar.gz');
  const binary = join(directory, 'gitleaks');
  try {
    if (sha256(await readFile(binary)) === scannerRelease.binarySha256) return binary;
  } catch {
    // An absent or damaged cache is never executed; obtain the pinned archive.
  }
  const download = await execute(
    'curl',
    [
      '--proto',
      '=https',
      '--tlsv1.2',
      '--fail',
      '--location',
      '--silent',
      '--show-error',
      '--max-time',
      '120',
      '--output',
      archive,
      scannerRelease.url,
    ],
    directory,
  );
  if (download.exitCode !== 0 || download.signal || download.executionError)
    throw new Error('Pinned scanner download failed.');
  if (sha256(await readFile(archive)) !== scannerRelease.archiveSha256)
    throw new Error('Pinned scanner archive checksum does not match.');
  const extraction = await execute(
    'tar',
    ['-xzf', archive, '-C', directory, 'gitleaks'],
    directory,
  );
  if (extraction.exitCode !== 0 || extraction.signal || extraction.executionError)
    throw new Error('Verified scanner archive could not be extracted.');
  if (sha256(await readFile(binary)) !== scannerRelease.binarySha256)
    throw new Error('Pinned scanner executable checksum does not match.');
  await chmod(binary, 0o700);
  return binary;
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const childPath = (parent, name) => `/proc/self/fd/${parent.fd}/${name}`;
// A spawned process does not inherit Node's extra descriptors. Resolve the
// still-open parent's descriptor, not /proc/self/fd in the Git child process.
const repositoryPath = (root) => `/proc/${process.pid}/fd/${root.fd}`;

async function closeHandles(handles) {
  const results = await Promise.allSettled(handles.reverse().map((handle) => handle.close()));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

function pathFailure(error) {
  if (['ELOOP', 'ENOTDIR'].includes(error.code))
    throw new Error(
      'A repository path is a symlink or unsupported directory type; no external content is read.',
    );
  throw error;
}

async function openRepositoryRoot(cwd, openFile = open) {
  if (process.platform !== 'linux')
    throw new Error('Descriptor-anchored snapshots require Linux with procfs.');
  const handles = [];
  try {
    handles.push(await openFile('/', directoryFlags));
    for (const name of resolve(cwd).split('/').filter(Boolean))
      handles.push(await openFile(childPath(handles.at(-1), name), directoryFlags));
    return { root: handles.at(-1), handles };
  } catch (error) {
    await closeHandles(handles);
    pathFailure(error);
  }
}

async function readAnchoredFile(root, parts, openFile = open) {
  const handles = [];
  let parent = root;
  try {
    for (const name of parts.slice(0, -1)) {
      parent = await openFile(childPath(parent, name), directoryFlags);
      handles.push(parent);
    }
    // O_NONBLOCK prevents a swapped-in FIFO from blocking before fstat can
    // reject it. Inspect and read this exact inode; never reopen its pathname.
    const file = await openFile(childPath(parent, parts.at(-1)), fileFlags);
    handles.push(file);
    if (!(await file.stat()).isFile())
      throw new Error('A tracked file has an unsupported working-tree type.');
    return await file.readFile();
  } catch (error) {
    pathFailure(error);
  } finally {
    await closeHandles(handles);
  }
}

async function assertNoSuppression(root, openFile = open) {
  try {
    const content = await readAnchoredFile(root, ['.gitleaksignore'], openFile);
    if (content.toString().trim())
      throw new Error('Repository Gitleaks suppression requires explicit private review.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// The injected opener is for deterministic filesystem-race regression tests;
// CLI callers always use Node's open implementation and fixed flags.
export async function checkRepositorySuppression(cwd, { openFile = open } = {}) {
  const repository = await openRepositoryRoot(cwd, openFile);
  try {
    await assertNoSuppression(repository.root, openFile);
  } finally {
    await closeHandles(repository.handles);
  }
}

async function snapshotFromRoot(root, destination, openFile = open) {
  const entries = (await git(repositoryPath(root), ['ls-files', '--stage', '-z']))
    .split('\0')
    .filter(Boolean);
  const digests = [];
  let deleted = 0;
  let bytes = 0;
  for (const entry of entries) {
    const match = /^(\d+) [a-f0-9]+ (\d)\t([\s\S]+)$/.exec(entry);
    if (!match || match[2] !== '0') throw new Error('Tracked files include unresolved entries.');
    const [, mode, , name] = match;
    if (
      !['100644', '100755'].includes(mode) ||
      isAbsolute(name) ||
      name.split('/').some((part) => !part || part === '.' || part === '..') ||
      name.includes('\ufffd')
    )
      throw new Error('Unsupported tracked path, symlink, or submodule requires review.');
    let content;
    try {
      content = await readAnchoredFile(root, name.split('/'), openFile);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      deleted += 1;
      digests.push([name, 'deleted']);
      continue;
    }
    if (content.subarray(0, 80).toString().startsWith('version https://git-lfs.github.com/spec/v1'))
      throw new Error('Git LFS content requires a separate verified scan.');
    // Gitleaks also auto-loads an ignore file from its target directory, even
    // when --gitleaks-ignore-path is supplied. Refuse this silent suppression.
    if (name === '.gitleaksignore' && content.toString().trim())
      throw new Error('Repository Gitleaks suppression requires explicit private review.');
    const target = resolve(destination, name);
    if (!target.startsWith(resolve(destination) + sep)) throw new Error('Unsafe snapshot path.');
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, content, { mode: 0o600 });
    digests.push([name, sha256(content)]);
    bytes += content.length;
  }
  return {
    trackedEntries: entries.length,
    filesCopied: entries.length - deleted,
    deletedTrackedFiles: deleted,
    bytesCopied: bytes,
    snapshotSha256: sha256(JSON.stringify(digests.sort(([a], [b]) => a.localeCompare(b)))),
  };
}

export async function snapshotTrackedFiles(cwd, destination, { openFile = open } = {}) {
  const repository = await openRepositoryRoot(cwd, openFile);
  try {
    return await snapshotFromRoot(repository.root, destination, openFile);
  } finally {
    await closeHandles(repository.handles);
  }
}

export async function snapshotGitHistory(cwd, destination, expected) {
  const temporary = dirname(destination);
  const bundle = join(temporary, 'history.bundle');
  const template = join(temporary, 'empty-git-template');
  await mkdir(template, { mode: 0o700 });
  // Gitleaks discovers .gitleaksignore under its source even when an explicit
  // ignore path is supplied. Its history source must therefore be independent
  // of the mutable working tree. Include detached HEAD as well as every ref.
  await git(cwd, ['bundle', 'create', bundle, '--all', 'HEAD']);
  await git(temporary, [
    'clone',
    '--mirror',
    '--no-hardlinks',
    '--template=' + template,
    '--',
    bundle,
    destination,
  ]);
  await assertRepositoryUnchanged(destination, expected);
  await checkRepositorySuppression(destination);
  return {
    source: 'Private bare mirror restored from a bundle of --all and explicit HEAD',
    commitSha: expected.commitSha,
    refCount: expected.refCount,
    refsSha256: expected.refsSha256,
    reachableCommitCount: expected.reachableCommitCount,
    commitsSha256: expected.commitsSha256,
  };
}

export async function runSecretScan({
  cwd = process.cwd(),
  outputDir = '.codex-tmp/secret-scan',
} = {}) {
  const output = resolve(cwd, outputDir);
  const privateDirectory = join(output, 'private');
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  const manifest = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    scanner: { ...scannerRelease, observedVersion: null, verifiedBinary: false },
    policy: {
      rules: 'Pinned release built-in rules and built-in false-positive filters',
      configSha256: sha256(configText),
      baseline: false,
      repositoryConfig: false,
      repositoryIgnore: false,
      inlineAllowComments: false,
      maxDecodeDepth: 5,
      maxArchiveDepth: 3,
      maxTargetMegabytes: 0,
      findingsFail: true,
      incompleteScansFail: true,
      trackedFileReads:
        'Linux directory descriptors; O_NOFOLLOW at every component; fstat/read on the same file handle',
    },
    provenance: {},
    coverage: { historyOptions, historySnapshot: null, trackedTree: null },
    scans: [],
    errors: [],
    limitations: [
      'Pattern-based detection can miss secrets and can flag synthetic examples; no credential is validated against a provider.',
      'History covers text patches reachable from all locally available refs and HEAD, including merge-parent diffs; unreachable/deleted remote refs, reflogs, and unavailable objects are outside scope.',
      'Gitleaks reports commits with scanned patches, which can be fewer than reachable commits when commits have no relevant patch.',
      'Current-tree coverage is tracked working-tree files; untracked/ignored local files and deployed secrets are outside scope.',
      'Descriptor anchoring prevents symlink substitutions from redirecting snapshot reads; it does not freeze in-place writes. The before/after snapshot digest still requires a stable working tree.',
      'Built-in rule filters apply. Binary content, archive/decode depth limits, and historical LFS/submodule payloads limit detection.',
      'This is secret-scanning evidence, not penetration testing or security-assessment acceptance.',
    ],
    completed: false,
    passed: false,
  };
  const save = () =>
    writeFile(join(output, 'summary.json'), JSON.stringify(manifest, null, 2) + '\n', {
      mode: 0o600,
    });
  await save();
  for (const scope of ['history', 'tracked-tree'])
    await rm(join(privateDirectory, scope + '.metadata.json'), { force: true });

  let temporary;
  let repository;
  try {
    repository = await openRepositoryRoot(cwd);
    const anchoredCwd = repositoryPath(repository.root);
    const historyBefore = await repositoryState(anchoredCwd);
    const { refs, ...historyProvenance } = historyBefore;
    manifest.provenance = {
      ...historyProvenance,
      dirty: Boolean((await git(anchoredCwd, ['status', '--porcelain=v1'])).trim()),
      shallow: false,
      gitHistoryOverrides: false,
      nodeVersion: process.version,
    };
    await writeFile(join(privateDirectory, 'refs.txt'), refs, { mode: 0o600 });
    // Do not allow an ignored/untracked suppression file in the live Git scan either.
    await assertNoSuppression(repository.root);
    temporary = await mkdtemp(join(tmpdir(), 'timekeeper-secret-scan-'));
    const snapshot = join(temporary, 'tracked-tree');
    await mkdir(snapshot, { mode: 0o700 });
    manifest.coverage.trackedTree = await snapshotFromRoot(repository.root, snapshot);
    if (!manifest.coverage.trackedTree.filesCopied) throw new Error('No tracked files to scan.');
    const historySnapshot = join(temporary, 'history');
    manifest.coverage.historySnapshot = await snapshotGitHistory(
      anchoredCwd,
      historySnapshot,
      historyBefore,
    );
    const configPath = join(temporary, 'scanner.toml');
    const ignorePath = join(temporary, 'empty.ignore');
    await writeFile(configPath, configText, { mode: 0o600 });
    await writeFile(ignorePath, '', { mode: 0o600 });
    const binary = await ensureScanner(join(output, 'tool'));
    const version = await execute(binary, ['version'], temporary);
    if (version.exitCode !== 0 || version.stdout.trim() !== scannerRelease.version)
      throw new Error('Pinned scanner version could not be confirmed.');
    manifest.scanner.observedVersion = version.stdout.trim();
    manifest.scanner.verifiedBinary = true;
    await save();
    for (const [scope, mode, target] of [
      ['history', 'git', historySnapshot],
      ['tracked-tree', 'dir', snapshot],
    ]) {
      const startedAt = new Date().toISOString();
      const args = [
        mode,
        ...(mode === 'git' ? ['--log-opts=' + historyOptions] : []),
        '--redact=100',
        '--exit-code=' + findingExitCode,
        '--no-banner',
        '--no-color',
        '--log-level=info',
        '--max-decode-depth=5',
        '--max-archive-depth=3',
        '--max-target-megabytes=0',
        '--timeout=300',
        '--ignore-gitleaks-allow',
        '--gitleaks-ignore-path=' + ignorePath,
        '--config=' + configPath,
        '--report-format=json',
        '--report-path=-',
        target,
      ];
      const result = await execute(binary, args, temporary);
      const { findings, ...assessment } = assessSecretScan(result);
      await writeFile(
        join(privateDirectory, scope + '.metadata.json'),
        JSON.stringify(findings, null, 2) + '\n',
        { mode: 0o600 },
      );
      manifest.scans.push({
        scope,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: result.exitCode,
        signal: result.signal,
        executionError: result.executionError,
        ...assessment,
      });
      await save();
    }
    await assertRepositoryUnchanged(anchoredCwd, historyBefore);
    const verifyDirectory = join(temporary, 'verification');
    await mkdir(verifyDirectory, { mode: 0o700 });
    const after = await snapshotFromRoot(repository.root, verifyDirectory);
    if (after.snapshotSha256 !== manifest.coverage.trackedTree.snapshotSha256)
      throw new Error('Tracked files changed during scanning; repeat against a stable tree.');
    manifest.completed =
      manifest.scans.length === 2 && manifest.scans.every((scan) => scan.completed);
    manifest.passed = manifest.completed && manifest.scans.every((scan) => scan.passed);
  } catch (error) {
    // Messages generated by this runner are fixed strings; OS/tool error text
    // can contain filenames or values and must not reach public evidence.
    manifest.errors.push(
      error.code
        ? 'A filesystem operation failed; private investigation is required.'
        : error.message,
    );
  } finally {
    if (repository) await closeHandles(repository.handles);
    if (temporary) await rm(temporary, { recursive: true, force: true });
    manifest.finishedAt = new Date().toISOString();
    await save();
  }
  return manifest;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length > 3) throw new Error('Unexpected arguments.');
    const summary = await runSecretScan({ outputDir: process.argv[2] });
    for (const scan of summary.scans)
      console.log(`${scan.scope}: ${scan.outcome}; findings=${scan.findingCount ?? 'unknown'}`);
    for (const reason of summary.errors) console.error(reason);
    console.log(`Secret scan completed: ${summary.completed}; policy passed: ${summary.passed}`);
    process.exitCode = summary.passed ? 0 : 1;
  } catch {
    console.error('Secret-scanning evidence could not be completed. No clean result is available.');
    process.exitCode = 1;
  }
}
