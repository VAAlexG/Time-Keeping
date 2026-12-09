# Repeatable secret scanning

The secret-scanning job checks available Git history and the current tracked files. It uses Gitleaks 8.30.1 from the official upstream release, with a committed SHA-256 pin for both the Linux x64 archive and its executable. The runner verifies the archive before extracting it, verifies the executable before running it, and records the observed version. It does not require a Gitleaks Action license or send candidate credentials to a provider for validation.

## Run and preserve evidence

Use Linux x64 with mounted procfs, Node.js 22.12.0 or later, Git, curl, and tar:

```bash
node --test scripts/secret-scan.test.mjs
node scripts/secret-scan.mjs
```

The scanner is downloaded into the ignored evidence directory. No npm install is needed. To preserve separate runs, provide another ignored output directory:

```bash
node scripts/secret-scan.mjs .codex-tmp/secret-scan-retest
```

The command fails on findings, incomplete scans, missing provenance, unsupported tracked files, checksum/version mismatches, malformed output, and scanner errors. It saves a new incomplete summary before starting, so an interrupted run cannot leave the previous successful summary in place. Scanner findings use exit code 2 internally, distinct from scanner errors; the runner returns exit code 1 for either a failed policy or incomplete evidence.

The summary records start/finish times, scanner version and checksums, Git HEAD, dirty status, reachable commit/ref counts and digests, tracked-file count/bytes/digest, exact history-selection options, process exits, finding counts, completion status, and limitations. Raw output and source matches are never printed or copied to an artifact. Treat `completed: false` as unavailable evidence, regardless of any partial finding count.

## Coverage

CI uses `actions/checkout` with `fetch-depth: 0`, which fetches all branch and tag history. The history scan uses `--all --full-history --diff-merges=separate`, covering available refs and merge-parent patches. Locally, first fetch the relevant branches and tags; the runner records the refs it actually has and refuses shallow repositories. It also rejects Git replacement refs and grafts, which could otherwise hide original historical content, and disables replacement-object behavior in subprocesses. It does not fetch, rewrite history, rotate credentials, or change repository files.

The second scan copies only Git-tracked working-tree files into an isolated temporary directory. It includes modified tracked contents and staged new files, records tracked deletions, and avoids following symlinks or pulling ignored local credentials into a public CI job. It rejects unsupported symlinks (including ancestor directories), submodules, unresolved index entries, and LFS pointers rather than silently declaring their payloads scanned. It checks the tracked snapshot, HEAD, refs, and reachable-commit digest again before completing.

On the supported Linux runner, the repository root is opened one directory component at a time from `/`, with `O_DIRECTORY` and `O_NOFOLLOW`. Tracked paths and the suppression-file precheck use directory descriptors held open for the operation. The runner checks each opened leaf with `FileHandle.stat()` and reads through that same file handle. A pathname replaced by a symlink before opening is rejected; replacement after opening cannot redirect that descriptor to external content. Git listing, history-bundle creation, and live provenance checks use the same open repository root through the parent process's procfs descriptor path, which remains usable by child processes without inheriting the descriptor.

The history scanner receives a separate private bare mirror restored from a Git bundle containing all available refs and explicit `HEAD`. The runner uses an empty Git template and verifies the mirror's HEAD, ref digest, and reachable-commit digest against the anchored source before scanning. This preserves detached HEAD and non-HEAD branch history while preventing Gitleaks from reopening an ignored or replaced `.gitleaksignore` in the working tree. Both the history mirror and tracked-file snapshot are removed after the run.

This anchoring does not freeze files against in-place writes or replace the requirement for a stable checkout. The before/after snapshot and Git provenance checks remain required. Regression tests exercise leaf, ancestor, and repository-root replacement, symlinked root paths, suppression-file races, actual child Git listing, descriptor closure on success and rejection, and independent history preservation.

New untracked files are outside this scope until added to Git. A local dirty-tree result is not evidence for a clean published commit; preserve its reviewed diff or rerun after committing. The runner does not inspect provider-managed Worker secrets, private runtime files, credentials in other repositories, unavailable/deleted remote refs, reflogs, or unreachable Git objects. Git history scanning operates on text patches, so historical binary/LFS/submodule payloads are not comprehensive content coverage.

The pinned built-in Gitleaks rules and their false-positive filters apply. The runner supplies an explicit default-rules configuration, no baseline, no repository rule overrides, and disables inline allow comments. A nonempty repository `.gitleaksignore` fails for review because this Gitleaks release also auto-loads that file from its target directory. There is no blanket ignore added to obtain a passing result. Recursive decoding is limited to five levels and archive traversal to three levels; no maximum-file-size exclusion is configured. Those limits and binary-format support mean detection is not exhaustive.

## Private findings and public CI

The workflow uploads **only `summary.json`**, containing coverage, counts, and status. Detailed locations are saved under `.codex-tmp/secret-scan/private/` for private investigation, excluded from the upload. These metadata files retain only rule ID, file, line range, and commit; the runner discards secret values, matched text, descriptions, messages, author details, and links. Do not publish the private directory, raw scanner output, screenshots of matches, or candidate values in issues or pull requests.

If CI reports findings, rerun the exact recorded revision in an authorized private workspace to inspect metadata and the source securely. Establish whether each finding is a real credential, a revoked historical credential, or a synthetic/non-secret match. Record dispositions privately. Rotate/revoke a real exposed credential through its owner before considering history cleanup; deleting the current line does not remove its historical exposure. Do not test credentials against live services without authorization. Any narrow false-positive exception needs an explicit reviewed rationale; this runner currently fails rather than adding exceptions automatically.

The weekly job becomes an ongoing default-branch control after the workflow is merged. A branch-only successful run is evidence for that run, not proof of an established scheduled control. A zero-finding result means the recorded rules found no matches within the recorded scope; it is not a penetration test, a guarantee that no secrets exist, or acceptance of a security assessment.

## Upstream references

- [Gitleaks v8.30.1 release](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1)
- [Published release checksums](https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_checksums.txt)
- [Pinned Gitleaks usage, scan modes, redaction, and configuration documentation](https://github.com/gitleaks/gitleaks/blob/v8.30.1/README.md)
- [Pinned command implementation, exit handling, and ignore-file loading](https://github.com/gitleaks/gitleaks/blob/v8.30.1/cmd/root.go)
- [GitHub checkout history coverage](https://github.com/actions/checkout#fetch-all-history-for-all-tags-and-branches)
- [Node.js filesystem flags and FileHandle API](https://nodejs.org/docs/latest-v22.x/api/fs.html)
- [Linux open descriptors and O_NOFOLLOW semantics](https://man7.org/linux/man-pages/man2/open.2.html)
- [Linux procfs file-descriptor paths](https://man7.org/linux/man-pages/man5/proc_pid_fd.5.html)
