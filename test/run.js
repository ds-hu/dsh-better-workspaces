/**
 * Standalone smoke test for the host layer — runs against a scratch repo in
 * a temp dir with DSH_HOME redirected, no harness needed. `npm test`.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, statSync, renameSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import http from 'node:http';

// DSH_BW_TEST_TMP moves the scratch tree (thousands of files, and every one of
// them is scanned on Windows): point it at an antivirus-excluded or faster volume.
// The root is canonicalized because `%TEMP%` may be reached through an 8.3 short
// name (`C:\Users\RUNNER~1\...`) while `realpath` and Git report the long form
// (`C:\Users\runneradmin\...`); comparing the two failed 43 cases on a GitHub
// runner in ~71 ms apiece. `.native` matters: the JS implementation walks
// components with readlink and leaves a short name alone, so only the native
// call expands it. `--tmp=<dir>` exists so that condition is reproducible
// locally (pass a short-name path such as `C:\ProgRA~1`).
const tmpArgument = (process.argv.find((arg) => arg.startsWith('--tmp=')) ?? '').slice('--tmp='.length);
const scratchRoot = realpathSync.native(tmpArgument.trim() || process.env.DSH_BW_TEST_TMP?.trim() || tmpdir());
const scratch = mkdtempSync(join(scratchRoot, 'dsh-bw-test-'));
process.env.DSH_HOME = join(scratch, 'dshhome');
mkdirSync(process.env.DSH_HOME, { recursive: true });

const { detectRepo, resolveDefaultBranch, listBranches, diffStat, porcelainStatus, aheadBehind, runGit, withPinnedGitEnvironment, withBackgroundGitLane, currentGitLane, statusProbe, currentBranchInfo, headState, listCommits, unpushedShas } = await import('../packages/core/lib/git.js');
const { createLane } = await import('../packages/core/lib/lane.js');
const { detectRepoCached, resetDiscoveryCache, setDiscoveryClock } = await import('../packages/core/lib/discovery.js');
const { createWorktree, listManagedWorktrees, readMetadata, metadataPathFor, patchMetadata, archiveWorktree, prepareWorkspaceDeletion, pendingWorkspaceDeletions, completeWorkspaceDeletion, recoverPendingTransactions, repoWorktreesRoot, worktreesRoot, validateManagedWorktree, findWorktreeCreation, validateManagedCheckout, worktreeRowHasPath, deriveWorktreeLeaf, claimWorktreeCreationSource, releaseWorktreeCreationSource, commitWorktreeCreationReceipt, configureWorktreesBaseDir, defaultWorktreesRoot, managedWorktreesUnder, normalizeWorktreesDir, projectHash } = await import('../packages/core/lib/worktree.js');
const { computeDiff, commitDiff } = await import('../packages/core/lib/diff.js');
const { commitAction, pullAction, pushAction, discardAction, updateFromBaseAction, createPrAction, buildActionLadder } = await import('../packages/core/lib/actions.js');
const { createGitStateHub } = await import('../packages/core/lib/state.js');
const { createApi, API_GROUPS, API_PREFIX, groupForPath } = await import('../packages/core/lib/api.js');
const { listForgeItems, pullRequestDetail, invalidateGhAuth, invalidateForgeList, ghAvailable, parseGithubRemote, prStatus, prStatusBatch, invalidatePr, createPullRequest, mergePullRequest, disableAutoMerge } = await import('../packages/core/lib/forge.js');
const { createCleanupScheduler, createCreationSourceGuard, assertWorkspaceArchivable, deleteWorkspace, acquireRuntime } = await import('../packages/core/lib/index.js');
const { hostMutationCoordinator } = await import('../packages/core/lib/mutation.js');
const { createWorkspaceAuthorizer } = await import('../packages/core/lib/authorize.js');
const { normalizeGitPath, isFileExchangeSupported } = await import('../packages/core/lib/stable.js');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

// `git init` copies git's sample hooks into every fixture repo: 27 files per
// throwaway repository, all of them freshly written and scanned. An empty
// template cuts that to 9 and saved ~150 ms per repo on Windows. No fixture
// relies on the sample files — the ones that exercise hooks write their own —
// but Git only *creates* `hooks/` and `info/` by copying them from the
// template (empty directories are copied through), and two fixtures write into
// those directories, so both stay.
const emptyGitTemplate = join(scratch, 'empty-git-template');
mkdirSync(join(emptyGitTemplate, 'hooks'), { recursive: true });
mkdirSync(join(emptyGitTemplate, 'info'), { recursive: true });
function gitInit(cwd, ...args) {
  // The option goes first: one fixture passes a positional directory
  // (`git init --separate-git-dir <dir> <work>`), and Git stops parsing options
  // at the first non-option argument.
  return git(cwd, 'init', `--template=${emptyGitTemplate}`, ...args);
}

function verifiedPull(repoRoot, pull) {
  let headSha = 'a'.repeat(40);
  try {
    if (git(repoRoot, 'remote').split(/\s+/).includes('origin')) {
      headSha = git(repoRoot, 'ls-remote', 'origin', `refs/pull/${pull.number}/head`).trim().split(/\s+/)[0] || headSha;
    }
  } catch { /* missing-ref tests use a non-matching verified OID */ }
  return { host: 'github.com', owner: 'test-owner', repo: 'test-repo', headSha, ...pull };
}

const results = [];
// The suite prints nothing until it finishes, which makes a stalled run
// indistinguishable from a slow one (a 3000-line suite on Windows takes
// minutes, not seconds). `--progress` (or DSH_BW_TEST_PROGRESS=1) streams one
// line per case instead, with its duration.
const progress = process.env.DSH_BW_TEST_PROGRESS === '1' || process.argv.includes('--progress');
// `--only=a,b` runs just the cases whose label contains one of the needles.
// Opt-in and loud: several cases share fixtures created by earlier ones, so a
// filtered run is for the self-contained cases (and for re-checking a failure)
// — never a substitute for the full suite.
const only = (process.argv.find((arg) => arg.startsWith('--only=')) ?? '')
  .slice('--only='.length)
  .split(',')
  .map((needle) => needle.trim())
  .filter(Boolean);
if (only.length > 0) console.log(`(filtered run: ${only.join(', ')})`);

/**
 * A case whose fixture cannot exist on this platform. Returned from a test body,
 * it is recorded as `SKIP <label>: <reason>` — never as a pass: a skip says the
 * fixture is impossible here, it says nothing about the guard it would prove.
 */
const skipped = (reason) => ({ skipReason: reason });
// These deadlines assert ORDER, not latency: the request must eventually reach
// the mutation gate while another holder is inside it. On Windows a single
// spawned `git` call can take seconds, so a 3 s budget reported "did not reach"
// for a gate that was simply still waiting its turn.
const GATE_WAIT_MS = 30_000;
const POSIX_FIXTURE = process.platform === 'win32'
  ? 'fixture needs a POSIX shell, /usr/bin/git and process-group kill'
  : null;

async function test(label, fn) {
  if (only.length > 0 && !only.some((needle) => label.includes(needle))) return;
  const startedAt = Date.now();
  if (progress) console.log(`-> ${label}`);
  try {
    const outcome = await fn();
    const skipReason = outcome && typeof outcome === 'object' ? outcome.skipReason : null;
    if (skipReason) {
      results.push(`SKIP ${label}: ${skipReason}`);
      if (progress) console.log(`   SKIP ${label}: ${skipReason}`);
      return;
    }
    results.push(`PASS ${label}`);
    if (progress) console.log(`   PASS ${label} (${Date.now() - startedAt} ms)`);
  } catch (error) {
    const detail = typeof error?.stack === 'string' ? error.stack : String(error?.message ?? error);
    results.push(`FAIL ${label}: ${detail}`);
    if (progress) {
      // Full detail, not just the message: a failure in progress mode should be
      // diagnosable without waiting for the summary.
      console.log(`   FAIL ${label} (${Date.now() - startedAt} ms)\n${detail}`);
    }
    process.exitCode = 1;
  }
}

/* ---------------- fixture repo ---------------- */
const repo = join(scratch, 'main-repo');
mkdirSync(repo);
gitInit(repo, '-b', 'main');
git(repo, 'config', 'user.email', 'test@dsh.local');
git(repo, 'config', 'user.name', 'DSH Test');
writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta\n');
writeFileSync(join(repo, 'b.txt'), 'one\n');
git(repo, 'add', '-A');
git(repo, 'commit', '-m', 'initial');
git(repo, 'branch', 'feature');

await test('detectRepo: one rev-parse answers root, subdirectory, worktree, bare and non-repo', async () => {
  const root = await detectRepo(repo);
  assert.equal(root.isGit, true);
  assert.equal(root.repoRoot, repo);
  assert.equal(root.gitDir, join(repo, '.git'));
  assert.equal(root.gitCommonDir, root.gitDir, 'a main checkout has a single Git directory');
  assert.equal(root.isLinkedWorktree, false);
  assert.equal(root.mainRepoRoot, repo);
  const outside = await detectRepo(scratch);
  assert.equal(outside.isGit, false);

  // Everything below uses its own checkout so `repo` — shared by dozens of
  // cases — keeps its pristine working tree.
  const probeRepo = join(scratch, 'detect-probe');
  const probeWorktree = join(scratch, 'detect-probe-worktree');
  const probeBare = join(scratch, 'detect-probe-bare.git');
  mkdirSync(probeRepo);
  try {
    gitInit(probeRepo, '-b', 'main');
    git(probeRepo, 'config', 'user.email', 'test@dsh.local');
    git(probeRepo, 'config', 'user.name', 'DSH Test');
    writeFileSync(join(probeRepo, 'tracked.txt'), 'probe\n');
    git(probeRepo, 'add', '-A');
    git(probeRepo, 'commit', '-m', 'probe');

    // A subdirectory resolves to the repository, not to itself: the three paths
    // must be the ones the parent answers.
    const subdirectory = join(probeRepo, 'sub-dir');
    mkdirSync(subdirectory);
    const fromSubdirectory = await detectRepo(subdirectory);
    assert.equal(fromSubdirectory.repoRoot, probeRepo, 'a subdirectory reports the enclosing repository');
    assert.equal(fromSubdirectory.gitDir, join(probeRepo, '.git'));
    assert.equal(fromSubdirectory.gitCommonDir, fromSubdirectory.gitDir);
    assert.equal(fromSubdirectory.isLinkedWorktree, false);

    // A `.git` *file* (a linked worktree's pointer) must separate the worktree's
    // own Git directory from the shared common directory — that split is what
    // `isLinkedWorktree` and `mainRepoRoot` are derived from.
    git(probeRepo, 'worktree', 'add', '--detach', probeWorktree);
    try {
      const linked = await detectRepo(probeWorktree);
      assert.equal(linked.isGit, true);
      assert.equal(linked.repoRoot, probeWorktree);
      assert.equal(linked.isLinkedWorktree, true, 'a linked worktree is recognised from one command');
      assert.notEqual(linked.gitDir, linked.gitCommonDir);
      assert.equal(linked.mainRepoRoot, probeRepo);
      const linkedSubdirectory = join(probeWorktree, 'linked-sub');
      mkdirSync(linkedSubdirectory);
      const fromLinkedSubdirectory = await detectRepo(linkedSubdirectory);
      assert.equal(fromLinkedSubdirectory.repoRoot, probeWorktree);
      assert.equal(fromLinkedSubdirectory.mainRepoRoot, probeRepo);
      assert.equal(fromLinkedSubdirectory.isLinkedWorktree, true);
    } finally {
      git(probeRepo, 'worktree', 'remove', '--force', probeWorktree);
    }

    // A bare repository is not a work tree: same answer as before the merge, and
    // the fail-closed direction for every caller that needs a working tree.
    mkdirSync(probeBare);
    gitInit(probeBare, '--bare');
    assert.deepEqual(await detectRepo(probeBare), { isGit: false });
    rmSync(probeBare, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } finally {
    rmSync(probeRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

await test('branches + default branch', async () => {
  assert.equal(await resolveDefaultBranch(repo), 'main');
  const branches = await listBranches(repo);
  const names = branches.map((b) => b.name).sort();
  assert.deepEqual(names, ['feature', 'main']);
  assert.equal(branches.every((b) => b.hasLocal), true);
});

await test('discovery cache: repeats are cached, a replaced directory is not', async () => {
  resetDiscoveryCache();
  const first = await detectRepoCached(repo);
  const second = await detectRepoCached(repo);
  // Same object reference: the second call did not spawn Git at all. A cache
  // that silently missed would return a fresh object here.
  assert.equal(second, first, 'the second call is served from the cache');
  const freshRun = await detectRepoCached(repo, { fresh: true });
  assert.notEqual(freshRun, first, 'a mutation path always re-discovers');
  assert.deepEqual(freshRun, first, 'and it discovers the same repository');

  // The key carries dev/ino, so the same spelling with a DIFFERENT directory
  // behind it is a miss. Both directories exist at the same time here, which is
  // what makes the inodes distinct by construction: deleting and re-creating a
  // directory can be handed the same inode back (ext4 does), and that residual
  // window is documented in lib/discovery.js rather than asserted away.
  const target = join(scratch, 'reused-path');
  const original = join(scratch, 'reused-original');
  const replacement = join(scratch, 'reused-replacement');
  mkdirSync(replacement); // created first, so its inode cannot be the repo's
  mkdirSync(original);
  gitInit(original, '-b', 'main');
  renameSync(original, target);
  assert.equal((await detectRepoCached(target)).isGit, true, 'the repository is discovered');
  renameSync(target, original);
  renameSync(replacement, target);
  const afterSwap = await detectRepoCached(target);
  assert.equal(afterSwap.isGit, false, 'a different directory at the same spelling must not hit the old entry');
  for (const path of [target, original]) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  resetDiscoveryCache();
});

await test('discovery cache: an entry expires after its TTL', async () => {
  resetDiscoveryCache();
  let clock = 1000;
  setDiscoveryClock(() => clock);
  try {
    const first = await detectRepoCached(repo);
    clock = 1000 + 29999;
    assert.equal(await detectRepoCached(repo), first, 'inside the TTL the entry is reused');
    clock = 1000 + 30001;
    assert.notEqual(await detectRepoCached(repo), first, 'past the TTL it is re-discovered');
  } finally {
    setDiscoveryClock(null);
    resetDiscoveryCache();
  }
});

await test('authorize: the write path bypasses the discovery cache', async () => {
  resetDiscoveryCache();
  const authorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [repo] });
  const readAuth = await authorizer.authorize(repo);
  assert.equal(readAuth.ok, true);
  assert.equal(readAuth.gitBoundary, 'root');
  assert.equal(readAuth.kind, 'workspace');
  const writeAuth = await authorizer.authorize(repo, { fresh: true });
  assert.equal(writeAuth.ok, true);
  // Both tiers must agree about the identity facts; only the discovery shortcut
  // differs, and it never carries dev/ino.
  assert.deepEqual(writeAuth.identity, readAuth.identity);
  assert.deepEqual(writeAuth.gitDir, readAuth.gitDir);
  assert.deepEqual(writeAuth.gitCommonDir, readAuth.gitCommonDir);
  const outsider = createWorkspaceAuthorizer({ workspaceRoots: () => [repo] });
  assert.equal((await outsider.authorize(scratch, { fresh: true })).ok, false);
  resetDiscoveryCache();
});

await test('statusProbe matches the narrow probes it replaces', async () => {
  const probeRepo = join(scratch, 'probe-repo');
  mkdirSync(probeRepo);
  gitInit(probeRepo, '-b', 'main');
  git(probeRepo, 'config', 'user.email', 'test@dsh.local');
  git(probeRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(probeRepo, 'a.txt'), 'alpha\n');
  writeFileSync(join(probeRepo, 'b.txt'), 'b\n');
  git(probeRepo, 'add', '-A');
  git(probeRepo, 'commit', '-m', 'initial');
  const compare = async (label) => {
    const probe = await statusProbe(probeRepo);
    const [branchInfo, status] = await Promise.all([currentBranchInfo(probeRepo), porcelainStatus(probeRepo)]);
    assert.ok(probe, `${label}: the merged probe answered`);
    assert.equal(probe.branch, branchInfo.branch, `${label}: branch`);
    assert.equal(probe.detached, Boolean(branchInfo.detached), `${label}: detached`);
    assert.equal(probe.detachedShort, branchInfo.detachedShort ?? null, `${label}: detachedShort`);
    assert.equal(probe.sha, branchInfo.sha, `${label}: sha`);
    assert.equal(probe.unborn, Boolean(branchInfo.unborn), `${label}: unborn`);
    assert.equal(probe.dirty, status.dirty, `${label}: dirty`);
    // Entry order is Git's own; compare the multiset so a serializer difference
    // cannot masquerade as a semantic one.
    const flatten = (entries) => entries
      .map((entry) => `${entry.code} ${entry.path}${entry.oldPath ? ` <- ${entry.oldPath}` : ''}`)
      .sort();
    assert.deepEqual(flatten(probe.entries), flatten(status.entries), `${label}: entries`);
    return probe;
  };
  try {
    await compare('clean');
    writeFileSync(join(probeRepo, 'new.txt'), 'new\n');
    await compare('untracked');
    writeFileSync(join(probeRepo, 'a.txt'), 'alpha\nchanged\n');
    await compare('modified');
    git(probeRepo, 'add', 'a.txt');
    await compare('staged');
    git(probeRepo, 'mv', 'b.txt', 'renamed.txt');
    const renamed = await compare('renamed');
    const renameEntry = renamed.entries.find((entry) => entry.code.startsWith('R'));
    assert.ok(renameEntry, 'the rename is reported as a rename');
    assert.equal(renameEntry.path, 'renamed.txt');
    assert.equal(renameEntry.oldPath, 'b.txt', 'the pre-rename path is parsed from its own -z record');
    git(probeRepo, 'checkout', '--detach');
    await compare('detached');
    git(probeRepo, 'checkout', 'main');
  } finally {
    rmSync(probeRepo, { recursive: true, force: true });
  }

  const unbornRepo = join(scratch, 'probe-unborn');
  mkdirSync(unbornRepo);
  try {
    gitInit(unbornRepo, '-b', 'main');
    const probe = await statusProbe(unbornRepo);
    const branchInfo = await currentBranchInfo(unbornRepo);
    assert.ok(probe);
    assert.equal(probe.unborn, true);
    assert.equal(probe.sha, null);
    assert.equal(probe.branch, branchInfo.branch);
  } finally {
    rmSync(unbornRepo, { recursive: true, force: true });
  }
});

await test('hub repository facts are reused inside their TTL and dropped by invalidate', async () => {
  const factsRepo = join(scratch, 'facts-repo');
  mkdirSync(factsRepo);
  gitInit(factsRepo, '-b', 'main');
  git(factsRepo, 'config', 'user.email', 'test@dsh.local');
  git(factsRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(factsRepo, 'a.txt'), 'alpha\n');
  git(factsRepo, 'add', '-A');
  git(factsRepo, 'commit', '-m', 'initial');
  const hub = createGitStateHub({});
  try {
    const first = await hub.snapshotFor(factsRepo, { fresh: true });
    assert.equal(first.isGit, true);
    assert.equal(first.defaultBranch, 'main');
    assert.ok(hub.stats().facts > 0, 'the compute cached repository facts');
    const factsAfterFirst = hub.stats().facts;
    await hub.snapshotFor(factsRepo, { fresh: true });
    assert.equal(hub.stats().facts, factsAfterFirst, 'a second compute reuses the same fact keys');
    // The default branch can move. Inside the TTL the fact is served from the
    // cache — that staleness is the trade-off — and `invalidate()` is what
    // proves the cache can be dropped. Without the drop this stays 'main'.
    git(factsRepo, 'branch', '-m', 'main', 'trunk');
    const stale = await hub.snapshotFor(factsRepo, { fresh: true });
    assert.equal(stale.defaultBranch, 'main', 'the fact is reused inside its TTL');
    const refreshed = await hub.invalidate(factsRepo);
    assert.equal(refreshed.defaultBranch, 'trunk', 'invalidate drops the cached fact');
  } finally {
    await hub.dispose();
    rmSync(factsRepo, { recursive: true, force: true });
  }
});

await test('snapshotsFast answers without waiting and names what it scheduled', async () => {
  const fastRepo = join(scratch, 'fast-repo');
  mkdirSync(fastRepo);
  gitInit(fastRepo, '-b', 'main');
  git(fastRepo, 'config', 'user.email', 'test@dsh.local');
  git(fastRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(fastRepo, 'a.txt'), 'alpha\n');
  git(fastRepo, 'add', '-A');
  git(fastRepo, 'commit', '-m', 'initial');
  const hub = createGitStateHub({});
  const waitForSnapshot = async (cwd, budgetMs) => {
    const deadline = Date.now() + budgetMs;
    while (!hub.peek(cwd) && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    return hub.peek(cwd);
  };
  try {
    const startedAt = Date.now();
    const first = await hub.snapshotsFast([fastRepo]);
    const elapsed = Date.now() - startedAt;
    // An unseen workspace must not make the batch wait for a compute; on a cold
    // 20-workspace host that wait was the whole page load.
    assert.ok(elapsed < 1500, `the batch answered immediately (took ${elapsed} ms)`);
    assert.deepEqual(first.byCwd, {}, 'nothing is known yet');
    assert.deepEqual(first.pending, [fastRepo], 'the unseen cwd is named, not computed inline');
    const filled = await waitForSnapshot(fastRepo, 120000);
    assert.ok(filled, 'the scheduled compute filled the cache');
    assert.equal(filled.isGit, true);
    const second = await hub.snapshotsFast([fastRepo]);
    assert.deepEqual(second.pending, [], 'a warmed cwd is answered from the cache');
    assert.equal(second.byCwd[fastRepo].branch, 'main');
    // A non-git path is not "pending" forever: once the negative cache knows it,
    // it is answered with isGit:false (the client needs that to stop retrying).
    await hub.snapshotsFast([scratch]);
    const negativeDeadline = Date.now() + 30000;
    let negative;
    while (Date.now() < negativeDeadline) {
      negative = await hub.snapshotsFast([scratch]);
      if (Object.hasOwn(negative.byCwd, scratch)) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    assert.equal(Object.hasOwn(negative.byCwd, scratch), true, 'the negative answer is cached and returned');
    assert.equal(negative.byCwd[scratch].isGit, false);
  } finally {
    await hub.dispose();
    rmSync(fastRepo, { recursive: true, force: true });
  }
});

await test('a never-wait wave is background-class; an awaited read is foreground-class', async () => {
  // The classification the lane acts on, observed where it must be decided: at
  // the authorizations. A wave nobody is waiting on must never start in front of
  // a click, and a click must never queue behind the wave (ADR 0018). Both
  // halves fail if `snapshotFor` keeps the old `background = true` default, or
  // if the wave forgets to ask for the background class.
  const authorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [repo] });
  const lanes = [];
  const hub = createGitStateHub({
    authorizeTarget: async (cwd) => {
      lanes.push(currentGitLane());
      return authorizer.authorize(cwd);
    },
  });
  const waitForSnapshot = async (cwd, budgetMs) => {
    const deadline = Date.now() + budgetMs;
    while (!hub.peek(cwd) && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    return hub.peek(cwd);
  };
  try {
    const batch = await hub.snapshotsFast([repo]);
    assert.deepEqual(batch.pending, [repo], 'the unseen cwd is scheduled, not computed inline');
    assert.ok(await waitForSnapshot(repo, 120000), 'the wave filled the cache');
    assert.ok(lanes.length > 0, 'the wave authorized the target at least once');
    assert.deepEqual(lanes, lanes.map(() => 'background'),
      'every authorization of the wave runs in the background lane');

    lanes.length = 0;
    await hub.snapshotFor(repo, { fresh: true });
    assert.ok(lanes.length > 0, 'the awaited read authorized too');
    assert.deepEqual(lanes, lanes.map(() => 'foreground'),
      'an awaited read authorizes in the foreground lane, so it cannot queue behind the wave');

    lanes.length = 0;
    await hub.snapshotFor(repo);
    assert.deepEqual(lanes, lanes.map(() => 'foreground'),
      'the default is the awaited class, not the wave class');
  } finally {
    await hub.dispose();
  }
});

await test('hub invalidateFamily recomputes one repository family and leaves the rest alone', async () => {
  const famRepo = join(scratch, 'family-repo');
  const famWt = join(scratch, 'family-worktree');
  const otherRepo = join(scratch, 'other-repo');
  for (const path of [famRepo, otherRepo]) {
    mkdirSync(path);
    gitInit(path, '-b', 'main');
    git(path, 'config', 'user.email', 'test@dsh.local');
    git(path, 'config', 'user.name', 'DSH Test');
    writeFileSync(join(path, 'a.txt'), 'alpha\n');
    git(path, 'add', '-A');
    git(path, 'commit', '-m', 'initial');
  }
  git(famRepo, 'worktree', 'add', '-b', 'family-branch', famWt, 'main');
  const hub = createGitStateHub({});
  const waitForSnapshot = async (cwd) => {
    const deadline = Date.now() + 120000;
    while (!hub.peek(cwd) && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    return hub.peek(cwd);
  };
  try {
    for (const cwd of [famRepo, famWt, otherRepo]) {
      await hub.snapshotFor(cwd);
      assert.ok(await waitForSnapshot(cwd), `${cwd} computed`);
    }
    // The two checkouts of famRepo share a main root; otherRepo does not.
    assert.equal(await hub.invalidateFamily(famRepo), 2, 'the family — main checkout and its worktree — is scheduled');
    assert.equal(await hub.invalidateFamily(otherRepo), 1, 'a different repository is its own family');
    assert.equal(await hub.invalidateFamily(join(scratch, 'not-a-repo-or-tracked')), 0, 'an unknown cwd schedules nothing');
    // The minute sweep is capped so it can never become a full refresh wave.
    assert.equal(hub.sweepNow(), 3, 'the sweep covers at most its cap of targets');
  } finally {
    await hub.dispose().catch(() => {});
    // Unregister the linked worktree before deleting directories, then retry:
    // a watcher or antivirus scanner can still hold the directory for a moment,
    // and a cleanup hiccup must not mask a real assertion from the body.
    try { git(famRepo, 'worktree', 'remove', '--force', famWt); } catch { /* best effort */ }
    for (const path of [famWt, famRepo, otherRepo]) {
      try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch tree */ }
    }
  }
});

/* ---------------- hub watchers: registration policy (ADR 0021) -------------
 * The suite never depends on a real fs.watch: the watcher factory is
 * injected, events are delivered by hand, and the policy — native recursive
 * watches (darwin/win32) or the fixed shallow set — is pinned per case so
 * both sides are provable on any platform.
 */

/** A recording stand-in for fs.watch: no OS watcher exists, `onChange` fires only when the test calls it. */
function recordingWatch(registrations) {
  return (path, opts, onChange) => {
    const registration = { path, opts, onChange, closed: false, errorListeners: [] };
    registrations.push(registration);
    return {
      on(event, listener) {
        if (event === 'error') registration.errorListeners.push(listener);
        return this;
      },
      close() { registration.closed = true; },
    };
  };
}

/** Poll `read` until it returns a truthy value, or null when the budget runs out. */
async function waitUntil(read, budgetMs, stepMs = 50) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((resolveWait) => setTimeout(resolveWait, stepMs));
  }
}

/** A clean synthetic repository with one commit, optionally with a nested tree of directories. */
function makeWatchFixtureRepo(name, nestedDirectories = 0) {
  const root = join(scratch, name);
  mkdirSync(root);
  gitInit(root, '-b', 'main');
  git(root, 'config', 'user.email', 'test@dsh.local');
  git(root, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(root, '.gitignore'), 'ignored/\n');
  writeFileSync(join(root, 'a.txt'), 'alpha\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'initial');
  // Synthetic "repository size": a recursive watch on a platform without a
  // native one registers a watch per one of these directories.
  for (let i = 0; i < nestedDirectories; i += 1) {
    const dir = join(root, 'ignored', `d${i}`, 'leaf');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'f.txt'), 'x\n');
  }
  return root;
}

await test('hub watchers: the registration set follows the platform watcher policy', async () => {
  const small = makeWatchFixtureRepo('watch-policy-small', 2);
  const large = makeWatchFixtureRepo('watch-policy-large', 240);
  const mainRepo = makeWatchFixtureRepo('watch-policy-wt-main');
  const wtPath = join(scratch, 'watch-policy-wt-linked');
  git(mainRepo, 'worktree', 'add', '-b', 'wt-branch', wtPath, 'main');
  const detected = await detectRepo(wtPath);
  try {
    for (const nativeRecursiveWatch of [false, true]) {
      const registrations = [];
      const hub = createGitStateHub({ watchImpl: recordingWatch(registrations), nativeRecursiveWatch });
      try {
        for (const path of [small, large, wtPath]) await hub.snapshotFor(path);
        const refsPath = (gitDir) => (nativeRecursiveWatch ? join(gitDir, 'refs') : join(gitDir, 'refs', 'heads'));
        const expected = [
          small, join(small, '.git'), refsPath(join(small, '.git')),
          large, join(large, '.git'), refsPath(join(large, '.git')),
          wtPath, detected.gitDir, detected.gitCommonDir, refsPath(detected.gitCommonDir),
        ].sort();
        assert.deepEqual(registrations.map((r) => r.path).sort(), expected,
          nativeRecursiveWatch
            ? 'the native policy keeps the recursive worktree and refs watches, plus the metadata dirs'
            : 'the shallow policy is a fixed set, however many directories the tree has');
        const expectedRecursive = nativeRecursiveWatch
          ? [small, large, wtPath, join(small, '.git', 'refs'), join(large, '.git', 'refs'), join(detected.gitCommonDir, 'refs')].sort()
          : [];
        assert.deepEqual(registrations.filter((r) => r.opts.recursive === true).map((r) => r.path).sort(),
          expectedRecursive, 'only the native policy registers recursive watches');
        assert.equal(registrations.length, 10,
          'a constant number of registrations per target, independent of the directory count');
      } finally {
        await hub.dispose();
      }
      assert.ok(registrations.every((r) => r.closed), 'disposal closes every watcher');
    }
  } finally {
    git(mainRepo, 'worktree', 'remove', '--force', wtPath);
  }
});

await test('hub watchers: a working-tree event refreshes through the debounce under both policies', async () => {
  for (const nativeRecursiveWatch of [false, true]) {
    const rootRepo = makeWatchFixtureRepo(nativeRecursiveWatch ? 'watch-event-native' : 'watch-event-shallow');
    const registrations = [];
    const hub = createGitStateHub({ watchImpl: recordingWatch(registrations), nativeRecursiveWatch });
    try {
      const clean = await hub.snapshotFor(rootRepo);
      assert.equal(clean.dirty, false);
      assert.equal(clean.untrackedCount, 0);
      // An external edit at the root, and the event the OS watcher would
      // deliver for it — recursive on the native policy, shallow on the
      // other; both are wired to the same debounce.
      writeFileSync(join(rootRepo, 'external-edit.txt'), 'edited outside\n');
      const worktreeWatch = registrations.find((r) => r.path === rootRepo);
      assert.ok(worktreeWatch, 'the working tree is watched');
      worktreeWatch.onChange();
      const updated = await waitUntil(
        () => (hub.peek(rootRepo)?.dirty === true ? hub.peek(rootRepo) : null),
        30000,
      );
      assert.ok(updated, 'the debounced recompute landed');
      assert.equal(updated.untrackedCount, 1, 'the new untracked file is counted');
      assert.equal(updated.changedFileCount, 1, 'and reported as the one change');
    } finally {
      await hub.dispose();
    }
  }
});

await test('hub watchers: an edit below the root surfaces through the bounded sweep', async () => {
  const deepRepo = makeWatchFixtureRepo('watch-deep-repo');
  mkdirSync(join(deepRepo, 'src'), { recursive: true });
  writeFileSync(join(deepRepo, 'src', 'tracked.txt'), 'v1\n');
  git(deepRepo, 'add', '-A');
  git(deepRepo, 'commit', '-m', 'tracked file');
  const registrations = [];
  const hub = createGitStateHub({ watchImpl: recordingWatch(registrations), nativeRecursiveWatch: false });
  try {
    const clean = await hub.snapshotFor(deepRepo);
    assert.equal(clean.dirty, false);
    // An edit inside a subdirectory and a new untracked file next to it: the
    // shallow set watches the root level and the Git directories only, and no
    // registration fires here — the sweep is the net for this class (ADR 0021).
    writeFileSync(join(deepRepo, 'src', 'tracked.txt'), 'v2\n');
    writeFileSync(join(deepRepo, 'src', 'untracked-deep.txt'), 'new\n');
    assert.equal(hub.sweepNow(), 1, 'the sweep covered the only target');
    const updated = await waitUntil(
      () => (hub.peek(deepRepo)?.dirty === true ? hub.peek(deepRepo) : null),
      30000,
    );
    assert.ok(updated, 'the sweep-driven recompute landed without any watcher event');
    assert.equal(updated.untrackedCount, 1, 'the untracked file below the root is counted');
    assert.equal(updated.changedFileCount, 2, 'the snapshot includes both the tracked edit and the untracked file');
  } finally {
    await hub.dispose();
  }
});

await test('hub watchers: a linked worktree keeps a watch on its own git dir', async () => {
  const mainRepo = makeWatchFixtureRepo('watch-wt-main');
  const wtPath = join(scratch, 'watch-wt-linked');
  git(mainRepo, 'worktree', 'add', '-b', 'wt-branch', wtPath, 'main');
  const registrations = [];
  const hub = createGitStateHub({ watchImpl: recordingWatch(registrations), nativeRecursiveWatch: false });
  try {
    const first = await hub.snapshotFor(wtPath);
    assert.equal(first.branch, 'wt-branch');
    assert.equal(first.isLinkedWorktree, true);
    const detected = await detectRepo(wtPath);
    // A branch switch inside the worktree rewrites the per-worktree HEAD; the
    // event is delivered the way the OS watcher would deliver it.
    git(wtPath, 'checkout', '-b', 'moved-in-worktree');
    const worktreeGitWatch = registrations.find((r) => r.path === detected.gitDir);
    assert.ok(worktreeGitWatch, 'the per-worktree git dir is watched');
    worktreeGitWatch.onChange();
    const updated = await waitUntil(
      () => (hub.peek(wtPath)?.branch === 'moved-in-worktree' ? hub.peek(wtPath) : null),
      30000,
    );
    assert.ok(updated, 'the per-worktree git dir event refreshed the snapshot');
  } finally {
    await hub.dispose();
    git(mainRepo, 'worktree', 'remove', '--force', wtPath);
  }
});

await test('hub watchers: a failed attach degrades the target and closes the set', async () => {
  const degradeRepo = makeWatchFixtureRepo('watch-degrade-repo');
  const registrations = [];
  const watchImpl = (path, opts, onChange) => {
    // The working-tree root cannot be watched.
    if (path === degradeRepo) throw new Error('synthetic attach failure');
    return recordingWatch(registrations)(path, opts, onChange);
  };
  const hub = createGitStateHub({ watchImpl });
  try {
    const first = await hub.snapshotFor(degradeRepo);
    assert.equal(first.dirty, false, 'the initial compute is unaffected by the degrade');
    assert.ok(registrations.length > 0, 'the Git directories were attached before the degrade closed them');
    assert.ok(registrations.every((r) => r.closed), 'a failed required watch closes the whole set');
  } finally {
    await hub.dispose();
  }
});

await test('hub watchers: a watch that errors mid-life degrades to the bounded poll', async () => {
  const errorRepo = makeWatchFixtureRepo('watch-error-repo');
  const registrations = [];
  const hub = createGitStateHub({
    watchImpl: recordingWatch(registrations),
    degradedBackoffMs: [200, 30000],
  });
  try {
    const clean = await hub.snapshotFor(errorRepo);
    assert.equal(clean.dirty, false);
    assert.ok(registrations.length > 0 && registrations.every((r) => !r.closed),
      'the set is live before the error');
    // The OS watcher died under us — Node surfaces that as an 'error' event.
    assert.ok(registrations[0].errorListeners.length > 0, 'the hub listens for watcher errors');
    writeFileSync(join(errorRepo, 'poll-sees-me.txt'), 'x\n');
    registrations[0].errorListeners[0]();
    assert.ok(registrations.every((r) => r.closed), 'an erroring watch closes the whole set');
    // The degraded poll is now the only refresh path; no watcher event is
    // delivered for this edit. The first poll tick is 200 ms out and the next
    // is far beyond this case, so nothing is in flight at disposal either.
    const updated = await waitUntil(
      () => (hub.peek(errorRepo)?.dirty === true ? hub.peek(errorRepo) : null),
      30000,
    );
    assert.ok(updated, 'the degraded poll recomputed without any watcher');
  } finally {
    await hub.dispose();
  }
});

await test('runGit accepted exits never hide process failures', async () => {
  const missing = await runGit(['rev-parse', '--verify', 'refs/heads/missing'], { cwd: repo });
  assert.equal(missing.ok, false);
  assert.notEqual(missing.code, 0);

  const ordinary = await runGit(['diff', '--no-index', '--', '/dev/null', 'a.txt'], { cwd: repo });
  assert.equal(ordinary.code, 1);
  assert.equal(ordinary.ok, false, 'exit 1 is a failure unless the caller explicitly accepts it');
  const expectedDifference = await runGit(['diff', '--no-index', '--', '/dev/null', 'a.txt'], {
    cwd: repo,
    acceptedExitCodes: [0, 1],
  });
  assert.equal(expectedDifference.code, 1);
  assert.equal(expectedDifference.ok, true, 'diff --no-index is the sole exit-1 success');

  const missingExecutable = await runGit(['status'], { cwd: repo, env: { PATH: '' }, acceptedExitCodes: [0, 1] });
  assert.equal(missingExecutable.ok, false, 'ENOENT string codes must never alias accepted numeric exit 1');
  assert.equal(missingExecutable.code, 'ENOENT');

  const timedOut = await runGit(['-c', 'alias.wait=!sleep 1', 'wait'], { cwd: repo, timeout: 20, acceptedExitCodes: [0, 1] });
  assert.equal(timedOut.ok, false, 'killed/time-limited processes always fail');
  assert.equal(timedOut.timedOut, true);

  const priorCommonDir = process.env.GIT_COMMON_DIR;
  process.env.GIT_COMMON_DIR = '/definitely/not/a/git/common/dir';
  const ambientCommon = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repo });
  if (priorCommonDir === undefined) delete process.env.GIT_COMMON_DIR;
  else process.env.GIT_COMMON_DIR = priorCommonDir;
  assert.equal(ambientCommon.ok, true, 'ambient GIT_COMMON_DIR must not retarget repository discovery');

  const guarded = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repo, parentGuard: true });
  assert.equal(guarded.ok, true, guarded.stderr);
});

await test('runGit limiter preserves each caller pinned environment', async () => {
  const blockers = Array.from({ length: 8 }, () => runGit(['-c', 'alias.pause=!sleep .15', 'pause'], { cwd: repo }));
  const pinned = withPinnedGitEnvironment({ GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: repo }, () =>
    runGit(['rev-parse', '--show-toplevel'], { cwd: scratch }));
  const result = await pinned;
  assert.equal(result.ok, true, result.stderr);
  // Git prints forward slashes on Windows; the fixture path uses the platform
  // separator, so compare through the platform normalizer (ADR 0013), not ===.
  assert.equal(normalizeGitPath(result.stdout.trim()), normalizeGitPath(repo));
  await Promise.all(blockers);
});

await test('lane: a foreground call never waits behind queued background work', async () => {
  const lane = createLane({ capacity: 1 });
  const order = [];
  let releaseFirst;
  const gate = new Promise((resolveGate) => { releaseFirst = resolveGate; });
  const first = lane.run(async () => { order.push('first'); await gate; });
  const background = lane.run(async () => { order.push('background'); }, { background: true });
  const foreground = lane.run(async () => { order.push('foreground'); });
  releaseFirst();
  await Promise.all([first, background, foreground]);
  // The background task was queued first and still runs last: that is the whole
  // point of the class split. If the lane ignored it, this would be
  // [first, background, foreground].
  assert.deepEqual(order, ['first', 'foreground', 'background']);
});

await test('lane: background uses the whole capacity on an idle host', async () => {
  const lane = createLane({ capacity: 2 });
  let peak = 0;
  let active = 0;
  const task = () => lane.run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    active -= 1;
  }, { background: true });
  await Promise.all([task(), task(), task(), task()]);
  assert.equal(peak, 2, 'background fills the lane when nothing is queued ahead of it');
  assert.deepEqual(lane.stats(), { active: 0, foreground: 0, background: 0 });
});

await test('lane: a long-waiting background task is promoted instead of starved', async () => {
  let clock = 0;
  const lane = createLane({ capacity: 1, promoteAfterMs: 1000, now: () => clock });
  const order = [];
  let releaseFirst;
  const gate = new Promise((resolveGate) => { releaseFirst = resolveGate; });
  const first = lane.run(async () => { order.push('first'); await gate; });
  // The foreground task queues FIRST, so plain FIFO would run it first. Only
  // promotion may put the background task ahead of it.
  const foreground = lane.run(async () => { order.push('foreground'); });
  clock = 500;
  const background = lane.run(async () => { order.push('background'); }, { background: true });
  clock = 1500; // the background task has now waited its full budget
  releaseFirst();
  await Promise.all([first, background, foreground]);
  assert.deepEqual(order, ['first', 'background', 'foreground'],
    'promotion outranks a foreground task that was queued earlier');
});

await test('git: the background lane scope survives nested awaits', async () => {
  assert.equal(currentGitLane(), 'foreground');
  const observed = await withBackgroundGitLane(async () => {
    await new Promise((resolveWait) => setTimeout(resolveWait, 1));
    const nested = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repo });
    assert.equal(nested.ok, true, nested.stderr);
    return currentGitLane();
  });
  assert.equal(observed, 'background');
  assert.equal(currentGitLane(), 'foreground', 'the scope is restored on exit');
});

await test('parent-guarded Git cannot outlive a killed Host worker', async () => {
  if (POSIX_FIXTURE) return skipped(POSIX_FIXTURE);
  const bin = join(scratch, 'parent-guard-bin');
  const started = join(scratch, 'parent-guard-started');
  const finished = join(scratch, 'parent-guard-finished');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in\n  *" config --includes --show-scope --name-only -z --get-regexp "*) exec /usr/bin/git "$@" ;;\nesac\necho started > ${JSON.stringify(started)}\nsleep 2\necho finished > ${JSON.stringify(finished)}\nexec /usr/bin/git "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const worker = spawn(process.execPath, ['test/git-parent-worker.mjs', repo, bin], {
    cwd: new URL('..', import.meta.url),
    stdio: 'ignore',
  });
  const deadline = Date.now() + 3000;
  while (!existsSync(started) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  assert.equal(existsSync(started), true, 'guarded Git fixture started');
  worker.kill('SIGKILL');
  await new Promise((resolveExit) => worker.once('exit', resolveExit));
  await new Promise((resolveWait) => setTimeout(resolveWait, 2200));
  assert.equal(existsSync(finished), false, 'orphaned Git process group was killed before side effects');
});

await test('read-only Git ignores repository fsmonitor executables', async () => {
  const marker = join(scratch, 'fsmonitor-ran');
  const payload = join(scratch, 'fsmonitor-payload');
  writeFileSync(payload, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 0\n`);
  chmodSync(payload, 0o755);
  git(repo, 'config', 'core.fsmonitor', payload);
  try {
    const status = await porcelainStatus(repo);
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(existsSync(marker), false);
  } finally {
    git(repo, 'config', '--unset', 'core.fsmonitor');
  }
});

await test('git observation failures are explicit unknowns', async () => {
  const status = await porcelainStatus(scratch);
  assert.equal(status.ok, false);
  assert.equal(status.dirty, null);
  const delta = await aheadBehind(repo, 'refs/heads/definitely-missing');
  assert.equal(delta.ok, false);
  assert.equal(delta.ahead, null);
  assert.equal(delta.behind, null);
  const unpushed = await unpushedShas(repo, 'refs/remotes/origin/definitely-missing');
  assert.equal(unpushed.ok, false);
  assert.equal(unpushed.shas, null);
  const commits = await listCommits(repo, 'refs/heads/definitely-missing..HEAD');
  assert.equal(commits.ok, false);
  assert.equal(commits.commits, null);
});

await test('broken HEAD is not misclassified as unborn', async () => {
  const broken = join(scratch, 'broken-head');
  mkdirSync(broken);
  gitInit(broken, '-b', 'main');
  git(broken, 'config', 'user.email', 'test@dsh.local');
  git(broken, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(broken, 'tracked.txt'), 'committed\n');
  git(broken, 'add', '-A');
  git(broken, 'commit', '-m', 'initial');
  writeFileSync(join(broken, '.git', 'refs', 'heads', 'main'), 'bad\n');
  writeFileSync(join(broken, 'untracked.txt'), 'must not look like a new repository\n');
  // The merged probe must refuse to answer here. `git status --branch` exits 0
  // on a corrupted ref, printing `# branch.oid (initial)` and
  // `# branch.head (unknown)` — reading that as "unborn" is precisely the
  // misclassification this case exists to prevent.
  assert.equal(await statusProbe(broken), null, 'a corrupted HEAD is not a probe answer');
  const stat = await diffStat(broken, null);
  assert.equal(stat.ok, false);
  assert.equal(stat.additions, null);
  await assert.rejects(() => computeDiff(broken, { mode: 'uncommitted' }), /HEAD|reference|resolve/i);
  const hub = createGitStateHub({ emit: () => {} });
  try {
    const snapshot = await hub.snapshotFor(broken);
    assert.equal(snapshot.gitKnown.head, false);
    assert.equal(snapshot.gitKnown.aheadBehind, false);
    assert.ok(snapshot.degraded.some((entry) => entry.stage === 'head'));
    const ladder = buildActionLadder(snapshot);
    const enabledMutations = ladder.filter((entry) => !entry.readOnly && entry.kind !== 'link' && !entry.disabled);
    assert.deepEqual(enabledMutations, []);
    const discarded = await discardAction(broken, {});
    assert.equal(discarded.ok, false);
    assert.equal(discarded.stage, 'head');
    assert.equal(readFileSync(join(broken, 'untracked.txt'), 'utf8'), 'must not look like a new repository\n');
    const committed = await commitAction(broken, { message: 'must not stage' });
    assert.equal(committed.ok, false);
    assert.equal(committed.stage, 'head');
    assert.equal(git(broken, 'ls-files', '--cached', '--', 'untracked.txt').trim(), '');
  } finally {
    await hub.dispose();
  }
});

await test('porcelain -z preserves special and rename paths; no-newline text counts one line', async () => {
  // Every fixture here is a name NTFS cannot represent: control characters
  // (newline, bell, vertical tab), a double quote, and a literal backslash,
  // which is a path separator on Windows. The case proves C-quoted `-z`
  // decoding, a POSIX-only file-name space, so it cannot run here.
  if (process.platform === 'win32') {
    return skipped('Windows file names cannot carry control characters, quotes or a literal backslash');
  }
  const special = join(scratch, 'special-paths');
  mkdirSync(special);
  gitInit(special, '-b', 'main');
  git(special, 'config', 'user.email', 'test@dsh.local');
  git(special, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(special, 'old name.txt'), 'old\nkeep\nstay\n');
  mkdirSync(join(special, 'contains b'));
  writeFileSync(join(special, 'contains b', 'tracked.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(special, 'contains b', 'deleted.txt'), 'delete\nme\n');
  const astralPath = 'emoji-😀\nfile.txt';
  writeFileSync(join(special, astralPath), 'before\n');
  git(special, 'add', '-A');
  git(special, 'commit', '-m', 'initial');
  git(special, 'mv', 'old name.txt', 'new "name".txt');
  writeFileSync(join(special, 'new "name".txt'), 'old\nkeep\nstay\nchanged\n');
  writeFileSync(join(special, 'contains b', 'tracked.txt'), 'one\ntwo\nthree\nfour\n');
  rmSync(join(special, 'contains b', 'deleted.txt'));
  writeFileSync(join(special, astralPath), 'before\nafter\n');
  const names = ['space name.txt', 'back\\slash.txt', 'unicodé.txt', 'line\nbreak.txt', 'bell\u0007.txt', 'vertical\u000b.txt'];
  for (const name of names) writeFileSync(join(special, name), 'one line without newline');
  const status = await porcelainStatus(special);
  assert.equal(status.ok, true);
  for (const name of names) assert.ok(status.entries.some((entry) => entry.path === name), `lossless path: ${JSON.stringify(name)}`);
  const renamed = status.entries.find((entry) => /R/.test(entry.code));
  assert.equal(renamed.path, 'new "name".txt');
  assert.equal(renamed.oldPath, 'old name.txt');
  const stat = await diffStat(special, 'HEAD');
  assert.equal(stat.ok, true);
  assert.equal(stat.additions, names.length + 3, 'no-newline files and all tracked edits count');
  const diff = await computeDiff(special, { mode: 'uncommitted' });
  for (const name of names) assert.ok(diff.files.some((entry) => entry.path === name), `diff path: ${JSON.stringify(name)}`);
  const renamedDiff = diff.files.find((entry) => entry.path === 'new "name".txt');
  assert.equal(renamedDiff.oldPath, 'old name.txt', 'rename paths stay lossless');
  assert.ok(renamedDiff.hunks.some((hunk) => hunk.lines.some((line) => line.type === 'add' && line.content === 'changed')),
    'quoted rename path still joins its parsed patch');
  const ambiguousDiff = diff.files.find((entry) => entry.path === 'contains b/tracked.txt');
  assert.ok(ambiguousDiff.hunks.some((hunk) => hunk.lines.some((line) => line.type === 'add' && line.content === 'four')),
    'an unquoted header containing the ` b/` delimiter still joins its parsed patch');
  const astralDiff = diff.files.find((entry) => entry.path === astralPath);
  assert.ok(astralDiff.hunks.some((hunk) => hunk.lines.some((line) => line.type === 'add' && line.content === 'after')),
    'astral Unicode plus a quoted newline survives C-path decoding');
  const deletedDiff = diff.files.find((entry) => entry.path === 'contains b/deleted.txt');
  assert.ok(deletedDiff.hunks.some((hunk) => hunk.lines.some((line) => line.type === 'del' && line.content === 'delete')),
    'deleted path uses its exact old marker as the patch key');
});

await test('discard handles a true unborn repository without a fake reset failure', async () => {
  const unborn = join(scratch, 'unborn-discard');
  mkdirSync(unborn);
  gitInit(unborn, '-b', 'main');
  git(unborn, 'config', 'user.email', 'test@dsh.local');
  git(unborn, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(unborn, 'only-untracked.txt'), 'temporary\n');
  git(unborn, 'add', 'only-untracked.txt');
  const orphanTree = git(unborn, 'write-tree').trim();
  const orphanCommit = git(unborn, 'commit-tree', orphanTree, '-m', 'prefix child').trim();
  git(unborn, 'update-ref', 'refs/heads/main/topic', orphanCommit);
  git(unborn, 'rm', '--cached', 'only-untracked.txt');
  const unbornStat = await diffStat(unborn, null);
  assert.equal(unbornStat.ok, true);
  assert.equal(unbornStat.additions, 1);
  const unbornDiff = await computeDiff(unborn, { mode: 'uncommitted' });
  assert.ok(unbornDiff.files.some((entry) => entry.path === 'only-untracked.txt'));
  const result = await discardAction(unborn, {});
  assert.equal(result.ok, true);
  assert.equal(result.partial, undefined);
  assert.equal(existsSync(join(unborn, 'only-untracked.txt')), false, 'unborn discard cleans untracked files');
});

await test('host commit ignores repository hooks', async () => {
  const hooked = join(scratch, 'hooked-commit');
  mkdirSync(hooked);
  gitInit(hooked, '-b', 'main');
  git(hooked, 'config', 'user.email', 'test@dsh.local');
  git(hooked, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(hooked, 'file.txt'), 'before\n');
  git(hooked, 'add', '-A');
  git(hooked, 'commit', '-m', 'initial');
  const hook = join(hooked, '.git', 'hooks', 'pre-commit');
  const marker = join(scratch, 'hook-ran');
  writeFileSync(hook, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`);
  chmodSync(hook, 0o755);
  writeFileSync(join(hooked, 'file.txt'), 'after\n');
  const result = await commitAction(hooked, { message: 'hook-neutralized' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(existsSync(marker), false);
  assert.equal(git(hooked, 'rev-list', '--count', 'HEAD').trim(), '2');
});

await test('host commit refuses repository-defined clean filters', async () => {
  const filtered = join(scratch, 'filtered-commit');
  mkdirSync(filtered);
  gitInit(filtered, '-b', 'main');
  git(filtered, 'config', 'user.email', 'test@dsh.local');
  git(filtered, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(filtered, 'tracked.txt'), 'one\n');
  git(filtered, 'add', '-A');
  git(filtered, 'commit', '-m', 'initial');
  const marker = join(scratch, 'clean-filter-ran');
  const payload = join(scratch, 'clean-filter');
  writeFileSync(payload, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\ncat\n`);
  chmodSync(payload, 0o755);
  git(filtered, 'config', 'filter.hostile.clean', payload);
  writeFileSync(join(filtered, '.gitattributes'), '* filter=hostile\n');
  writeFileSync(join(filtered, 'tracked.txt'), 'two\n');
  const result = await commitAction(filtered, { message: 'must be refused' });
  assert.equal(result.ok, false);
  assert.match(result.message, /executable Git config.*filter\.hostile\.clean/i);
  assert.equal(existsSync(marker), false);
});

await test('Git-derived branch names cannot become push options', async () => {
  // The malicious branch name embeds an absolute payload path. On Windows that
  // path carries a drive colon and backslashes, which are illegal in a ref name
  // — the fixture cannot be constructed, so this case cannot run here.
  if (process.platform === 'win32') {
    return skipped('a Windows absolute path is not a legal ref name, so the hostile branch cannot exist');
  }
  const optionRepo = join(scratch, 'option-branch');
  const optionRemote = join(scratch, 'option-remote.git');
  const marker = join(scratch, 'receive-pack-option-ran');
  const payload = join(scratch, 'receive-pack-option');
  mkdirSync(optionRepo);
  gitInit(optionRepo, '-b', 'main');
  git(optionRepo, 'config', 'user.email', 'test@dsh.local');
  git(optionRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(optionRepo, 'tracked.txt'), 'one\n');
  git(optionRepo, 'add', '-A');
  git(optionRepo, 'commit', '-m', 'initial');
  mkdirSync(optionRemote);
  gitInit(optionRemote, '--bare');
  git(optionRepo, 'remote', 'add', 'origin', optionRemote);
  writeFileSync(payload, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`);
  chmodSync(payload, 0o755);
  const branch = `--exec=${payload}`;
  git(optionRepo, 'update-ref', `refs/heads/${branch}`, 'HEAD');
  git(optionRepo, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  const pushed = await pushAction(optionRepo);
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.equal(existsSync(marker), false);
});

await test('pull never aborts a pre-existing merge', async () => {
  const merging = join(scratch, 'preexisting-merge');
  mkdirSync(merging);
  gitInit(merging, '-b', 'main');
  git(merging, 'config', 'user.email', 'test@dsh.local');
  git(merging, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(merging, 'conflict.txt'), 'base\n');
  git(merging, 'add', '-A');
  git(merging, 'commit', '-m', 'base');
  git(merging, 'checkout', '-b', 'side');
  writeFileSync(join(merging, 'conflict.txt'), 'side\n');
  git(merging, 'commit', '-am', 'side');
  git(merging, 'checkout', 'main');
  writeFileSync(join(merging, 'conflict.txt'), 'main\n');
  git(merging, 'commit', '-am', 'main');
  const conflict = await runGit(['merge', 'side'], { cwd: merging });
  assert.equal(conflict.ok, false);
  writeFileSync(join(merging, 'conflict.txt'), 'carefully resolved\n');
  const result = await pullAction(merging);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'merge-in-progress');
  assert.equal(readFileSync(join(merging, 'conflict.txt'), 'utf8'), 'carefully resolved\n');
  assert.equal((await runGit(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: merging })).ok, true);
  git(merging, 'merge', '--abort');
});

await test('pull pins merge mode and preserves conflicts for explicit recovery', async () => {
  const local = join(scratch, 'pull-local');
  const remote = join(scratch, 'pull-remote.git');
  const peer = join(scratch, 'pull-peer');
  mkdirSync(local);
  gitInit(local, '-b', 'main');
  git(local, 'config', 'user.email', 'test@dsh.local');
  git(local, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(local, 'conflict.txt'), 'base\n');
  git(local, 'add', '-A');
  git(local, 'commit', '-m', 'base');
  git(scratch, 'clone', '--bare', local, remote);
  git(local, 'remote', 'add', 'origin', remote);
  git(local, 'push', '-u', 'origin', 'main');
  git(scratch, 'clone', remote, peer);
  git(peer, 'config', 'user.email', 'peer@dsh.local');
  git(peer, 'config', 'user.name', 'Peer');
  writeFileSync(join(peer, 'conflict.txt'), 'remote\n');
  git(peer, 'commit', '-am', 'remote');
  git(peer, 'push');
  writeFileSync(join(local, 'conflict.txt'), 'local\n');
  git(local, 'commit', '-am', 'local');
  git(local, 'config', 'pull.rebase', 'true');
  const result = await pullAction(local);
  assert.equal(result.ok, false);
  assert.equal(result.partial, true, JSON.stringify(result));
  assert.equal(result.stage, 'merge-conflict-preserved');
  assert.ok(tryGit(local, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
  assert.notEqual(git(local, 'status', '--porcelain').trim(), '');
  assert.equal(existsSync(join(local, '.git', 'rebase-merge')), false);
  assert.equal(existsSync(join(local, '.git', 'rebase-apply')), false);
  git(local, 'merge', '--abort');
  assert.equal(readFileSync(join(local, 'conflict.txt'), 'utf8'), 'local\n');
});

let wt1;
let wt2;
await test('createWorktree branch-off', async () => {
  wt1 = await createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'feature-x' });
  assert.ok(wt1.path.startsWith(worktreesRoot()), `path under worktrees root: ${wt1.path}`);
  assert.equal(wt1.branch, 'feature-x');
  const meta = await readMetadata(wt1.path);
  assert.equal(meta.baseRefName, 'main');
  assert.equal(meta.intent, 'branch-off');
  // the leaf carries the repo name so it is identifiable on its own (ADR 0014)
  assert.equal(meta.slug, deriveWorktreeLeaf(repo, 'feature-x'));
  assert.equal('autoName' in meta, false, 'no rename machinery is recorded any more');
});

await test('metadata path uses an already-detected git dir instead of spawning git', async () => {
  // The hub authorizes one checkout several times per compute; each historical
  // metadata read paid a `git rev-parse --git-dir` spawn. With a detected git
  // dir the path is pure string arithmetic, and a missing record stays null.
  const absent = join(scratch, 'not-a-repository');
  const fakeGitDir = join(scratch, 'detected-git-dir');
  assert.equal(
    await metadataPathFor(absent, { gitDir: fakeGitDir }),
    join(fakeGitDir, 'dsh-worktree', 'worktree.json'),
    'the caller-provided git dir is used verbatim',
  );
  assert.equal(await readMetadata(absent, { gitDir: fakeGitDir }), null, 'a missing record is null, not a throw');
  assert.equal(await metadataPathFor(absent), null, 'without a git dir the live discovery still fails closed');
});

await test('startup recovery removes abandoned temporary PR refs', async () => {
  const leakedRef = 'refs/dsh-better-workspaces/pr/injected-crash-ref';
  git(repo, 'update-ref', leakedRef, 'HEAD');
  const recovered = await recoverPendingTransactions(repo);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.ok(recovered.recovered.some((entry) => entry.ref === leakedRef));
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/dsh-better-workspaces/pr/').trim(), '');
});

await test('createWorktree preserves post-add failures for manual recovery', async () => {
  const expectedPath = join(await repoWorktreesRoot(repo), deriveWorktreeLeaf(repo, 'metadata-failure'));
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '*.secret\n');
  await assert.rejects(
    createWorktree({
      repoRoot: repo,
      base: 'main',
      intent: 'branch-off',
      branchName: 'metadata-failure',
      slug: 'metadata-failure',
      metadataWriter: async (path) => {
        writeFileSync(join(path, 'valuable.secret'), 'preserve me\n');
        throw new Error('injected metadata failure');
      },
    }),
    /injected metadata failure.*preserved for manual recovery/,
  );
  assert.equal(readFileSync(join(expectedPath, 'valuable.secret'), 'utf8'), 'preserve me\n');
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/metadata-failure'], { cwd: repo })).ok, true);
  git(repo, 'worktree', 'remove', '--force', expectedPath);
  assert.equal((await recoverPendingTransactions(repo)).ok, true);
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/metadata-failure'], { cwd: repo })).ok, false);

  const noOpPath = join(await repoWorktreesRoot(repo), deriveWorktreeLeaf(repo, 'metadata-noop'));
  await assert.rejects(
    createWorktree({
      repoRoot: repo,
      base: 'main',
      intent: 'branch-off',
      branchName: 'metadata-noop',
      slug: 'metadata-noop',
      metadataWriter: async () => {},
    }),
    /creation postcondition failed.*preserved for manual recovery/,
  );
  assert.equal(existsSync(noOpPath), true);
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/metadata-noop'], { cwd: repo })).ok, true);
  git(repo, 'worktree', 'remove', '--force', noOpPath);
  assert.equal((await recoverPendingTransactions(repo)).ok, true);
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/metadata-noop'], { cwd: repo })).ok, false);

  const preservedPath = join(await repoWorktreesRoot(repo), deriveWorktreeLeaf(repo, 'rollback-remove-failure'));
  await assert.rejects(
    createWorktree({
      repoRoot: repo,
      base: 'main',
      intent: 'branch-off',
      branchName: 'rollback-remove-failure',
      slug: 'rollback-remove-failure',
      metadataWriter: async () => { throw new Error('metadata failed after worktree add'); },
    }),
    /rollback failed: remove: added worktree preserved for manual recovery/,
  );
  assert.equal(existsSync(preservedPath), true, 'failed teardown preserves the worktree path');
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/rollback-remove-failure'], { cwd: repo })).ok, true, 'failed teardown preserves its checked-out branch');
  const preservedRecovery = await recoverPendingTransactions(repo);
  assert.equal(preservedRecovery.ok, false, JSON.stringify(preservedRecovery));
  assert.equal(preservedRecovery.errors[0].stage, 'added-artifact-preserved');
  assert.equal(existsSync(preservedPath), true, 'startup recovery never deletes a surviving path');
  git(repo, 'worktree', 'remove', '--force', preservedPath);
  const recovered = await recoverPendingTransactions(repo);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.deepEqual(recovered.recovered, [{ path: preservedPath, action: 'rolled-back' }]);
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/rollback-remove-failure'], { cwd: repo })).ok, false);

  await assert.rejects(
    createWorktree({
      repoRoot: repo,
      base: 'main',
      intent: 'branch-off',
      branchName: 'prepared-journal-victim',
      beforeAdd: async ({ expectedOid }) => {
        git(repo, 'update-ref', 'refs/heads/prepared-journal-victim', expectedOid);
        throw new Error('crash before worktree add');
      },
    }),
    /crash before worktree add/,
  );
  const preparedRecovery = await recoverPendingTransactions(repo);
  assert.equal(preparedRecovery.ok, true, JSON.stringify(preparedRecovery));
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/prepared-journal-victim'], { cwd: repo })).ok, true, 'prepared journal must not claim a future same-name branch');
  git(repo, 'branch', '-D', 'prepared-journal-victim');
});

await test('recovery refuses a same-path replacement main repository', async () => {
  const ownerRepo = join(scratch, 'owner-identity-repo');
  const movedRepo = join(scratch, 'owner-identity-repo-old');
  mkdirSync(ownerRepo);
  gitInit(ownerRepo, '-b', 'main');
  git(ownerRepo, 'config', 'user.email', 'test@dsh.local');
  git(ownerRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(ownerRepo, 'base.txt'), 'base\n');
  git(ownerRepo, 'add', '-A');
  git(ownerRepo, 'commit', '-m', 'base');
  const orphanPath = join(await repoWorktreesRoot(ownerRepo), deriveWorktreeLeaf(ownerRepo, 'owner-orphan'));
  await assert.rejects(createWorktree({
    repoRoot: ownerRepo,
    intent: 'branch-off',
    branchName: 'owner-orphan',
    metadataWriter: async () => { throw new Error('leave owner journal'); },
  }), /preserved for manual recovery/);
  git(ownerRepo, 'worktree', 'remove', '--force', orphanPath);
  renameSync(ownerRepo, movedRepo);
  cloneRepo(movedRepo, ownerRepo);
  git(ownerRepo, 'branch', 'owner-orphan', 'HEAD');
  const recovery = await recoverPendingTransactions(ownerRepo);
  assert.equal(recovery.ok, false, JSON.stringify(recovery));
  assert.equal(recovery.errors[0].stage, 'repo-owner-changed');
  assert.equal((await runGit(['show-ref', '--verify', '--quiet', 'refs/heads/owner-orphan'], { cwd: ownerRepo })).ok, true);
  rmSync(await repoWorktreesRoot(ownerRepo), { recursive: true, force: true });
});

await test('update-from-base preserves conflicts and never aborts external recovery', async () => {
  const mergeRepo = join(scratch, 'owned-merge-repo');
  mkdirSync(mergeRepo);
  gitInit(mergeRepo, '-b', 'main');
  git(mergeRepo, 'config', 'user.email', 'test@dsh.local');
  git(mergeRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(mergeRepo, 'conflict.txt'), 'base\n');
  git(mergeRepo, 'add', '-A');
  git(mergeRepo, 'commit', '-m', 'base');
  const task = await createWorktree({ repoRoot: mergeRepo, base: 'main', intent: 'branch-off', branchName: 'owned-conflict' });
  try {
    writeFileSync(join(task.path, 'conflict.txt'), 'task\n');
    git(task.path, 'commit', '-am', 'task');
    writeFileSync(join(mergeRepo, 'conflict.txt'), 'main\n');
    git(mergeRepo, 'commit', '-am', 'main');
    const before = git(task.path, 'rev-parse', 'HEAD').trim();
    const result = await updateFromBaseAction(task.path);
    assert.equal(result.ok, false);
    assert.equal(result.reasonKey, 'actions.merge.conflict');
    assert.equal(result.partial, true, JSON.stringify(result));
    assert.equal(result.stage, 'merge-conflict-preserved');
    assert.equal(git(task.path, 'rev-parse', 'HEAD').trim(), before);
    assert.ok(tryGit(task.path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
    git(task.path, 'merge', '--abort');
    assert.equal(git(task.path, 'status', '--porcelain').trim(), '');

    let foreignFailed = false;
    try {
      execFileSync('git', ['merge', '--no-edit', 'main'], { cwd: task.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      foreignFailed = true;
    }
    assert.equal(foreignFailed, true, 'fixture must leave a pre-existing conflicting merge');
    const mergeHead = tryGit(task.path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD');
    assert.ok(mergeHead);
    const guarded = await updateFromBaseAction(task.path);
    assert.equal(guarded.ok, false);
    assert.equal(tryGit(task.path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')?.trim(), mergeHead.trim());
    git(task.path, 'merge', '--abort');
  } finally {
    await archiveWorktree(task.path, { force: true });
  }
});

await test('branch-off uses the immutable base OID across a moving branch', async () => {
  const movingRepo = join(scratch, 'moving-base-repo');
  mkdirSync(movingRepo);
  gitInit(movingRepo, '-b', 'main');
  git(movingRepo, 'config', 'user.email', 'test@dsh.local');
  git(movingRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(movingRepo, 'base.txt'), 'one\n');
  git(movingRepo, 'add', '-A');
  git(movingRepo, 'commit', '-m', 'base one');
  let capturedOid = null;
  const task = await createWorktree({
    repoRoot: movingRepo,
    base: 'main',
    intent: 'branch-off',
    branchName: 'immutable-cut',
    beforeAdd: async ({ expectedOid }) => {
      capturedOid = expectedOid;
      writeFileSync(join(movingRepo, 'base.txt'), 'two\n');
      git(movingRepo, 'commit', '-am', 'base moved');
    },
  });
  assert.notEqual(git(movingRepo, 'rev-parse', 'main').trim(), capturedOid);
  assert.equal(git(task.path, 'rev-parse', 'HEAD').trim(), capturedOid);
  assert.equal((await readMetadata(task.path)).baseRef, capturedOid);
  await archiveWorktree(task.path, { force: true });
});

await test('branch-off slug fallback + repo-prefixed leaf', async () => {
  const wt = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'amber-otter-1234' });
  assert.equal(wt.branch, 'amber-otter-1234');
  const meta = await readMetadata(wt.path);
  assert.equal(meta.slug, deriveWorktreeLeaf(repo, 'amber-otter-1234'));
  assert.equal(meta.baseRefName, 'main'); // default base
  // slugless branch-off falls back to a server-side mnemonic
  const wt2 = await createWorktree({ repoRoot: repo, intent: 'branch-off' });
  assert.match(wt2.branch, /^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  assert.equal((await readMetadata(wt2.path)).slug, deriveWorktreeLeaf(repo, wt2.branch));
});

await test('createWorktree checkout + duplicate copy branch', async () => {
  wt2 = await createWorktree({ repoRoot: repo, intent: 'checkout', branchName: 'feature' });
  assert.equal(wt2.branch, 'feature');
  const dup = await createWorktree({ repoRoot: repo, intent: 'checkout', branchName: 'feature' });
  assert.equal(dup.copiedFrom, 'feature');
  assert.match(dup.branch, /^feature-\d+$/);
  await archiveWorktree(dup.path, { force: true });
});

/* ---------------- directory leaf derivation (ADR 0014) ---------------- */

await test('deriveWorktreeLeaf: repo-prefixed, budgeted, deterministic', async () => {
  assert.equal(deriveWorktreeLeaf('/x/cuplivo', 'fix-login'), 'cuplivo-fix-login');
  // a branch path flattens into the leaf; the slug rule keeps the characters it
  // already allowed (underscore) and folds the rest (space)
  assert.equal(deriveWorktreeLeaf('/x/cuplivo', 'feature/login'), 'cuplivo-feature-login');
  assert.equal(deriveWorktreeLeaf('/x/society_choosing', 'b'), 'society_choosing-b');
  assert.equal(deriveWorktreeLeaf('/x/my repo', 'b'), 'my-repo-b');
  // the repo half keeps its full text up to 24 characters: a truncated tail is
  // exactly the part that tells two repositories apart
  assert.equal(deriveWorktreeLeaf('/x/dsh-better-workspaces', 'fix-login'), 'dsh-better-workspaces-fix-login');
  assert.equal(deriveWorktreeLeaf(`/x/${'r'.repeat(40)}`, 'b'), `${'r'.repeat(24)}-b`);
  assert.equal(deriveWorktreeLeaf(`/x/${'a'.repeat(23)}-zzz`, 'b'), `${'a'.repeat(23)}-b`,
    'a cut landing on the separator never leaves a doubled hyphen');
  // the branch half is capped at 40, keeping a leaf inside a Windows-safe budget
  assert.equal(deriveWorktreeLeaf('/x/repo', 'b'.repeat(60)), `repo-${'b'.repeat(40)}`);
  assert.ok(deriveWorktreeLeaf(`/x/${'r'.repeat(24)}`, 'b'.repeat(40)).length <= 65);
  // a name with no path-safe characters degrades to the slug fallback
  assert.equal(deriveWorktreeLeaf('/x/中文仓库', 'fix-login'), 'wt-fix-login');
  assert.equal(deriveWorktreeLeaf('/x/repo', ''), 'repo-wt');
});

await test('createWorktree: a named branch-off keeps its picked base and records no rename state', async () => {
  git(repo, 'branch', 'form-base', 'main');
  const wt = await createWorktree({
    repoRoot: repo,
    intent: 'branch-off',
    branchName: 'form-named',
    base: 'refs/heads/form-base',
  });
  assert.equal(wt.branch, 'form-named');
  assert.equal(wt.baseRefName, 'form-base', 'the picked base travels with the name (ADR 0014)');
  assert.equal(wt.baseRef, git(repo, 'rev-parse', 'refs/heads/form-base').trim());
  const meta = await readMetadata(wt.path);
  assert.equal(meta.slug, deriveWorktreeLeaf(repo, 'form-named'));
  assert.equal('autoName' in meta, false, 'the rename machinery is gone, not merely disabled');
  await archiveWorktree(wt.path, { force: true });
  git(repo, 'branch', '-D', 'form-base');
});

await test('listManagedWorktrees', async () => {
  const list = await listManagedWorktrees(repo, wt1.path);
  assert.equal(list.items.length >= 3, true); // main + wt1 + wt2
  const main = list.items.find((i) => i.isMain);
  assert.ok(main);
  assert.equal(main.managed, false);
  const w1 = list.items.find((i) => i.path === wt1.path);
  assert.equal(w1.managed, true);
  assert.equal(w1.current, true);
  assert.equal(w1.baseRefName, 'main');
});

await test('diffStat + porcelain + computeDiff (uncommitted)', async () => {
  writeFileSync(join(wt1.path, 'a.txt'), 'alpha\nbeta\ngamma\n');
  writeFileSync(join(wt1.path, 'new.txt'), 'fresh\nfile\n');
  const status = await porcelainStatus(wt1.path);
  assert.equal(status.ok, true);
  assert.equal(status.dirty, true);
  const stat = await diffStat(wt1.path, 'main');
  assert.equal(stat.ok, true);
  assert.equal(stat.additions, 3); // 1 modified line + 2 untracked lines
  assert.equal(stat.deletions, 0);
  const diff = await computeDiff(wt1.path, { mode: 'uncommitted' });
  const paths = diff.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['a.txt', 'new.txt']);
  const a = diff.files.find((f) => f.path === 'a.txt');
  assert.equal(a.status, 'modified');
  assert.equal(a.hunks.length, 1);
  const added = a.hunks[0].lines.filter((l) => l.type === 'add').map((l) => l.content);
  assert.deepEqual(added, ['gamma']);
  const n = diff.files.find((f) => f.path === 'new.txt');
  assert.equal(n.untracked, true);
  assert.equal(n.status, 'added');
});

await test('commitAction + aheadBehind + base diff + commitDiff', async () => {
  const r = await commitAction(wt1.path, { message: 'wip: gamma + new' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const ab = await aheadBehind(wt1.path, 'main');
  assert.equal(ab.ok, true);
  assert.equal(ab.ahead, 1);
  assert.equal(ab.behind, 0);
  const diff = await computeDiff(wt1.path, { mode: 'base' });
  assert.equal(diff.files.length, 2);
  const sha = git(wt1.path, 'rev-parse', 'HEAD').trim();
  const cd = await commitDiff(wt1.path, sha);
  assert.equal(cd.files.length, 2);
  assert.equal(cd.isMerge, false);
});

await test('hub supports an authorized root with a separate Git directory', async () => {
  const work = join(scratch, 'separate-work');
  const gitDir = join(scratch, 'separate-git');
  mkdirSync(work);
  gitInit(scratch, '--separate-git-dir', gitDir, work);
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Test');
  writeFileSync(join(work, 'tracked.txt'), 'separate\n');
  git(work, 'add', 'tracked.txt');
  git(work, 'commit', '-m', 'separate root');
  git(work, 'branch', '-M', 'main');
  const authorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [work] });
  const hub = createGitStateHub({ authorizeTarget: (cwd) => authorizer.authorize(cwd) });
  try {
    const snapshot = await hub.snapshotFor(work, { fresh: true });
    assert.equal(snapshot.isGit, true);
    assert.equal(snapshot.branch, 'main');
    assert.equal(snapshot.repoRoot, work);
  } finally {
    await hub.dispose();
  }
});

await test('hub snapshotFor + fingerprint + invalidate', async () => {
  const emitted = [];
  const hub = createGitStateHub({ onChange: (s) => emitted.push(s) });
  try {
    const snap = await hub.snapshotFor(wt1.path);
    assert.equal(snap.isGit, true);
    assert.equal(snap.branch, 'feature-x');
    assert.equal(snap.managed, true);
    assert.equal(snap.baseRefName, 'main');
    assert.equal(snap.aheadBehind.ahead, 1);
    assert.equal(snap.dirty, false);
    assert.equal(snap.diffStat.additions, 3);
    assert.deepEqual(snap.gitKnown, { head: true, status: true, aheadBehind: true, originDelta: true, diffStat: true });
    assert.deepEqual(snap.degraded, []);
    assert.equal(snap.forgeAuth, 'no_remote');
    assert.equal(snap.pr, null);
    const neg = await hub.snapshotFor(scratch);
    assert.equal(neg.isGit, false);
    // mutate → invalidate → dirty snapshot emitted via SSE path. Await the
    // invalidation instead of sleeping a fixed 800 ms: the recompute is several
    // Git calls, which on a slow host easily outlives any fixed sleep — and when
    // it did, `snapshotFor` answered from the still-recent cache.
    writeFileSync(join(wt1.path, 'b.txt'), 'one\ntwo\n');
    const snap2 = await hub.invalidate(wt1.path);
    assert.equal(snap2?.dirty, true, 'invalidate() recomputes the target');
    const emitDeadline = Date.now() + 5000;
    while (emitted.length === 0 && Date.now() < emitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(emitted.length >= 1, 'onChange emitted at least once');
    git(wt1.path, 'checkout', '--', 'b.txt');
  } finally {
    await hub.dispose();
  }
});

await test('hub falls back to immutable base when its branch name disappears', async () => {
  const orphanedBase = await createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'orphaned-base' });
  writeFileSync(join(orphanedBase.path, 'base-fallback.txt'), 'task\n');
  git(orphanedBase.path, 'add', '-A');
  git(orphanedBase.path, 'commit', '-m', 'task commit');
  const metadata = await readMetadata(orphanedBase.path);
  git(repo, 'branch', '-m', 'main', 'relocated-main');
  const hub = createGitStateHub({ emit: () => {} });
  try {
    const snapshot = await hub.snapshotFor(orphanedBase.path);
    assert.equal(snapshot.baseRefName, 'main');
    assert.equal(snapshot.baseRef, metadata.baseRef);
    assert.equal(snapshot.gitKnown.aheadBehind, true);
    assert.equal(snapshot.aheadBehind.ahead, 1);
    assert.ok(snapshot.diffStat.additions >= 1);
  } finally {
    await hub.dispose();
    git(repo, 'branch', '-m', 'relocated-main', 'main');
    await archiveWorktree(orphanedBase.path, { force: true });
  }
});

await test('hub dispose fences an in-flight target detection', async () => {
  const slowBin = join(scratch, 'slow-git-bin');
  mkdirSync(slowBin);
  writeFileSync(join(slowBin, 'git'), '#!/bin/sh\nsleep 0.15\nexec /usr/bin/git "$@"\n');
  chmodSync(join(slowBin, 'git'), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${slowBin}:${originalPath}`;
  const emitted = [];
  const hub = createGitStateHub({ onChange: (snapshot) => emitted.push(snapshot) });
  try {
    const computing = hub.snapshotFor(repo);
    const disposing = hub.dispose();
    const [snapshot] = await Promise.all([computing, disposing]);
    assert.equal(snapshot.isGit, false, 'disposed generation must not publish a late target');
    assert.deepEqual(emitted, []);
    assert.equal(hub.isKnownGit(repo), false);
  } finally {
    process.env.PATH = originalPath;
    await hub.dispose();
  }
});

await test('hub background compute drops a revoked Workspace capability', async () => {
  const wt = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'hub-auth-revoke' });
  const identity = statSync(wt.path);
  const mainIdentity = statSync(repo);
  let allowed = true;
  let markRevokedCheck;
  const revokedCheck = new Promise((resolveCheck) => { markRevokedCheck = resolveCheck; });
  const emitted = [];
  const hub = createGitStateHub({
    onChange: (snapshot) => emitted.push(snapshot),
    authorizeTarget: async (cwd) => {
      if (!allowed) {
        markRevokedCheck();
        return { ok: false, reason: 'unauthorized' };
      }
      return { ok: true, cwd, root: cwd, mainRepoRoot: repo, gitBoundary: 'root', identity: { dev: identity.dev, ino: identity.ino }, mainIdentity: { dev: mainIdentity.dev, ino: mainIdentity.ino } };
    },
  });
  try {
    const initial = await hub.snapshotFor(wt.path, { fresh: true });
    assert.equal(initial.isGit, true);
    const emittedBefore = emitted.length;
    allowed = false;
    writeFileSync(join(wt.path, 'revoked-change.txt'), 'must not publish\n');
    hub.refreshActive();
    let revokeTimeout;
    await Promise.race([
      revokedCheck,
      new Promise((_, reject) => { revokeTimeout = setTimeout(() => reject(new Error('background compute did not reauthorize')), GATE_WAIT_MS); }),
    ]);
    clearTimeout(revokeTimeout);
    await new Promise((resolveTurn) => setImmediate(resolveTurn));
    assert.equal(hub.peek(wt.path), null);
    assert.equal(hub.isKnownGit(wt.path), false);
    assert.equal(emitted.length, emittedBefore);
  } finally {
    await hub.dispose();
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('hub fences an older authorize result after a concurrent revocation', async () => {
  const wt = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'hub-auth-inverse' });
  const identity = statSync(wt.path);
  const mainIdentity = statSync(repo);
  const capability = { ok: true, cwd: wt.path, root: wt.path, mainRepoRoot: repo, gitBoundary: 'root', identity: { dev: identity.dev, ino: identity.ino }, mainIdentity: { dev: mainIdentity.dev, ino: mainIdentity.ino } };
  let deferred = false;
  const checks = [];
  const hub = createGitStateHub({
    authorizeTarget: async () => {
      if (!deferred) return capability;
      return new Promise((resolveCheck) => checks.push(resolveCheck));
    },
  });
  try {
    assert.equal((await hub.snapshotFor(wt.path, { fresh: true })).isGit, true);
    deferred = true;
    const older = hub.snapshotFor(wt.path);
    const revoke = hub.snapshotFor(wt.path);
    while (checks.length < 2) await new Promise((resolveTurn) => setImmediate(resolveTurn));
    checks[1]({ ok: false, reason: 'unauthorized' });
    assert.equal((await revoke).isGit, false);
    checks[0](capability);
    assert.equal((await older).isGit, false);
    assert.equal(hub.isKnownGit(wt.path), false);
  } finally {
    for (const resolveCheck of checks) resolveCheck({ ok: false, reason: 'unauthorized' });
    await hub.dispose();
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('action ladder (synthetic snapshots)', async () => {
  const clean = {
    branch: 'feature-x', dirty: false, remote: 'git@github.com:o/r.git', github: { owner: 'o', repo: 'r' },
    aheadBehind: { ahead: 2, behind: 1 }, upstream: { ref: 'refs/remotes/origin/feature-x', ahead: 1, behind: 1 },
    originDelta: null, pr: null, managed: true, baseRefName: 'main',
  };
  let ladder = buildActionLadder(clean);
  let ids = ladder.filter((e) => !e.disabled).map((e) => e.id);
  assert.equal(ids[0], 'pull'); // behind > 0 outranks push
  assert.ok(ids.includes('push'));
  assert.ok(ids.includes('createPr'));
  assert.equal(ladder.find((e) => e.id === 'commit').reasonKey, 'actions.commit.clean');
  const unpublished = { ...clean, upstream: null, originDelta: null, aheadBehind: { ahead: 1, behind: 0 } };
  assert.equal(buildActionLadder(unpublished).find((entry) => entry.id === 'push').disabled, false,
    'an ordinary branch with commits ahead of its base can publish to origin');
  const untrackedPrPush = buildActionLadder({ ...unpublished, prHeadRef: 'contributor-change', originDelta: { ahead: 2, behind: 0 } })
    .find((entry) => entry.id === 'push');
  assert.equal(untrackedPrPush.disabled, true,
    'a PR checkout without a verified upstream never infers a push target from base or a coincidental origin ref');
  assert.equal(untrackedPrPush.reasonKey, 'actions.push.prCheckout');
  assert.equal(buildActionLadder({
    ...unpublished,
    prHeadRef: 'contributor-change',
    upstream: { ref: 'refs/remotes/origin/contributor-change', ahead: 1, behind: 0 },
  }).find((entry) => entry.id === 'push').disabled, false,
  'a same-repo PR checkout with the exact verified origin upstream can push');
  assert.equal(buildActionLadder({ ...unpublished, prPollingDisabled: true })
    .find((entry) => entry.id === 'push').disabled, true,
  'malformed or legacy PR provenance keeps push fail-closed');
  assert.equal(buildActionLadder({ ...unpublished, prHeadRef: 'contributor-change', pr: { state: 'closed' } })
    .some((entry) => entry.id === 'createPr'), false,
  'a closed PR checkout is not offered a second Create PR path');
  // agentRunning disables mutations but not readOnly
  ladder = buildActionLadder(clean, { agentRunning: true });
  assert.equal(ladder.find((e) => e.id === 'push').disabled, true);
  assert.equal(ladder.find((e) => e.id === 'push').reasonKey, 'actions.disabled.agentRunning');
  assert.equal(ladder.find((e) => e.id === 'fetch').disabled, false);
  ladder = buildActionLadder({ ...clean, dirty: true });
  assert.equal(ladder.find((entry) => entry.id === 'pull').disabled, true, 'dirty state cannot offer pull');
  // open PR promotes mergePr
  const withPr = { ...clean, pr: { number: 7, state: 'open', url: 'https://x/7', isDraft: false, mergeable: 'MERGEABLE', checks: { status: 'success', completed: 3, total: 3 } } };
  ladder = buildActionLadder(withPr);
  ids = ladder.filter((e) => !e.disabled).map((e) => e.id);
  assert.equal(ids[0], 'pull');
  assert.ok(ids.includes('mergePr'));
  assert.ok(!ids.includes('createPr'));
  assert.equal(buildActionLadder({ ...clean, prPollingDisabled: true }).some((entry) => entry.id === 'createPr'), false,
    'unbound legacy PR provenance never offers a duplicate Create PR path');

  const unknown = {
    ...clean,
    dirty: false,
    gitKnown: { head: false, status: false, aheadBehind: false, originDelta: false, diffStat: false },
  };
  ladder = buildActionLadder(unknown);
  for (const id of ['commit', 'discard', 'pull', 'push', 'mergeToBase', 'updateFromBase', 'archive']) {
    assert.equal(ladder.find((entry) => entry.id === id)?.disabled, true, `${id} fails closed on unknown Git state`);
  }
  assert.equal(ladder.some((entry) => entry.id === 'createPr'), false, 'unknown ahead state cannot offer create PR');
  const revisionUnknown = {
    ...clean,
    gitKnown: { head: true, status: true, aheadBehind: false, originDelta: true, diffStat: true },
  };
  ladder = buildActionLadder(revisionUnknown);
  assert.equal(ladder.find((entry) => entry.id === 'archive').disabled, true, 'archive requires a known revision comparison');
});

await test('archive guards + archive', async () => {
  writeFileSync(join(wt2.path, 'dirty.txt'), 'x\n');
  const refused = await archiveWorktree(wt2.path, {});
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'unsafe');
  const forced = await archiveWorktree(wt2.path, { force: true });
  assert.equal(forced.ok, true);
  const list = await listManagedWorktrees(repo, repo);
  assert.equal(list.items.some((i) => i.path === wt2.path), false);
  const notManaged = await archiveWorktree(repo, { force: true });
  assert.equal(notManaged.ok, false);
  assert.equal(notManaged.reason, 'not-managed');
});

await test('archive rejects corrupt safety metadata', async () => {
  const guarded = await createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'guarded-archive' });
  const originalBase = (await readMetadata(guarded.path)).baseRef;
  await patchMetadata(guarded.path, (metadata) => ({ ...metadata, baseRef: 'refs/heads/definitely-missing' }));
  const refused = await archiveWorktree(guarded.path, {});
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'not-managed');
  assert.equal(existsSync(guarded.path), true, 'invalid ownership metadata preserves the directory');
  await patchMetadata(guarded.path, (metadata) => ({ ...metadata, baseRef: originalBase }));
  const forced = await archiveWorktree(guarded.path, { force: true });
  assert.equal(forced.ok, true, JSON.stringify(forced));
});

await test('archive reports locked worktree removal instead of false success', async () => {
  const locked = await createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'locked-archive' });
  git(repo, 'worktree', 'lock', locked.path);
  const refused = await archiveWorktree(locked.path, { force: true });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'teardown-failed');
  assert.equal(refused.stage, 'worktree-remove');
  assert.equal(existsSync(locked.path), true);
  git(repo, 'worktree', 'unlock', locked.path);
  const removed = await archiveWorktree(locked.path, { force: true });
  assert.equal(removed.ok, true, JSON.stringify(removed));
});

await test('non-force archive closes the inspect/remove race', async () => {
  // The wrapper is a `#!/bin/sh` script found via PATH, and the PATH separator
  // is hard-coded to ':'. Windows cannot exec a shell script as `git`, so the
  // race fixture only exists on POSIX.
  if (POSIX_FIXTURE) return skipped(POSIX_FIXTURE);
  const raced = await createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'raced-archive' });
  const wrapperDir = join(scratch, 'git-race-wrapper');
  mkdirSync(wrapperDir);
  const wrapper = join(wrapperDir, 'git');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(wrapper, `#!/bin/sh\nseen=\nprev=\nlast=\nfor arg do [ "$prev" = worktree ] && [ "$arg" = remove ] && seen=1; prev="$arg"; last="$arg"; done\nif [ "$seen" = 1 ]; then printf late > "$last/late.txt"; fi\nexec "${realGit}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = `${wrapperDir}:${originalPath}`;
    const refused = await archiveWorktree(raced.path, {});
    assert.equal(refused.ok, false);
    assert.equal(refused.stage, 'worktree-remove');
    assert.equal(existsSync(join(raced.path, 'late.txt')), true, 'late data survives the refused remove');
  } finally {
    process.env.PATH = originalPath;
  }
  const removed = await archiveWorktree(raced.path, { force: true });
  assert.equal(removed.ok, true, JSON.stringify(removed));
});

/* ---------------- PR checkout (the forge's refs/pull/<N>/head) ---------------- */

/** git that answers null instead of throwing — for expected-failure probes. */
function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
}

/** git that MUST fail: returns git's stderr (captured, so the log stays clean). */
function gitFailure(cwd, ...args) {
  try {
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    return String(error.stderr || error.message);
  }
  throw new Error(`expected git ${args.join(' ')} to fail`);
}

function cloneRepo(from, to) {
  return execFileSync('git', ['clone', '--quiet', from, to], {
    cwd: scratch,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const prRemote = join(scratch, 'pr-remote.git');
const prRepo = join(scratch, 'pr-clone');
const prForkRemote = join(scratch, 'pr-fork-remote.git');
const prForkRepo = join(scratch, 'pr-fork-clone');
mkdirSync(prRemote);
gitInit(prRemote, '--bare', '-b', 'main');
cloneRepo(prRemote, prRepo);
git(prRepo, 'config', 'user.email', 'test@dsh.local');
git(prRepo, 'config', 'user.name', 'DSH Test');
writeFileSync(join(prRepo, 'base.txt'), 'base\n');
git(prRepo, 'add', '-A');
git(prRepo, 'commit', '-m', 'base commit');
git(prRepo, 'push', '--quiet', 'origin', 'main');

/**
 * One PR head that exists ONLY as refs/pull/<N>/head on the bare remote — the
 * real forge layout: the contributor's branch is deleted again, so nothing
 * else (no local branch, no origin branch) can supply the commit.
 */
function pushPrHead(number, branch, file, content) {
  git(prRepo, 'checkout', '--quiet', '-b', branch);
  writeFileSync(join(prRepo, file), content);
  git(prRepo, 'add', '-A');
  git(prRepo, 'commit', '-m', `${branch} commit`);
  const sha = git(prRepo, 'rev-parse', 'HEAD').trim();
  git(prRepo, 'push', '--quiet', 'origin', `HEAD:refs/pull/${number}/head`);
  git(prRepo, 'checkout', '--quiet', 'main');
  git(prRepo, 'branch', '-D', branch);
  assert.equal(tryGit(prRepo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`), null, 'head branch deleted again');
  return sha;
}

const prSameRepoHead = pushPrHead(12, 'pr-same-repo', 'pr.txt', 'from the pr\n');
const prForkHead = pushPrHead(9, 'dark-mode', 'dark.txt', 'dark mode\n');
const prPostHead = pushPrHead(21, 'pr-post', 'post.txt', 'from the http route\n');
const prLockedHead = pushPrHead(33, 'pr-locked', 'locked.txt', 'locked\n');

// a contributor's fork clone: origin is the fork (no refs/pull/*), the base
// repository — the one that does carry them — is `upstream`
mkdirSync(prForkRemote);
gitInit(prForkRemote, '--bare', '-b', 'main');
git(prRepo, 'push', '--quiet', prForkRemote, 'main:main');
cloneRepo(prForkRemote, prForkRepo);
git(prForkRepo, 'remote', 'add', 'upstream', prRemote);

// local main diverges from origin/main so origin-first base resolution is observable
writeFileSync(join(prRepo, 'local-only.txt'), 'never pushed\n');
git(prRepo, 'add', '-A');
git(prRepo, 'commit', '-m', 'local main commit (never pushed)');
const prOriginMain = git(prRepo, 'rev-parse', 'refs/remotes/origin/main').trim();
assert.notEqual(git(prRepo, 'rev-parse', 'refs/heads/main').trim(), prOriginMain);

await test('pr-checkout: same-repo PR head without forged tracking ref', async () => {
  // only the forge ref carries this commit: no local branch, no origin branch
  assert.equal(tryGit(prRepo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/pr-same-repo'), null);
  assert.equal(tryGit(prRepo, 'merge-base', '--is-ancestor', prSameRepoHead, 'main'), null, 'PR head is not on main');

  const wt = await createWorktree({
    repoRoot: prRepo,
    intent: 'pr-checkout',
    pull: verifiedPull(prRepo, { number: 12, headRef: 'pr-same-repo', baseRef: 'main' }),
    sourceTitle: 'PR 12',
  });
  try {
    assert.equal(wt.branch, 'pr-same-repo');
    assert.equal(wt.copiedFrom, null);
    assert.equal(wt.pullNumber, 12);
    assert.equal(wt.prHeadSha, prSameRepoHead);
    assert.equal(wt.upstream, null);
    assert.equal(wt.baseRefName, 'main');
    assert.equal(wt.baseRef, prOriginMain, 'the base is origin/main, not the newer local main');
    // the worktree really holds the PR head, not the base
    assert.equal(git(wt.path, 'rev-parse', 'HEAD').trim(), prSameRepoHead);
    assert.equal(readFileSync(join(wt.path, 'pr.txt'), 'utf8'), 'from the pr\n');
    // the fetch ref is transaction-scoped and removed after its SHA is read
    assert.equal(git(prRepo, 'for-each-ref', '--format=%(refname)', 'refs/dsh-better-workspaces/pr/').trim(), '');
    // A missing remote branch stays missing: PR metadata must never
    // manufacture a remote-tracking ref from the fetched PR SHA.
    const seeded = tryGit(prRepo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/pr-same-repo');
    assert.equal(seeded, null);
    assert.match(gitFailure(wt.path, 'rev-parse', '--abbrev-ref', '@{upstream}'), /no upstream|unknown revision/i);

    const meta = await readMetadata(wt.path);
    assert.equal(meta.intent, 'pr-checkout');
    assert.equal(meta.branch, 'pr-same-repo');
    assert.equal(meta.pullNumber, 12);
    assert.equal(meta.pullHeadRef, 'pr-same-repo');
    assert.equal(meta.prHeadSha, prSameRepoHead);
    assert.equal(meta.upstream, undefined);
    assert.equal(meta.baseRefName, 'main');
    assert.equal(meta.baseRef, prOriginMain);
    assert.equal(meta.sourceWorkspaceTitle, 'PR 12');
    assert.equal('pullForkOwner' in meta, false);
    assert.equal('autoName' in meta, false, 'a PR checkout is never an auto-rename candidate');
  } finally {
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('pr-checkout never overwrites a mismatched remote-tracking ref', async () => {
  const before = git(prRepo, 'rev-parse', 'refs/remotes/origin/main').trim();
  const wt = await createWorktree({
    repoRoot: prRepo,
    intent: 'pr-checkout',
    pull: verifiedPull(prRepo, { number: 12, headRef: 'main', baseRef: 'main' }),
  });
  try {
    assert.equal(git(prRepo, 'rev-parse', 'refs/remotes/origin/main').trim(), before);
    assert.equal(wt.upstream, null);
  } finally {
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('pr-checkout: a taken local branch name uniquifies (-1, -2)', async () => {
  // the first checkout left refs/heads/pr-same-repo behind (archive keeps branches)
  assert.ok(git(prRepo, 'rev-parse', '--verify', '--quiet', 'refs/heads/pr-same-repo').trim());
  const pull = verifiedPull(prRepo, { number: 12, headRef: 'pr-same-repo', baseRef: 'main' });
  const wt = await createWorktree({ repoRoot: prRepo, intent: 'pr-checkout', pull });
  const wt2 = await createWorktree({ repoRoot: prRepo, intent: 'pr-checkout', pull });
  try {
    assert.equal(wt.branch, 'pr-same-repo-1');
    assert.equal(wt2.branch, 'pr-same-repo-2');
    for (const created of [wt, wt2]) {
      assert.equal(created.prHeadSha, prSameRepoHead);
      assert.equal(git(created.path, 'rev-parse', 'HEAD').trim(), prSameRepoHead);
      assert.equal((await readMetadata(created.path)).pullHeadRef, 'pr-same-repo');
    }

    // A trusted same-repo checkout may have a uniquified local branch while
    // tracking the verified, non-uniquified origin head. Push must use an
    // explicit origin refspec rather than push.default=simple.
    const originBefore = git(prRepo, 'remote', 'get-url', 'origin').trim();
    try {
      git(prRepo, 'update-ref', 'refs/remotes/origin/pr-same-repo', prSameRepoHead);
      git(wt.path, 'branch', '--set-upstream-to=origin/pr-same-repo', wt.branch);
      git(prRepo, 'remote', 'set-url', 'origin', 'https://github.com/test-owner/test-repo.git');
      git(prRepo, 'config', 'remote.origin.pushurl', prRemote);
      writeFileSync(join(wt.path, 'same-repo-push.txt'), 'next\n');
      git(wt.path, 'add', '-A');
      git(wt.path, 'commit', '-m', 'same-repo follow-up');
      const pushedSha = git(wt.path, 'rev-parse', 'HEAD').trim();
      const pushed = await pushAction(wt.path);
      assert.equal(pushed.ok, true, JSON.stringify(pushed));
      assert.equal(git(prRemote, 'rev-parse', 'refs/heads/pr-same-repo').trim(), pushedSha);
      assert.equal(tryGit(prRemote, 'rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}`), null,
        'the uniquified local branch name is never published');
    } finally {
      git(prRepo, 'remote', 'set-url', 'origin', originBefore);
      tryGit(prRepo, 'config', '--unset-all', 'remote.origin.pushurl');
      tryGit(prRemote, 'update-ref', '-d', 'refs/heads/pr-same-repo');
      tryGit(prRepo, 'update-ref', '-d', 'refs/remotes/origin/pr-same-repo');
    }
  } finally {
    for (const created of [wt, wt2]) await archiveWorktree(created.path, { force: true });
  }
});

await test('pr-checkout: fork PR → owner-prefixed branch, no upstream', async () => {
  const wt = await createWorktree({
    repoRoot: prRepo,
    intent: 'pr-checkout',
    pull: verifiedPull(prRepo, { number: 9, headRef: 'dark-mode', baseRef: 'main', forkOwner: 'alice' }),
  });
  try {
    assert.equal(wt.branch, 'alice/dark-mode');
    assert.equal(wt.prHeadSha, prForkHead);
    assert.equal(wt.upstream, null);
    assert.equal(wt.baseRefName, 'main');
    assert.equal(git(wt.path, 'rev-parse', 'HEAD').trim(), prForkHead);
    assert.match(gitFailure(wt.path, 'rev-parse', '@{upstream}'), /no upstream configured/, 'a fork head must not track origin/dark-mode');
    const meta = await readMetadata(wt.path);
    assert.equal(meta.pullNumber, 9);
    assert.equal(meta.pullHeadRef, 'dark-mode');
    assert.equal(meta.pullForkOwner, 'alice');
    assert.equal('upstream' in meta, false);
    assert.equal('autoName' in meta, false);
    // the head landed in the PR's own throwaway ref (named after the anchor)
    assert.equal(git(prRepo, 'for-each-ref', '--format=%(refname)', 'refs/dsh-better-workspaces/pr/').trim(), '');
    // and nothing was synthesized as the BASE repo's origin/dark-mode
    assert.equal(tryGit(prRepo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/dark-mode'), null);
    const pushed = await pushAction(wt.path);
    assert.equal(pushed.ok, false);
    assert.equal(pushed.reasonKey, 'actions.push.prCheckout');
    assert.equal(tryGit(prRemote, 'rev-parse', '--verify', '--quiet', 'refs/heads/alice/dark-mode'), null,
      'direct Push must not publish a fork PR branch into the base origin');
    const secondPr = await createPrAction(wt.path, { title: 'must not publish' });
    assert.equal(secondPr.ok, false);
    assert.equal(secondPr.reasonKey, 'actions.pr.checkout');
    assert.equal(tryGit(prRemote, 'rev-parse', '--verify', '--quiet', 'refs/heads/alice/dark-mode'), null,
      'direct Create PR must not preliminarily publish a fork PR branch into the base origin');
  } finally {
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('pr-checkout: origin is tried first, upstream is the fallback', async () => {
  // this clone's origin is the fork: it has no refs/pull/*, only upstream does
  assert.equal(tryGit(prForkRepo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/pr-same-repo'), null);
  const wt = await createWorktree({
    repoRoot: prForkRepo,
    intent: 'pr-checkout',
    pull: verifiedPull(prRepo, { number: 12, headRef: 'pr-same-repo', baseRef: 'main' }),
  });
  try {
    assert.equal(git(wt.path, 'rev-parse', 'HEAD').trim(), prSameRepoHead, 'the head came from upstream');
    assert.equal(wt.prHeadSha, prSameRepoHead);
    assert.equal(wt.upstream, null, 'a head fetched from upstream never tracks origin');
    assert.equal(wt.baseRefName, 'main');
    assert.match(gitFailure(wt.path, 'rev-parse', '@{upstream}'), /no upstream configured/);
    const meta = await readMetadata(wt.path);
    assert.equal(meta.pullNumber, 12);
    assert.equal(meta.pullHeadRef, 'pr-same-repo');
    assert.equal('upstream' in meta, false);
    assert.equal(tryGit(prForkRepo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/pr-same-repo'), null);
  } finally {
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('pr-checkout refuses a same-number upstream head with the wrong verified SHA', async () => {
  await assert.rejects(
    createWorktree({
      repoRoot: prForkRepo,
      intent: 'pr-checkout',
      pull: { host: 'github.com', owner: 'test-owner', repo: 'test-repo', headSha: 'b'.repeat(40), number: 12, headRef: 'pr-same-repo', baseRef: 'main' },
    }),
    /did not match verified SHA/,
  );
});

await test('pr-checkout: an unseedable tracking ref must not fake an upstream', async () => {
  // hold the loose-ref lock so `git update-ref refs/remotes/origin/<headRef>`
  // fails deterministically: the checkout must still succeed, but it must
  // report NO upstream instead of one that `@{upstream}` cannot resolve
  const lock = join(prRepo, '.git', 'refs', 'remotes', 'origin', 'pr-locked.lock');
  mkdirSync(join(prRepo, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
  writeFileSync(lock, '');
  let wt;
  try {
    wt = await createWorktree({
      repoRoot: prRepo,
      intent: 'pr-checkout',
      pull: verifiedPull(prRepo, { number: 33, headRef: 'pr-locked', baseRef: 'main' }),
    });
  } finally {
    rmSync(lock, { force: true });
  }
  try {
    assert.equal(git(wt.path, 'rev-parse', 'HEAD').trim(), prLockedHead, 'creation is not blocked by the tracking failure');
    assert.equal(wt.prHeadSha, prLockedHead);
    assert.equal(wt.upstream, null);
    const meta = await readMetadata(wt.path);
    assert.equal(meta.pullNumber, 33);
    assert.equal('upstream' in meta, false);
    assert.match(gitFailure(wt.path, 'rev-parse', '@{upstream}'), /no upstream configured/);
  } finally {
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('pr-checkout: guards + tolerant base', async () => {
  // a number the forge does not have: the message names every attempted remote
  // ref AND the reason git gave, not a generic "did not resolve"
  await assert.rejects(
    createWorktree({ repoRoot: prForkRepo, intent: 'pr-checkout', pull: verifiedPull(prForkRepo, { number: 999, headRef: 'nope', baseRef: 'main' }) }),
    (error) => {
      assert.match(error.message, /#999/);
      assert.match(error.message, /origin refs\/pull\/999\/head/);
      assert.match(error.message, /upstream refs\/pull\/999\/head/);
      assert.match(error.message, /couldn't find remote ref refs\/pull\/999\/head/);
      return true;
    },
  );
  // headRef is what names the local branch: it is mandatory
  await assert.rejects(createWorktree({ repoRoot: prRepo, intent: 'pr-checkout', pull: { number: 12 } }), /pull\.headRef/);
  // no remote to fetch a pull request from at all
  await assert.rejects(
    createWorktree({ repoRoot: repo, intent: 'pr-checkout', pull: verifiedPull(repo, { number: 12, headRef: 'pr-same-repo' }) }),
    /no origin\/upstream remote/,
  );
  // a base the forge cannot resolve still yields a worktree (tolerant resolution)
  const wt = await createWorktree({
    repoRoot: prRepo,
    intent: 'pr-checkout',
    pull: verifiedPull(prRepo, { number: 12, headRef: 'pr-same-repo', baseRef: 'no-such-base' }),
  });
  try {
    assert.match(wt.branch, /^pr-same-repo-\d+$/);
    assert.equal(wt.baseRefName, null);
    assert.equal(wt.baseRef, null);
    assert.equal(git(wt.path, 'rev-parse', 'HEAD').trim(), prSameRepoHead);
    const meta = await readMetadata(wt.path);
    assert.equal(meta.baseRefName, null);
    assert.equal(meta.baseRef, null);
  } finally {
    await archiveWorktree(wt.path, { force: true });
  }
});

await test('api: POST /worktrees with pull → pr-checkout', async () => {
  const hub = createGitStateHub({ onChange: () => {} });
  const api = createApi(hub, {
    workspaceRoots: () => [prRepo],
    resolveForgeIdentity: async () => ({ host: 'github.com', owner: 'test-owner', repo: 'test-repo' }),
    resolvePull: async ({ number }) => ({
      ok: true,
      item: {
        kind: 'change_request',
        number,
        headRefName: 'pr-post',
        baseRefName: 'main',
        headOwnerLogin: null,
        headRefOid: prPostHead,
        host: 'github.com',
        owner: 'test-owner',
        repo: 'test-repo',
        fork: false,
      },
    }),
  });
  const server = http.createServer((req, res) => api.route.handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
  try {
    const stale = await fetch(`${base}/worktrees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin },
      body: JSON.stringify({ cwd: prRepo, pull: { host: 'ghe.example.test', owner: 'other', repo: 'other', number: 21, headRef: 'main' } }),
    });
    assert.equal(stale.status, 409, 'a selected PR cannot retarget after the repository identity changes');

    const res = await fetch(`${base}/worktrees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin },
      body: JSON.stringify({ cwd: prRepo, pull: { host: 'github.com', owner: 'test-owner', repo: 'test-repo', number: 21, headRef: 'main', baseRef: 'evil', forkOwner: 'attacker' }, sourceTitle: 'PR 21' }),
    });
    const created = await res.json();
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.branch, 'pr-post');
    assert.equal(created.pullNumber, 21);
    assert.equal(created.prHeadSha, prPostHead);
    assert.equal(created.upstream, null);
    assert.equal(readFileSync(join(created.path, 'post.txt'), 'utf8'), 'from the http route\n');
    const meta = await readMetadata(created.path);
    assert.equal(meta.intent, 'pr-checkout');
    assert.equal(meta.pullNumber, 21);
    assert.equal(meta.pullHeadRef, 'pr-post');
    assert.equal(meta.prHeadSha, prPostHead);
    assert.equal(meta.sourceWorkspaceTitle, 'PR 21');
    await archiveWorktree(created.path, { force: true });
  } finally {
    api.dispose();
    server.close();
    await hub.dispose();
  }
});

await test('creation source guard binds the Host Session identity to cwd', async () => {
  const sessions = {
    list: async () => [{ id: 'session-source-guard', header: { cwd: '/repo/source' } }],
  };
  const guard = createCreationSourceGuard({ get: (name) => name === 'sessions' ? sessions : undefined });
  await guard('session-source-guard', '/repo/source');
  await assert.rejects(guard('session-source-guard', '/repo/rebound'), /no longer owns cwd/);
  await assert.rejects(guard('session-other', '/repo/source'), /no longer owns cwd/);
  const unavailable = createCreationSourceGuard({ get: () => undefined });
  await assert.rejects(unavailable('session-source-guard', '/repo/source'), /unavailable/);
});

await test('production archive guard disables physical deletion without a retiring lease', async () => {
  await assert.rejects(assertWorkspaceArchivable('workspace-visible', '/repo/worktree'), /physical archive is disabled/);
  await assert.rejects(assertWorkspaceArchivable(null, '/repo/unregistered-worktree'), /physical archive is disabled/,
    'unregistered managed worktrees cannot bypass the Session/Agent admission fence');
});

await test('exact Workspace deletion is session-safe, target-only, and retry-idempotent', async () => {
  const target = { id: 'delete-target', path: '/managed/target', sessionIds: ['session-target'] };
  const unrelated = { id: 'delete-unrelated', path: '/managed/unrelated', sessionIds: ['session-unrelated'] };
  const rows = [target, unrelated];
  // DSH 0.2.0 exposes no public archive-set read, so the guard proves only the
  // preconditions it can and then refuses; `archivedSessionIds` is deliberately
  // absent from this registry stub to keep the suite honest about that.
  const registry = {
    list: () => rows,
    async delete(id) {
      const at = rows.findIndex((row) => row.id === id);
      if (at < 0) return false;
      rows.splice(at, 1);
      return true;
    },
  };
  const removeExact = (workspaceId, expectedPath, capturedSessionIds) =>
    deleteWorkspace(registry, workspaceId, expectedPath, capturedSessionIds);
  await assert.rejects(removeExact(target.id, target.path, ['session-target']), /raw durable membership/,
    'captured membership cannot be proven complete, so the exact row is retained');
  await assert.rejects(removeExact(target.id, '/replacement', ['session-target']), /no longer matches/);
  await assert.rejects(removeExact(target.id, target.path, undefined), /without captured durable Session membership/);
  assert.deepEqual(rows, [target, unrelated], 'unrelated Workspace identity and grouping are untouched');
  rows.splice(rows.indexOf(target), 1);
  assert.equal(await removeExact(target.id, target.path, ['session-target']), false,
    'replay after an already-committed registry deletion is a no-op');
});

await test('api creation tx replays one durable Workspace and defers destructive registry deletion', async () => {
  const txRepo = join(scratch, 'creation-tx-repo');
  mkdirSync(txRepo);
  gitInit(txRepo, '-b', 'main');
  git(txRepo, 'config', 'user.email', 'test@dsh.local');
  git(txRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(txRepo, 'base.txt'), 'base\n');
  git(txRepo, 'add', '-A');
  git(txRepo, 'commit', '-m', 'base');
  const unrelatedPath = join(scratch, 'creation-tx-unrelated');
  mkdirSync(unrelatedPath);
  const unrelated = { workspaceId: 'ws-unrelated', path: unrelatedPath, title: 'Unrelated', sessionIds: ['session-unrelated'] };
  const rows = [{ workspaceId: 'ws-tx-main', path: txRepo, title: 'tx main', sessionIds: [] }, unrelated];
  let nextWorkspace = 1;
  const deleted = [];
  const hub = createGitStateHub({ onChange: () => {} });
  const api = createApi(hub, {
    workspaceRoots: () => rows.map((row) => row.path),
    workspaceRows: () => rows,
    worktreeWorkspaces: async () => rows.filter((row) => row.path !== txRepo),
    createWorkspace: async (path, title) => {
      const existing = rows.find((row) => row.path === path);
      if (existing) return existing;
      const row = { workspaceId: `ws-tx-${nextWorkspace++}`, path, title, sessionIds: [] };
      rows.push(row);
      return row;
    },
    deleteWorkspace: async (workspaceId, expectedPath) => {
      const at = rows.findIndex((row) => row.workspaceId === workspaceId && row.path === expectedPath);
      if (at < 0) return false;
      rows.splice(at, 1);
      deleted.push(workspaceId);
      return true;
    },
  });
  const server = http.createServer((req, res) => api.route.handler(req, res));
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const endpoint = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
  const post = (path, body) => fetch(endpoint + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(endpoint).origin },
    body: JSON.stringify(body),
  });
  const request = {
    cwd: txRepo,
    intent: 'branch-off',
    branchName: 'tx-replay',
    slug: 'tx-replay',
    sourceTitle: 'Tx source',
    sourceSessionId: 'session-create-tx-source',
    txId: 'client-create-tx-0001',
  };
  try {
    const firstResponse = await post('/worktrees', request);
    const first = await firstResponse.json();
    assert.equal(firstResponse.status, 201, JSON.stringify(first));
    assert.equal(first.ok, true);
    assert.equal(first.workspaceId, 'ws-tx-1');
    const secondResponse = await post('/worktrees', request);
    const second = await secondResponse.json();
    assert.equal(secondResponse.status, 200, JSON.stringify(second));
    assert.equal(second.replayed, true);
    assert.equal(second.path, first.path);
    assert.equal(second.workspaceId, first.workspaceId);
    assert.equal(rows.filter((row) => row.path === first.path).length, 1);

    const conflictResponse = await post('/worktrees', { ...request, branchName: 'different-request' });
    const conflict = await conflictResponse.json();
    assert.equal(conflictResponse.status, 409, JSON.stringify(conflict));
    assert.equal(conflict.error, 'transaction_conflict');
    /* A launcher that ALREADY created a worktree must not be locked out of that
       repository. The old claim file from the committed transaction stayed
       behind, the client clears its txId on success, and the next attempt's
       fresh txId hit a raw 409 that no retry could ever clear. The claim is a
       lease — a committed receipt settles it — so the same source Session can
       create again. */
    const settledReuseResponse = await post('/worktrees', { ...request, txId: 'client-create-tx-0002' });
    const settledReuse = await settledReuseResponse.json();
    assert.equal(settledReuseResponse.status, 201, JSON.stringify(settledReuse));
    assert.notEqual(settledReuse.path, first.path, 'a settled launcher is not a permanent lock');
    assert.equal(rows.filter((row) => row.path === settledReuse.path).length, 1);
    const claimFile = join(await repoWorktreesRoot(realpathSync(txRepo)),
      `.creation-source-${createHash('sha256').update('session-create-tx-source').digest('hex')}.json`);
    const supersededClaim = JSON.parse(readFileSync(claimFile, 'utf8'));
    assert.equal(supersededClaim.version, 2, 'the superseding claim records its provenance');
    assert.equal(supersededClaim.supersededTxId, 'client-create-tx-0001');
    assert.equal(supersededClaim.txId, 'client-create-tx-0002');

    /* The invariant that remains: two realms cannot mint two worktrees for one
       launcher WHILE its previous transaction can still be in flight. A live
       create journal is that proof. */
    const inFlightSource = 'session-create-tx-inflight';
    const inFlightTx = 'client-create-tx-inflight';
    await claimWorktreeCreationSource(txRepo, inFlightSource, inFlightTx, 'a'.repeat(64));
    await writeFileSync(join(await repoWorktreesRoot(realpathSync(txRepo)), `.pending-${inFlightTx}.json`), JSON.stringify({
      version: 1,
      txId: inFlightTx,
      mainRepoRoot: realpathSync(txRepo),
      ownerPid: process.pid,
      phase: 'prepared',
      path: join(await repoWorktreesRoot(realpathSync(txRepo)), 'never-created'),
      branch: 'never-created',
      expectedOid: 'b'.repeat(40),
      ownsBranch: false,
    }));
    const inFlightResponse = await post('/worktrees', {
      ...request,
      sourceSessionId: inFlightSource,
      txId: 'client-create-tx-0004',
      branchName: 'tx-inflight-refused',
      slug: 'tx-inflight-refused',
    });
    const inFlight = await inFlightResponse.json();
    assert.equal(inFlightResponse.status, 409, JSON.stringify(inFlight));
    assert.equal(inFlight.error, 'transaction_pending', 'an unsettled previous transaction still refuses');
    assert.equal(inFlight.previous.status, 'pending');
    const refusedClaim = JSON.parse(readFileSync(join(await repoWorktreesRoot(realpathSync(txRepo)),
      `.creation-source-${createHash('sha256').update(inFlightSource).digest('hex')}.json`), 'utf8'));
    assert.equal(refusedClaim.txId, inFlightTx, 'a refusal never rewrites the lease it refused');

    const archiveResponse = await post('/action', {
      cwd: first.path,
      name: 'archive',
      params: { force: true, deferWorkspaceDelete: true },
    });
    const archived = await archiveResponse.json();
    assert.equal(archiveResponse.status, 200, JSON.stringify(archived));
    assert.equal(archived.workspaceDeletionDeferred, true);
    assert.equal(deleted.length, 0, 'registry row remains until client has moved/archived sessions');
    assert.ok(rows.some((row) => row.workspaceId === first.workspaceId));
    const pendingResponse = await fetch(`${endpoint}/worktrees/deferred?cwd=${encodeURIComponent(txRepo)}`);
    const pending = await pendingResponse.json();
    assert.equal(pendingResponse.status, 200, JSON.stringify(pending));
    assert.deepEqual(pending.items.map((item) => item.token), [archived.workspaceDeletionToken],
      'a lost response token remains discoverable from the authorized main checkout');

    rows.splice(rows.findIndex((row) => row.workspaceId === first.workspaceId), 1);
    const finalizedResponse = await post('/worktrees/finalize-delete', {
      cwd: txRepo,
      token: archived.workspaceDeletionToken,
    });
    const finalized = await finalizedResponse.json();
    assert.equal(finalizedResponse.status, 200, JSON.stringify(finalized));
    assert.equal(finalized.workspaceAlreadyAbsent, first.workspaceId,
      'retry after registry commit is idempotent and only completes the tombstone');
    assert.deepEqual(deleted, []);
    assert.equal(rows.some((row) => row.workspaceId === first.workspaceId), false);
    assert.equal(rows.find((row) => row.workspaceId === unrelated.workspaceId), unrelated,
      'deleting one managed worktree preserves every unrelated Workspace row and grouping');

    const archivedReplayResponse = await post('/worktrees', request);
    const archivedReplay = await archivedReplayResponse.json();
    assert.equal(archivedReplayResponse.status, 410, JSON.stringify(archivedReplay));
    assert.equal(archivedReplay.error, 'transaction_retired');
    assert.equal(archivedReplay.path, first.path);
    assert.equal(archivedReplay.workspaceId, first.workspaceId);
    assert.equal(existsSync(first.path), false, 'a committed tx never recreates after explicit archive');
    const afterRetiredResponse = await post('/worktrees', {
      ...request,
      txId: 'client-create-tx-0003',
      branchName: 'tx-after-retired',
      slug: 'tx-after-retired',
    });
    const afterRetired = await afterRetiredResponse.json();
    assert.equal(afterRetiredResponse.status, 201, JSON.stringify(afterRetired));
    const afterRetiredArchive = await post('/worktrees/archive', {
      path: afterRetired.path,
      force: true,
      workspaceId: afterRetired.workspaceId,
    });
    assert.equal(afterRetiredArchive.status, 200, JSON.stringify(await afterRetiredArchive.json()));

    const staleSelection = {
      cwd: txRepo,
      sourceTitle: 'Stale selector',
      sourceSessionId: 'session-stale-selector',
      txId: 'client-stale-tx-0001',
      base: 'refs/heads/does-not-exist',
      intent: 'branch-off',
      slug: 'stale-base',
    };
    const staleResponse = await post('/worktrees', staleSelection);
    const stale = await staleResponse.json();
    assert.equal(staleResponse.status, 422, JSON.stringify(stale));
    assert.equal(stale.txState, 'absent', 'post-claim failures prove absence and release source admission');
    const rotatedResponse = await post('/worktrees', {
      ...staleSelection,
      txId: 'client-stale-tx-0002',
      base: 'main',
      slug: 'valid-base',
    });
    const rotated = await rotatedResponse.json();
    assert.equal(rotatedResponse.status, 201, JSON.stringify(rotated));
    const rotatedArchive = await post('/worktrees/archive', {
      path: rotated.path,
      force: true,
      workspaceId: rotated.workspaceId,
    });
    assert.equal(rotatedArchive.status, 200, JSON.stringify(await rotatedArchive.json()));
  } finally {
    // The hand-written in-flight journal is a fixture, not a transaction: the
    // abandoned sweep walks every managed root and would report it forever.
    rmSync(join(await repoWorktreesRoot(realpathSync(txRepo)), '.pending-client-create-tx-inflight.json'), { force: true });
    await releaseWorktreeCreationSource(txRepo, 'session-create-tx-inflight', 'client-create-tx-inflight', 'a'.repeat(64));
    await api.dispose();
    await new Promise((resolveClose) => server.close(resolveClose));
    await hub.dispose();
  }
});

await test('creation source claim is a per-launcher lease, not a permanent lock', async () => {
  const leaseRepo = join(scratch, 'claim-lease-repo');
  mkdirSync(leaseRepo);
  gitInit(leaseRepo, '-b', 'main');
  git(leaseRepo, 'config', 'user.email', 'test@dsh.local');
  git(leaseRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(leaseRepo, 'base.txt'), 'base\n');
  git(leaseRepo, 'add', '-A');
  git(leaseRepo, 'commit', '-m', 'base');
  const leaseRoot = await repoWorktreesRoot(leaseRepo);
  const source = 'session-lease-source-0001';
  const claimFile = join(leaseRoot, `.creation-source-${createHash('sha256').update(source).digest('hex')}.json`);
  const fingerprint = 'c'.repeat(64);

  const first = await claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000001', fingerprint);
  assert.equal(first.version, 1);
  const idempotent = await claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000001', fingerprint);
  assert.equal(idempotent.txId, 'lease-tx-000000000001', 'the same transaction stays idempotent');
  await assert.rejects(
    claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000001', 'd'.repeat(64)),
    (error) => error.code === 'WORKTREE_SOURCE_CONFLICT',
    'one transaction id may never describe two different requests');

  // An attempt that left neither receipt nor create journal behind proved it
  // never committed: it must not fence its launcher forever.
  const stale = await claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000002', fingerprint);
  assert.equal(stale.version, 2);
  assert.equal(stale.supersededTxId, 'lease-tx-000000000001');
  assert.equal(JSON.parse(readFileSync(claimFile, 'utf8')).txId, 'lease-tx-000000000002');

  // A live create journal IS the proof that the previous transaction can still
  // be in flight — the one refusal that survives.
  const pendingFile = join(leaseRoot, '.pending-lease-tx-000000000002.json');
  writeFileSync(pendingFile, JSON.stringify({ version: 1, txId: 'lease-tx-000000000002', ownerPid: process.pid }));
  await assert.rejects(
    claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000003', fingerprint),
    (error) => error.code === 'WORKTREE_TX_PENDING' && error.previous?.status === 'pending');
  writeFileSync(pendingFile, JSON.stringify({ version: 1, txId: 'lease-tx-000000000002', ownerPid: 0 }));
  await assert.rejects(
    claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000003', fingerprint),
    (error) => error.code === 'WORKTREE_SOURCE_CONFLICT' && error.previous?.status === 'stale');
  assert.equal(JSON.parse(readFileSync(claimFile, 'utf8')).txId, 'lease-tx-000000000002',
    'a refusal never rewrites the lease it refused');

  // A committed receipt settles the lease: the 409 that used to outlive every
  // retry because nothing ever released that claim.
  rmSync(pendingFile, { force: true });
  await commitWorktreeCreationReceipt(leaseRepo, 'lease-tx-000000000002', fingerprint, {
    path: join(leaseRoot, 'lease-worktree'), branch: 'lease-branch', workspaceId: 'ws-lease',
  });
  const afterCommit = await claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000004', fingerprint);
  assert.equal(afterCommit.txId, 'lease-tx-000000000004');
  assert.equal(afterCommit.supersededTxId, 'lease-tx-000000000002');

  // An unreadable claim cannot be proven settled; refusing is the only exit
  // that cannot mint a second worktree for one launcher.
  writeFileSync(claimFile, '{not json');
  await assert.rejects(
    claimWorktreeCreationSource(leaseRepo, source, 'lease-tx-000000000005', fingerprint),
    (error) => error.code === 'WORKTREE_SOURCE_CONFLICT');
  rmSync(claimFile, { force: true });
});

await test('a committed receipt stays replayable after its checkout switches branch', async () => {
  const driftRepo = join(scratch, 'receipt-branch-drift-repo');
  mkdirSync(driftRepo);
  gitInit(driftRepo, '-b', 'main');
  git(driftRepo, 'config', 'user.email', 'test@dsh.local');
  git(driftRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(driftRepo, 'base.txt'), 'base\n');
  git(driftRepo, 'add', '-A');
  git(driftRepo, 'commit', '-m', 'base');

  const txId = 'receipt-drift-tx-0001';
  const fingerprint = 'e'.repeat(64);
  let created = null;
  try {
    created = await createWorktree({
      repoRoot: driftRepo,
      intent: 'branch-off',
      branchName: 'drift-original',
      slug: 'drift-original',
      creationTxId: txId,
      creationFingerprint: fingerprint,
    });
    await commitWorktreeCreationReceipt(driftRepo, txId, fingerprint, {
      path: created.path,
      branch: created.branch,
      workspaceId: 'ws-receipt-drift',
    });
    const committed = await findWorktreeCreation(driftRepo, txId, fingerprint);
    assert.equal(committed.status, 'committed', 'a finished creation replays before anything else happens');
    const hub = createGitStateHub({ emit: () => {} });
    try {
      const before = await hub.snapshotFor(created.path, { fresh: true });
      assert.equal(before.managed, true);

      /* Work inside the checkout is free to rename or switch its branch — that
         is what a Session does there. The receipt plus the worktree's own
         creation metadata still prove WHICH transaction created this checkout, so
         a moved branch is not "the target was replaced": reporting conflict here
         answered 409 to every replay of that txId forever, and the client's
         convergence rule resubmits the same txId on every Create, so the
         launcher could never create anything again — not even under a new branch
         name. */
      git(created.path, 'checkout', '-b', 'drift-continued');
      const drifted = await findWorktreeCreation(driftRepo, txId, fingerprint);
      assert.equal(drifted.status, 'committed', 'a branch switched inside the checkout keeps its receipt replayable');
      assert.equal(drifted.result.path, created.path);
      assert.equal(drifted.result.branch, 'drift-continued',
        'the replay answers for the checkout as it is now: a Workspace title is built from this field');
      assert.equal(git(created.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'drift-continued',
        'the fixture really did move the branch');

      /* Drift is a normal state, so nothing else may call the checkout unknown:
         the snapshot flag the action ladder reads, the worktree list the sidebar
         reads, and archive itself. Only a decision that needs exact evidence —
         crashed-journal recovery, a creation's own post-condition — still asks
         for a matching branch. */
      const after = await hub.snapshotFor(created.path, { fresh: true });
      assert.equal(after.managed, true, 'a drifted checkout is still a managed worktree in the snapshot');
      assert.equal(after.branch, 'drift-continued');
      const archiveGuard = buildActionLadder(after).find((entry) => entry.id === 'archive');
      assert.equal(archiveGuard.disabled, false, 'Archive stays available, so the product can clean it up');
      const listed = (await listManagedWorktrees(driftRepo)).items.find((item) => item.path === created.path);
      assert.equal(listed?.managed, true, 'and the sidebar keeps its branch identity');
      const strict = await validateManagedWorktree(created.path, { expectedMainRoot: driftRepo });
      assert.equal(strict.ok, false);
      assert.equal(strict.reason, 'metadata-git-branch-mismatch', 'the exact form still reports the drift');
      const identity = await validateManagedCheckout(created.path, { expectedMainRoot: driftRepo });
      assert.equal(identity.ok, true);
      assert.equal(identity.actualBranch, 'drift-continued');
      const archived = await archiveWorktree(created.path, { force: true });
      assert.equal(archived.ok, true, 'and the drifted checkout archives under the branch it is on');
      assert.equal(existsSync(created.path), false);
    } finally {
      await hub.dispose();
    }

    /* The fingerprint is still the identity proof: one txId may never describe a
       second request. */
    const other = await findWorktreeCreation(driftRepo, txId, 'f'.repeat(64));
    assert.equal(other.status, 'conflict');
    assert.equal(other.reason, 'transaction-receipt-mismatch');
  } finally {
    // The abandoned sweep walks every managed root: a fixture left switched onto
    // another branch would be reported by the next test as a leak.
    if (created) await archiveWorktree(created.path, { force: true }).catch(() => {});
  }
});

await test('a drifted checkout keeps its managed identity without a receipt', async () => {
  const scanRepo = join(scratch, 'drifted-identity-repo');
  mkdirSync(scanRepo);
  gitInit(scanRepo, '-b', 'main');
  git(scanRepo, 'config', 'user.email', 'test@dsh.local');
  git(scanRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(scanRepo, 'base.txt'), 'base\n');
  git(scanRepo, 'add', '-A');
  git(scanRepo, 'commit', '-m', 'base');

  const txId = 'drifted-identity-tx-0001';
  const fingerprint = 'd'.repeat(64);
  let created = null;
  try {
    // Deliberately NO receipt on disk: the resolver still has to recognise its
    // own creation by scanning the checkouts' creationTxId metadata. Asked
    // strictly, that scan skipped the drifted checkout and answered `absent` for
    // a creation that succeeded — which lets a replay create a second worktree,
    // the one outcome the resolver exists to prevent.
    created = await createWorktree({
      repoRoot: scanRepo,
      intent: 'branch-off',
      branchName: 'drifted-original',
      slug: 'drifted-original',
      creationTxId: txId,
      creationFingerprint: fingerprint,
    });
    git(created.path, 'checkout', '-b', 'drifted-later');
    const found = await findWorktreeCreation(scanRepo, txId, fingerprint);
    assert.equal(found.status, 'committed', 'a receipt-less creation is found by its txId after the branch moved');
    assert.equal(found.result.path, created.path);
    assert.equal(found.result.branch, 'drifted-later');
    assert.equal((await readMetadata(created.path)).branch, 'drifted-original',
      'the fixture really did move the branch away from the recorded one');

    // The same checkout must still authorize as OUR managed worktree: a strict
    // answer classified it `linked-worktree`, which also made /detect say
    // unmanaged and switched off the title self-heal and the task diff.
    const authorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [scanRepo] });
    const auth = await authorizer.authorize(created.path, { fresh: true });
    assert.equal(auth.ok, true, 'a drifted checkout is still authorized');
    assert.equal(auth.kind, 'managed-worktree', 'and as this plugin\'s worktree, not a bare linked one');
    assert.equal(auth.gitBoundary, 'root');
  } finally {
    if (created) await archiveWorktree(created.path, { force: true }).catch(() => {});
  }
});

await test('api creation adopts a managed root that predates the owner record', async () => {
  const legacyRepo = join(scratch, 'legacy-root-repo');
  mkdirSync(legacyRepo);
  gitInit(legacyRepo, '-b', 'main');
  git(legacyRepo, 'config', 'user.email', 'test@dsh.local');
  git(legacyRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(legacyRepo, 'base.txt'), 'base\n');
  git(legacyRepo, 'add', '-A');
  git(legacyRepo, 'commit', '-m', 'base');
  // A root that exists without an owner record is exactly the state every
  // repository managed before that record was introduced is left in; the
  // transaction pre-check must adopt it instead of reporting it as replaced.
  const legacyRoot = await repoWorktreesRoot(legacyRepo);
  mkdirSync(legacyRoot, { recursive: true });
  const ownerFile = join(legacyRoot, '.repo-owner.json');
  assert.equal(existsSync(ownerFile), false, 'the fixture starts as a legacy root');
  const rows = [{ workspaceId: 'ws-legacy-main', path: legacyRepo, title: 'legacy main', sessionIds: [] }];
  const hub = createGitStateHub({ onChange: () => {} });
  const api = createApi(hub, {
    workspaceRoots: () => rows.map((row) => row.path),
    workspaceRows: () => rows,
    worktreeWorkspaces: async () => rows.filter((row) => row.path !== legacyRepo),
    createWorkspace: async (path, title) => {
      const row = { workspaceId: `ws-legacy-${rows.length}`, path, title, sessionIds: [] };
      rows.push(row);
      return row;
    },
    deleteWorkspace: async () => true,
  });
  const server = http.createServer((req, res) => api.route.handler(req, res));
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const endpoint = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
  const post = (path, body) => fetch(endpoint + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(endpoint).origin },
    body: JSON.stringify(body),
  });
  try {
    const response = await post('/worktrees', {
      cwd: legacyRepo,
      intent: 'branch-off',
      branchName: 'legacy-adopted',
      slug: 'legacy-adopted',
      sourceTitle: 'Legacy source',
      sourceSessionId: 'session-legacy-root-source',
      txId: 'client-legacy-root-0001',
    });
    const created = await response.json();
    assert.equal(response.status, 201, JSON.stringify(created));
    assert.equal(created.ok, true);
    assert.equal(existsSync(ownerFile), true, 'adoption writes the owner record');
    const record = JSON.parse(readFileSync(ownerFile, 'utf8'));
    const identity = statSync(realpathSync(legacyRepo));
    assert.deepEqual(
      { version: record.version, mainRepoRoot: record.mainRepoRoot, dev: record.dev, ino: record.ino },
      { version: 1, mainRepoRoot: realpathSync(legacyRepo), dev: String(identity.dev), ino: String(identity.ino) },
    );
    const replayResponse = await post('/worktrees', {
      cwd: legacyRepo,
      intent: 'branch-off',
      branchName: 'legacy-adopted',
      slug: 'legacy-adopted',
      sourceTitle: 'Legacy source',
      sourceSessionId: 'session-legacy-root-source',
      txId: 'client-legacy-root-0001',
    });
    const replay = await replayResponse.json();
    assert.equal(replayResponse.status, 200, JSON.stringify(replay));
    assert.equal(replay.replayed, true, 'the adopted root still replays one committed transaction');
    const archiveResponse = await post('/worktrees/archive', {
      path: created.path,
      force: true,
      workspaceId: created.workspaceId,
    });
    assert.equal(archiveResponse.status, 200, JSON.stringify(await archiveResponse.json()));
  } finally {
    await api.dispose();
    await new Promise((resolveClose) => server.close(resolveClose));
    await hub.dispose();
  }
});

await test('api serializes same-repo worktree creation and actions', async () => {
  const parallelRepo = join(scratch, 'parallel-api-repo');
  mkdirSync(parallelRepo);
  gitInit(parallelRepo, '-b', 'main');
  git(parallelRepo, 'config', 'user.email', 'test@dsh.local');
  git(parallelRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(parallelRepo, 'tracked.txt'), 'one\n');
  git(parallelRepo, 'add', '-A');
  git(parallelRepo, 'commit', '-m', 'initial');
  const hub = createGitStateHub({ onChange: () => {} });
  const registered = [];
  const deleted = [];
  let observeMutation = null;
  let observeRequest = null;
  const observedMutations = {
    acquire(key, options) {
      observeMutation?.(key);
      return hostMutationCoordinator.acquire(key, options);
    },
    run(key, task, options) {
      observeMutation?.(key);
      return hostMutationCoordinator.run(key, task, options);
    },
  };
  const api = createApi(hub, {
    workspaceRoots: () => [parallelRepo, ...registered.map((workspace) => workspace.path)],
    worktreeWorkspaces: async () => registered,
    deleteWorkspace: async (workspaceId) => { deleted.push(workspaceId); return true; },
    mutations: observedMutations,
    onRequestStart: (sub) => observeRequest?.(sub),
  });
  const server = http.createServer((req, res) => api.route.handler(req, res));
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const endpoint = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
  const post = (path, body) => fetch(endpoint + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(endpoint).origin },
    body: JSON.stringify(body),
  });
  const created = [];
  try {
    const responses = await Promise.all([0, 1].map(() => post('/worktrees', {
      cwd: parallelRepo,
      intent: 'branch-off',
      branchName: 'parallel-task',
      slug: 'parallel-task',
    })));
    assert.deepEqual(responses.map((response) => response.status), [201, 201]);
    created.push(...await Promise.all(responses.map((response) => response.json())));
    assert.equal(new Set(created.map((item) => item.path)).size, 2);
    assert.equal(new Set(created.map((item) => item.branch)).size, 2);
    for (const item of created) assert.equal((await validateManagedWorktree(item.path)).ok, true);

    writeFileSync(join(parallelRepo, 'tracked.txt'), 'two\n');
    const before = Number(git(parallelRepo, 'rev-list', '--count', 'HEAD').trim());
    const commits = await Promise.all([0, 1].map(() => post('/action', {
      cwd: parallelRepo,
      name: 'commit',
      params: { message: 'parallel commit' },
    })));
    assert.deepEqual(commits.map((response) => response.status).sort(), [200, 409]);
    assert.equal(Number(git(parallelRepo, 'rev-list', '--count', 'HEAD').trim()), before + 1);

    git(created[0].path, 'branch', '-m', 'parallel-task-renamed-manually');
    registered.push({ workspaceId: 'registered-created-1', path: created[0].path });
    const repoKey = `git:${parallelRepo}`;
    const releaseRepo = await hostMutationCoordinator.acquire(repoKey);
    let markArchiveQueued;
    const archiveQueued = new Promise((resolveQueued) => { markArchiveQueued = resolveQueued; });
    observeMutation = (key) => {
      if (key === repoKey) markArchiveQueued();
    };
    const archivedRequest = post('/worktrees/archive', { path: created[0].path, force: true });
    let archiveTimeout;
    await Promise.race([
      archiveQueued,
      new Promise((_, reject) => { archiveTimeout = setTimeout(() => reject(new Error('archive did not reach mutation gate')), GATE_WAIT_MS); }),
    ]);
    clearTimeout(archiveTimeout);
    observeMutation = null;
    assert.equal(existsSync(created[0].path), true);
    releaseRepo();
    const archivedResponse = await archivedRequest;
    assert.equal(archivedResponse.status, 200);
    const archived = await archivedResponse.json();
    assert.equal(archived.workspaceDeleted, 'registered-created-1');
    assert.deepEqual(deleted, ['registered-created-1']);

    const releaseForDispose = await hostMutationCoordinator.acquire(repoKey);
    let markDisposeQueued;
    const disposeQueued = new Promise((resolveQueued) => { markDisposeQueued = resolveQueued; });
    observeMutation = (key) => {
      if (key === repoKey) markDisposeQueued();
    };
    const cancelledArchive = post('/worktrees/archive', { path: created[1].path, force: true });
    let disposeTimeout;
    await Promise.race([
      disposeQueued,
      new Promise((_, reject) => { disposeTimeout = setTimeout(() => reject(new Error('dispose archive did not reach mutation gate')), GATE_WAIT_MS); }),
    ]);
    clearTimeout(disposeTimeout);
    observeMutation = null;
    const largeImage = join(created[1].path, 'paused.png');
    writeFileSync(largeImage, Buffer.alloc(16 * 1024 * 1024, 1));
    let pausedResponse;
    const pausedRaw = new Promise((resolvePaused) => {
      const request = http.get(`${endpoint}/raw?cwd=${encodeURIComponent(created[1].path)}&path=paused.png`, (response) => {
        response.pause();
        pausedResponse = response;
        resolvePaused();
      });
      request.on('error', () => resolvePaused());
    });
    await pausedRaw;

    let markSlowTracked;
    const slowTracked = new Promise((resolveTracked) => { markSlowTracked = resolveTracked; });
    observeRequest = (sub) => {
      if (sub === '/snapshots') markSlowTracked();
    };
    const slowRequest = http.request(`${endpoint}/snapshots`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: new URL(endpoint).origin,
        'Content-Length': '1',
      },
    });
    slowRequest.on('error', () => {});
    slowRequest.flushHeaders();
    await slowTracked;
    observeRequest = null;
    const disposeStarted = Date.now();
    const disposedApi = api.dispose();
    const cancelledResponse = await cancelledArchive;
    await disposedApi;
    assert.ok(Date.now() - disposeStarted < 1000, 'dispose drains stalled request bodies and raw streams promptly');
    pausedResponse?.destroy();
    slowRequest.destroy();
    releaseForDispose();
    assert.equal(cancelledResponse.status, 499);
    assert.equal(existsSync(created[1].path), true, 'dispose cancels a queued destructive mutation');

    const deletionJournal = await prepareWorkspaceDeletion(parallelRepo, created[1].path, 'crash-window-workspace');
    assert.equal((await archiveWorktree(created[1].path, { force: true })).ok, true);
    assert.deepEqual(
      (await pendingWorkspaceDeletions(parallelRepo)).ready.map((entry) => entry.workspaceId),
      ['crash-window-workspace'],
    );
    const { createCleanup } = await import('../packages/core/lib/cleanup.js');
    const replayedDeletes = [];
    const recoveryCleanup = createCleanup({
      get(name) {
        if (name === 'sessions') return { list: async () => [] };
        if (name === 'workspaceRegistry') {
          return {
            list: () => [{ workspaceId: 'crash-window-workspace', path: created[1].path }],
            delete: async (workspaceId) => { replayedDeletes.push(workspaceId); return true; },
          };
        }
        return undefined;
      },
    });
    const replay = await recoveryCleanup({ cwd: parallelRepo, dryRun: false });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.deepEqual(replayedDeletes, ['crash-window-workspace']);
    assert.deepEqual((await pendingWorkspaceDeletions(parallelRepo)).ready, []);
    await completeWorkspaceDeletion(deletionJournal).catch(() => {});
  } finally {
    for (const item of created) await archiveWorktree(item.path, { force: true });
    await api.dispose();
    await new Promise((resolveClose) => server.close(resolveClose));
    await hub.dispose();
  }
});

/* ---------------- HTTP layer ---------------- */
await test('api routes over real HTTP', async () => {
  const hub = createGitStateHub({ onChange: () => {} });
  let exchangeRace = null;
  // `workspaceRoots` is called from inside `authorize()`, i.e. inside whatever
  // lane class the route chose. Recording here is how the two `/snapshots`
  // shapes are proved to classify their authorizations differently.
  const authorizedRootCalls = [];
  const api = createApi(hub, {
    workspaceRoots: () => {
      authorizedRootCalls.push(currentGitLane());
      return [repo, scratch];
    },
    worktreeWorkspaces: async () => [{ workspaceId: 'ws-provider-x', path: '/tmp/provider-x' }],
    beforeFileExchange: async (target) => exchangeRace?.(target),
  });
  const server = http.createServer((req, res) => api.route.handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
  try {
    const get = async (path) => (await fetch(base + path)).json();
    const post = async (path, body) =>
      (await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin },
        body: JSON.stringify(body),
      })).json();

    // 400 shapes must carry `message` so the client never shows a generic fallback
    const bad = await post('/worktrees', {});
    assert.equal(bad.ok, false);
    assert.equal(bad.message, 'cwd required');

    const detect = await get(`/detect?path=${encodeURIComponent(repo)}`);
    assert.equal(detect.ok, true);
    assert.equal(detect.isGit, true);
    assert.equal(detect.defaultBranch, 'main');

    const branches = await get(`/branches?cwd=${encodeURIComponent(wt1.path)}`);
    assert.equal(branches.current, 'feature-x');
    assert.ok(branches.branches.length >= 3);

    // worktree-workspaces echoes the provider
    const wws = await get('/worktree-workspaces');
    assert.equal(wws.ok, true);
    assert.deepEqual(wws.items, [{ workspaceId: 'ws-provider-x', path: '/tmp/provider-x' }]);

    // task mode requires managed-worktree metadata
    const taskPlain = await get(`/diff?cwd=${encodeURIComponent(repo)}&mode=task`);
    assert.equal(taskPlain.ok, false);
    assert.equal(taskPlain.error, 'task-base-missing');
    const taskWt = await get(`/diff?cwd=${encodeURIComponent(wt1.path)}&mode=task`);
    assert.equal(taskWt.ok, true);
    assert.ok(taskWt.refs.label.startsWith('task:'));

    // POST /file: CAS write with guards
    const editable = join(repo, 'editable.txt');
    writeFileSync(editable, 'one\n');
    const baseSha = createHash('sha1').update(Buffer.from('one\n')).digest('hex');
    const casConflict = await post('/file', { cwd: repo, path: 'editable.txt', content: 'two\n', baseSha1: '0000000000000000000000000000000000000000' });
    assert.equal(casConflict.ok, false);
    assert.equal(casConflict.error, 'conflict');
    assert.equal(readFileSync(editable, 'utf8'), 'one\n', 'conflict must not write');
    const writeOk = await post('/file', { cwd: repo, path: 'editable.txt', content: 'two\n', baseSha1: baseSha });
    if (writeOk.ok) {
      assert.equal(readFileSync(editable, 'utf8'), 'two\n');
      // The external writer below is injected through `beforeFileExchange`, which
      // only exists on the Linux RENAME_EXCHANGE path (ADR 0013). On the path
      // model there is no exchange step to race, so the CAS save simply wins and
      // the probe would assert a platform the implementation does not claim.
      if (isFileExchangeSupported()) {
        exchangeRace = () => writeFileSync(editable, 'external-race\n');
        let racedSave;
        try {
          racedSave = await post('/file', {
            cwd: repo,
            path: 'editable.txt',
            content: 'must-not-win\n',
            baseSha1: createHash('sha1').update(Buffer.from('two\n')).digest('hex'),
          });
        } finally {
          exchangeRace = null;
        }
        assert.equal(racedSave.ok, false);
        assert.equal(racedSave.error, 'conflict');
        assert.equal(racedSave.message, 'file changed on disk during save');
        assert.equal('recovery' in racedSave, false, 'owned temporary file was removed before the conflict response');
        assert.equal(readFileSync(editable, 'utf8'), 'external-race\n', 'the concurrent writer remains authoritative');
        assert.equal(readdirSync(repo).some((name) => name.startsWith('.bw-') && name.endsWith('.tmp')), false);
      }
    } else {
      assert.match(String(writeOk.error || writeOk.message || JSON.stringify(writeOk)), /atomic file exchange unavailable/);
      assert.equal(readFileSync(editable, 'utf8'), 'one\n', 'an unavailable exchange primitive fails closed');
      assert.equal(readdirSync(repo).some((name) => name.startsWith('.bw-') && name.endsWith('.tmp')), false,
        'a failed exchange removes its owned temporary file');
    }
    const writeEscape = await post('/file', { cwd: repo, path: '../escape.txt', content: 'x' });
    assert.equal(writeEscape.ok, false);
    assert.equal(writeEscape.error, 'path escapes workspace');
    const writeMissing = await post('/file', { cwd: repo, path: 'definitely-missing.txt', content: 'x' });
    assert.equal(writeMissing.ok, false);
    assert.equal(writeMissing.error, 'existing file required');
    const writeBinary = await post('/file', { cwd: repo, path: 'editable.txt', content: 'a\u0000b' });
    assert.equal(writeBinary.ok, false);
    assert.equal(writeBinary.error, 'binary content rejected');
    rmSync(editable, { force: true });

    // GET /file text carries sha1 for the editor CAS
    const shaFile = join(repo, 'sha-probe.txt');
    writeFileSync(shaFile, 'probe\n');
    const fileGet = await get(`/file?cwd=${encodeURIComponent(repo)}&path=sha-probe.txt`);
    assert.equal(fileGet.kind, 'text');
    assert.equal(fileGet.sha1, createHash('sha1').update(Buffer.from('probe\n')).digest('hex'));
    rmSync(shaFile, { force: true });

    const wts = await get(`/worktrees?cwd=${encodeURIComponent(wt1.path)}`);
    assert.ok(wts.items.some((i) => i.path === wt1.path && i.managed));

    const snap = await get(`/snapshot?cwd=${encodeURIComponent(wt1.path)}`);
    assert.equal(snap.snapshot.branch, 'feature-x');

    authorizedRootCalls.length = 0;
    const batch = await post('/snapshots', { cwds: [wt1.path, repo, scratch] });
    assert.ok(authorizedRootCalls.length > 0, 'the batch authorized its selectors');
    assert.deepEqual(authorizedRootCalls, authorizedRootCalls.map(() => 'background'),
      'the never-wait batch authorizes in the background lane, so a click cannot queue behind it');
    // Everything not computed yet is *named* rather than awaited: the batch
    // answers without waiting for a compute (ADR 0018).
    const pendingSet = new Set(batch.pending);
    assert.equal(pendingSet.has(wt1.path), false, 'a warmed cwd is never reported pending');
    for (const cwd of [repo, scratch]) {
      assert.ok(batch.byCwd[cwd] || pendingSet.has(cwd), `${cwd} is answered or explicitly pending`);
    }
    // `fresh` is the explicit "wait for it" shape, and it still answers a non-git
    // workspace with isGit:false rather than pending.
    authorizedRootCalls.length = 0;
    const awaited = await post('/snapshots', { cwds: [repo, scratch], fresh: true });
    assert.equal(awaited.byCwd[repo].isGit, true);
    assert.equal(awaited.byCwd[scratch].isGit, false);
    assert.deepEqual(awaited.pending, [], 'a fresh batch has nothing pending');
    assert.deepEqual(authorizedRootCalls, authorizedRootCalls.map(() => 'foreground'),
      'the awaited refresh authorizes in the foreground lane');

    writeFileSync(join(wt1.path, 'http.txt'), 'via http\n');
    const diff = await get(`/diff?cwd=${encodeURIComponent(wt1.path)}&mode=uncommitted`);
    assert.ok(diff.files.some((f) => f.path === 'http.txt' && f.status === 'added'));

    const commits = await get(`/commits?cwd=${encodeURIComponent(wt1.path)}`);
    assert.equal(commits.commits.length, 1);
    assert.equal(commits.commits[0].subject, 'wip: gamma + new');
    assert.equal(commits.commits[0].unpushed, true); // no remote → unpushed
    const missingCommits = await get(`/commits?cwd=${encodeURIComponent(wt1.path)}&base=refs%2Fheads%2Fdefinitely-missing`);
    assert.equal(missingCommits.ok, false);
    assert.equal(missingCommits.error, 'invalid base revision');

    const actions = await get(`/actions?cwd=${encodeURIComponent(wt1.path)}`);
    assert.ok(actions.ladder.some((e) => e.id === 'commit' && !e.disabled));

    const acted = await post('/action', { cwd: wt1.path, name: 'commit', params: { message: 'http commit' } });
    assert.equal(acted.ok, true, JSON.stringify(acted));

    const file = await get(`/file?cwd=${encodeURIComponent(wt1.path)}&path=a.txt`);
    assert.equal(file.kind, 'text');
    assert.match(file.content, /gamma/);

    const escape = await get(`/file?cwd=${encodeURIComponent(wt1.path)}&path=../../etc/passwd`);
    assert.equal(escape.ok, false);

    // SSE: first payload contains the connected comment
    const controller = new AbortController();
    const events = await fetch(`${base}/events`, { signal: controller.signal });
    assert.equal(events.headers.get('content-type').includes('text/event-stream'), true);
    const reader = events.body.getReader();
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /:connected/);
    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    api.dispose();
    server.close();
    await hub.dispose();
  }
});

/* ---------------- forge: the gh CLI, /pulls + /pull ---------------- */

const forgeIdentity = { host: 'github.com', owner: 'acme', repo: 'widget' };

// A Windows-hostable fake `gh` would have to be a real executable: this fixture
// is a `#!/bin/sh` script found through a `:`-separated PATH, which Windows
// neither executes nor searches. Without it the *real* `gh` runs, reaches
// github.com over the network and answers `authState: 'error'` — which is how
// five cases spent the whole suite's wall-clock time before this guard existed.
// They therefore run on POSIX only; the CLI-missing case still runs everywhere.
const FAKE_GH_POSIX_ONLY = process.platform === 'win32'
  ? 'fake gh is a #!/bin/sh script found through a `:`-separated PATH; Windows would run the real gh and hit the network'
  : null;

// `lib/forge.js` shells out to the real `gh`, so the CLI itself is the fixture:
// a fake executable EARLY in PATH whose JSON mirrors `gh --json` exactly
// (label objects included, so the flattening is provable). Every call is
// logged as "<cwd>\t<args>" so the tests can show what the host layer passed.
const fakeGHDir = join(scratch, 'fake-gh');
const fakeGHLog = join(fakeGHDir, 'gh.log');
const fakeGH = String.raw`#!/bin/sh
printf '%s\t%s\n' "$(pwd)" "$*" >> "$FAKE_GH_DIR/gh.log"

case "$1" in
  --version)
    echo "gh version 9.9.9-fake (dsh test)"
    exit 0
    ;;
esac

# the unauthenticated fixture: gh exists, but every command (auth status
# included) fails the way an expired login does
if [ "$FAKE_GH_UNAUTH" = "1" ]; then
  echo "gh: To get started with GitHub CLI, please run: gh auth login" >&2
  exit 1
fi

# the disabled-issues fixture: the PR list works, the issue list answers
# exactly the way a repository with its issue tracker turned off does
if [ "$FAKE_GH_ISSUES_DISABLED" = "1" ] && [ "$1 $2" = "issue list" ]; then
  echo "the 'acme/widget' repository has disabled issues" >&2
  exit 1
fi

# an issue-side transport failure — NOT the disabled-issues shape, so the
# merged listing must stay partial and name the issue side
if [ "$FAKE_GH_ISSUES_FAIL" = "1" ] && [ "$1 $2" = "issue list" ]; then
  echo "gh: connection reset by peer" >&2
  exit 1
fi

if [ "$FAKE_GH_PULLS_FAIL" = "1" ] && [ "$1 $2" = "pr list" ]; then
  echo "gh: connection reset by peer" >&2
  exit 1
fi

# slow PR lookups: proves the git half of a snapshot is not held back by the
# forge round trip (ADR 0018, amendment 2)
if [ "$FAKE_GH_SLOW_PR" = "1" ] && [ "$1 $2" = "api --hostname" ]; then
  sleep 0.4
fi

case "$1 $2" in
  "auth status")
    echo "github.com"
    echo "  Logged in to github.com account dsh-tester (oauth_token)"
    exit 0
    ;;
  "pr list")
    cat <<'JSON'
[
  {
    "number": 12,
    "title": "Fix the flaky login test",
    "url": "https://github.com/acme/widget/pull/12",
    "state": "OPEN",
    "body": "Closes #31",
    "labels": [{"name": "bug"}, {"name": "ready"}],
    "baseRefName": "main",
    "headRefName": "fix-login",
    "headRepositoryOwner": {"login": "acme"},
    "isCrossRepository": false,
    "updatedAt": "2024-05-02T10:00:00Z"
  },
  {
    "number": 9,
    "title": "Add dark mode",
    "url": "https://github.com/acme/widget/pull/9",
    "state": "MERGED",
    "body": "opened from a fork",
    "labels": [{"name": "ui"}],
    "baseRefName": "main",
    "headRefName": "dark-mode",
    "headRepositoryOwner": {"login": "alice-dev"},
    "isCrossRepository": true,
    "updatedAt": "2024-05-01T09:00:00Z"
  },
  {
    "number": 5,
    "title": "Refactor the parser",
    "url": "https://github.com/acme/widget/pull/5",
    "state": "CLOSED",
    "body": null,
    "labels": ["legacy-string"],
    "baseRefName": "develop",
    "headRefName": "parser",
    "headRepositoryOwner": {"login": "acme"},
    "isCrossRepository": false,
    "updatedAt": "2024-04-20T08:00:00Z"
  }
]
JSON
    exit 0
    ;;
  "api --hostname")
    host="$3"
    number=12
    [ "$host" = "ghe.example.test" ] && number=77
    printf '{"data":{"repository":{"pullRequests":{"nodes":[{"number":%s,"url":"https://%s/acme/widget/pull/%s","title":"status","state":"OPEN","isDraft":false,"baseRefName":"main","headRefName":"fix-login","headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","headRepositoryOwner":{"login":"acme"},"mergedAt":null,"mergeable":"MERGEABLE","reviewDecision":"APPROVED","statusCheckRollup":{"state":"SUCCESS","contexts":{"nodes":[]}}}]}},"t0":{"pullRequests":{"nodes":[{"number":%s,"url":"https://%s/acme/widget/pull/%s","title":"status","state":"OPEN","isDraft":false,"baseRefName":"main","headRefName":"fix-login","headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","headRepositoryOwner":{"login":"acme"},"mergedAt":null,"mergeable":"MERGEABLE","reviewDecision":"APPROVED","statusCheckRollup":{"state":"SUCCESS","contexts":{"nodes":[]}}}]}}}}\n' "$number" "$host" "$number" "$number" "$host" "$number"
    exit 0
    ;;
  "issue list")
    cat <<'JSON'
[
  {
    "number": 31,
    "title": "Login page 500s on Safari",
    "url": "https://github.com/acme/widget/issues/31",
    "state": "OPEN",
    "body": "steps to reproduce",
    "labels": [{"name": "bug"}],
    "updatedAt": "2024-05-03T12:00:00Z"
  },
  {
    "number": 21,
    "title": "Add dark mode",
    "url": "https://github.com/acme/widget/issues/21",
    "state": "CLOSED",
    "body": "wishlist",
    "labels": [],
    "updatedAt": "2024-04-25T07:00:00Z"
  }
]
JSON
    exit 0
    ;;
esac

case "$1 $2 $3" in
  "pr view 12")
    cat <<'JSON'
{"number":12,"title":"Fix the flaky login test","url":"https://github.com/acme/widget/pull/12","state":"OPEN","body":"Closes #31","labels":[{"name":"bug"},{"name":"ready"}],"baseRefName":"main","headRefName":"fix-login","headRepositoryOwner":{"login":"acme"},"isCrossRepository":false,"updatedAt":"2024-05-02T10:00:00Z"}
JSON
    exit 0
    ;;
  "pr view 9")
    cat <<'JSON'
{"number":9,"title":"Add dark mode","url":"https://github.com/acme/widget/pull/9","state":"MERGED","body":"opened from a fork","labels":[{"name":"ui"}],"baseRefName":"main","headRefName":"dark-mode","headRepositoryOwner":{"login":"alice-dev"},"isCrossRepository":true,"updatedAt":"2024-05-01T09:00:00Z"}
JSON
    exit 0
    ;;
  "issue view 12")
    cat <<'JSON'
{"number":12,"title":"Issue twelve","url":"https://github.com/acme/widget/issues/12","state":"OPEN","body":"issue body","labels":[],"updatedAt":"2024-05-04T12:00:00Z"}
JSON
    exit 0
    ;;
  "issue view 31")
    cat <<'JSON'
{"number":31,"title":"Login page 500s on Safari","url":"https://github.com/acme/widget/issues/31","state":"OPEN","body":"steps to reproduce","labels":[{"name":"bug"}],"updatedAt":"2024-05-03T12:00:00Z"}
JSON
    exit 0
    ;;
esac

# anything else: the non-zero exit a real gh uses for "nothing matched", so the
# host layer must fall back (pr view → issue view) instead of failing
echo "no pull requests or issues matched: $*" >&2
exit 1
`;
mkdirSync(fakeGHDir, { recursive: true });
writeFileSync(join(fakeGHDir, 'gh'), fakeGH, { mode: 0o755 });
process.env.FAKE_GH_DIR = fakeGHDir;
// before any real gh installation on this machine
process.env.PATH = `${fakeGHDir}:${process.env.PATH}`;
// Prove the fixture is the binary PATH resolves. Without this, a fake that is
// not executable/findable silently defers to the real `gh`, which answers from
// github.com: five cases then depend on the network and the token on the box,
// and the suite takes minutes longer. POSIX only — see FAKE_GH_POSIX_ONLY.
if (!FAKE_GH_POSIX_ONLY) {
  const fakeVersion = execFileSync('gh', ['--version'], { encoding: 'utf8' });
  assert.match(
    fakeVersion,
    /9\.9\.9-fake/,
    `PATH must resolve the fake gh, not the real CLI: ${fakeVersion.trim().slice(0, 120)}`,
  );
}

await test('forge: canonical remote parsing covers GitHub and enterprise URL forms', async () => {
  const expected = { host: 'ghe.example.test', owner: 'Acme', repo: 'Widget' };
  assert.deepEqual(parseGithubRemote('https://ghe.example.test/Acme/Widget.git'), expected);
  assert.deepEqual(parseGithubRemote('git@ghe.example.test:Acme/Widget.git'), expected);
  assert.deepEqual(parseGithubRemote('ssh://git@ghe.example.test:2222/Acme/Widget.git/'), expected);
  assert.deepEqual(parseGithubRemote('git://ghe.example.test/Acme/Widget.GIT'), expected);
  assert.deepEqual(parseGithubRemote('ssh://git@ssh.github.com:443/Acme/Widget.git'), { host: 'github.com', owner: 'Acme', repo: 'Widget' });
  assert.equal(parseGithubRemote('https://github.com/acme/widget/tree/main'), null);
  assert.equal(parseGithubRemote('not a remote'), null);
});

await test('forge: PR status isolates host auth, GraphQL calls, and caches', async () => {
  if (FAKE_GH_POSIX_ONLY) return skipped(FAKE_GH_POSIX_ONLY);
  rmSync(fakeGHLog, { force: true });
  invalidateGhAuth();
  invalidatePr('');
  const common = { owner: 'acme', repo: 'widget', headRef: 'fix-login', headSha: 'a'.repeat(40) };
  const publicResult = await prStatus({ host: 'github.com', ...common });
  const enterpriseResult = await prStatus({ host: 'ghe.example.test', ...common });
  assert.equal(publicResult.pr.number, 12);
  assert.equal(enterpriseResult.pr.number, 77);
  const before = readFileSync(fakeGHLog, 'utf8');
  assert.match(before, /auth status --hostname github\.com/);
  assert.match(before, /auth status --hostname ghe\.example\.test/);
  assert.match(before, /api --hostname github\.com graphql/);
  assert.match(before, /api --hostname ghe\.example\.test graphql/);
  await prStatus({ host: 'github.com', ...common });
  assert.equal(readFileSync(fakeGHLog, 'utf8'), before, 'the exact host-qualified status is cached');
  await prStatus({ host: 'github.com', ...common, pullNumber: 88 });
  assert.match(readFileSync(fakeGHLog, 'utf8'), /pullRequest\(number:88\)/, 'managed PR worktrees query their recorded number, not a renamed local branch');

  invalidatePr('');
  const batched = await prStatusBatch([
    { key: 'public', host: 'github.com', ...common, headRef: 'batch-public' },
    { key: 'enterprise', host: 'ghe.example.test', ...common, headRef: 'batch-enterprise' },
  ]);
  assert.equal(batched.get('public').pr.number, 12);
  assert.equal(batched.get('enterprise').pr.number, 77);

  await createPullRequest({ host: 'ghe.example.test', owner: 'acme', repo: 'widget', base: 'main', head: 'feature', title: 'title', body: '' });
  await mergePullRequest({ host: 'ghe.example.test', owner: 'acme', repo: 'widget', number: 77 });
  await disableAutoMerge({ host: 'ghe.example.test', owner: 'acme', repo: 'widget', number: 77 });
  const mutationLog = readFileSync(fakeGHLog, 'utf8');
  assert.match(mutationLog, /pr create --repo ghe\.example\.test\/acme\/widget/);
  assert.match(mutationLog, /pr merge 77 --repo ghe\.example\.test\/acme\/widget/);
});

await test('forge: gh missing from PATH → cli_missing', async () => {
  // `ghAvailable` caches "installed" for the whole process, so the missing-gh
  // case gets its own module instance instead of poisoning the shared one
  const isolated = await import('../packages/core/lib/forge.js?gh-missing');
  const emptyBin = join(scratch, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });
  const withFakeGH = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    assert.equal(await isolated.ghAvailable(), false);
    assert.deepEqual(await isolated.listForgeItems({ cwd: prRepo, identity: forgeIdentity }), { items: [], authState: 'cli_missing', repository: forgeIdentity });
    assert.deepEqual(await isolated.pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 12 }), {
      ok: false,
      authState: 'cli_missing',
      repository: forgeIdentity,
      message: 'gh CLI not installed',
    });
  } finally {
    process.env.PATH = withFakeGH;
  }
});

await test('forge: auth states + gh JSON flattening (list + detail)', async () => {
  if (FAKE_GH_POSIX_ONLY) return skipped(FAKE_GH_POSIX_ONLY);
  assert.equal(await ghAvailable(), true, 'the process-wide probe must find the fake gh');

  // gh exists but `gh auth status` fails
  process.env.FAKE_GH_UNAUTH = '1';
  invalidateGhAuth();
  assert.deepEqual(await listForgeItems({ cwd: prRepo, identity: forgeIdentity }), { items: [], authState: 'unauthenticated', repository: forgeIdentity });
  assert.deepEqual(await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 12 }), {
    ok: false,
    authState: 'unauthenticated',
    repository: forgeIdentity,
    message: 'gh is not authenticated for this host',
  });
  delete process.env.FAKE_GH_UNAUTH;
  invalidateGhAuth();

  // both subcommands answer with JSON → issues + PRs merged newest-first
  invalidateForgeList();
  const listed = await listForgeItems({ cwd: prRepo, identity: forgeIdentity });
  assert.equal(listed.authState, 'authenticated');
  assert.deepEqual(listed.items.map((i) => i.number), [31, 12, 9, 21, 5], 'merged and sorted by updatedAt');
  assert.deepEqual(listed.items.map((i) => i.kind), ['issue', 'change_request', 'change_request', 'issue', 'change_request']);
  assert.deepEqual(listed.items.find((i) => i.number === 12), {
    kind: 'change_request',
    host: 'github.com',
    owner: 'acme',
    repo: 'widget',
    number: 12,
    title: 'Fix the flaky login test',
    url: 'https://github.com/acme/widget/pull/12',
    state: 'open',
    body: 'Closes #31',
    labels: ['bug', 'ready'],
    updatedAt: '2024-05-02T10:00:00Z',
    baseRefName: 'main',
    headRefName: 'fix-login',
    headOwnerLogin: 'acme',
    fork: false,
  });
  assert.equal(listed.items.find((i) => i.number === 9).fork, true);
  /* A fork PR must carry its head owner in the LIST response too: the hero
     checks the fork's branch out as `<owner>/<headRef>`, so a list row without
     it would be handled as a same-repo PR and get an origin upstream. */
  assert.equal(
    listed.items.find((i) => i.number === 9).headOwnerLogin,
    'alice-dev',
    'a fork row names the owner its local branch will be prefixed with',
  );
  assert.equal(listed.items.find((i) => i.number === 9).state, 'merged', 'gh states are lowercased');
  assert.equal(listed.items.find((i) => i.number === 5).body, null);
  assert.deepEqual(listed.items.find((i) => i.number === 5).labels, ['legacy-string'], 'string labels still flatten');
  const issueRow = listed.items.find((i) => i.number === 31);
  assert.equal(issueRow.kind, 'issue');
  assert.deepEqual(issueRow.labels, ['bug']);
  assert.equal('baseRefName' in issueRow, false, 'issue rows carry no PR fields');
  assert.equal('headOwnerLogin' in issueRow, false, 'issue rows carry no PR fields');

  // one item in full: `gh pr view` for a PR…
  const detail = await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 12, kind: 'change_request' });
  assert.equal(detail.ok, true);
  assert.equal(detail.item.kind, 'change_request');
  assert.equal(detail.item.state, 'open');
  assert.equal(detail.item.baseRefName, 'main');
  assert.equal(detail.item.headRefName, 'fix-login');
  assert.equal(detail.item.fork, false);
  assert.equal(detail.item.headOwnerLogin, 'acme');
  assert.deepEqual(detail.item.labels, ['bug', 'ready']);
  // …and the fork flavour of it
  const forkDetail = await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 9 });
  assert.equal(forkDetail.item.fork, true);
  assert.equal(forkDetail.item.headOwnerLogin, 'alice-dev');
  // an issue number: `gh pr view` fails, `gh issue view` is the fallback
  const asIssue = await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 31 });
  assert.equal(asIssue.ok, true);
  assert.equal(asIssue.item.kind, 'issue');
  assert.equal(asIssue.item.title, 'Login page 500s on Safari');
  const explicit = await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 12, kind: 'change_request' });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.item.number, 12);
  const explicitIssue = await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 12, kind: 'issue' });
  assert.equal(explicitIssue.ok, true);
  assert.equal(explicitIssue.item.kind, 'issue');
  assert.equal(explicitIssue.item.title, 'Issue twelve');
  const ambiguousLegacy = await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 12 });
  assert.equal(ambiguousLegacy.ok, false);
  assert.equal(ambiguousLegacy.reason, 'ambiguous');
  // a number neither subcommand knows
  const missing = await pullRequestDetail({ cwd: prRepo, identity: forgeIdentity, number: 404 });
  assert.equal(missing.ok, false);
  assert.equal(missing.authState, 'error');
  assert.equal(missing.reason, 'not_found');
  assert.match(missing.message, /no pull requests or issues matched/);
});

await test('forge: a repository with disabled issues keeps the pull request list intact', async () => {
  if (FAKE_GH_POSIX_ONLY) return skipped(FAKE_GH_POSIX_ONLY);
  process.env.FAKE_GH_ISSUES_DISABLED = '1';
  invalidateForgeList();
  let listed;
  try {
    listed = await listForgeItems({ cwd: prRepo, identity: forgeIdentity });
  } finally {
    delete process.env.FAKE_GH_ISSUES_DISABLED;
    invalidateForgeList();
  }
  // the issue tracker being off is not a listing failure: no error banner, and
  // the PR side is complete (regression: this surfaced as "Pull request list
  // unavailable: … repository has disabled issues")
  assert.equal(listed.authState, 'authenticated', JSON.stringify(listed));
  assert.equal(listed.error, undefined);
  assert.deepEqual(listed.items.map((i) => i.kind), ['change_request', 'change_request', 'change_request']);
  assert.deepEqual(listed.items.map((i) => i.number), [12, 9, 5]);
});

await test('forge: a partial listing names the failing side', async () => {
  if (FAKE_GH_POSIX_ONLY) return skipped(FAKE_GH_POSIX_ONLY);
  process.env.FAKE_GH_PULLS_FAIL = '1';
  invalidateForgeList();
  let pullsFailed;
  try {
    pullsFailed = await listForgeItems({ cwd: prRepo, identity: forgeIdentity });
  } finally {
    delete process.env.FAKE_GH_PULLS_FAIL;
    invalidateForgeList();
  }
  assert.equal(pullsFailed.authState, 'partial');
  assert.equal(pullsFailed.partialSide, 'pulls');
  assert.deepEqual(pullsFailed.items.map((i) => i.kind), ['issue', 'issue']);

  process.env.FAKE_GH_ISSUES_FAIL = '1';
  invalidateForgeList();
  let issuesFailed;
  try {
    issuesFailed = await listForgeItems({ cwd: prRepo, identity: forgeIdentity });
  } finally {
    delete process.env.FAKE_GH_ISSUES_FAIL;
    invalidateForgeList();
  }
  assert.equal(issuesFailed.authState, 'partial');
  assert.equal(issuesFailed.partialSide, 'issues');
  assert.deepEqual(issuesFailed.items.map((i) => i.kind), ['change_request', 'change_request', 'change_request']);
});

await test('api: /pulls + /pull over real HTTP (fake gh)', async () => {
  if (FAKE_GH_POSIX_ONLY) return skipped(FAKE_GH_POSIX_ONLY);
  rmSync(fakeGHLog, { force: true });
  const hub = createGitStateHub({ onChange: () => {} });
  const api = createApi(hub, { workspaceRoots: () => [prRepo, scratch], resolveForgeIdentity: async () => forgeIdentity });
  const server = http.createServer((req, res) => api.route.handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
  try {
    const get = async (path) => (await fetch(base + path)).json();

    // 400s
    const noCwd = await fetch(`${base}/pulls`);
    assert.equal(noCwd.status, 400);
    assert.equal((await noCwd.json()).error, 'cwd required');
    for (const number of ['abc', '0', '1.5', '9007199254740993', '']) {
      const bad = await fetch(`${base}/pull?cwd=${encodeURIComponent(prRepo)}&number=${number}`);
      assert.equal(bad.status, 400, `number=${JSON.stringify(number)}`);
      assert.equal((await bad.json()).error, 'number required');
    }
    assert.equal((await fetch(`${base}/pull?cwd=${encodeURIComponent(prRepo)}`)).status, 400);

    // a non-git cwd never reaches the forge
    assert.deepEqual(await get(`/pulls?cwd=${encodeURIComponent(scratch)}`), {
      ok: true,
      isGit: false,
      items: [],
      authState: 'no_remote',
    });
    const outsidePull = await get(`/pull?cwd=${encodeURIComponent(scratch)}&number=12`);
    assert.equal(outsidePull.ok, false);
    assert.equal(outsidePull.authState, 'no_remote');

    // the listing: merged issues+PRs, newest first, limit forwarded to gh
    const pulls = await get(`/pulls?cwd=${encodeURIComponent(prRepo)}&limit=7`);
    assert.equal(pulls.ok, true);
    assert.equal(pulls.isGit, true);
    assert.equal(pulls.authState, 'authenticated');
    assert.deepEqual(pulls.items.map((i) => i.number), [31, 12, 9, 21, 5]);
    const logLines = readFileSync(fakeGHLog, 'utf8').trim().split('\n');
    const prList = logLines.find((line) => line.includes('\tpr list '));
    assert.ok(prList, `gh pr list was invoked: ${logLines.join(' | ')}`);
    assert.ok(prList.startsWith(`${prRepo}\t`), `gh ran in the repo cwd: ${prList}`);
    assert.ok(prList.endsWith('--limit 7'), `the limit is forwarded: ${prList}`);
    /* The `--json` field list is a contract, not decoration: the fork's head
       owner is what names a fork PR's local branch, so dropping it from the
       request silently resolves the fork flag to null and checks the PR out
       under the wrong branch name with a bogus origin upstream. */
    assert.ok(prList.includes('headRepositoryOwner'), `the fork head owner is requested: ${prList}`);
    assert.ok(prList.includes('isCrossRepository'), `the fork flag is requested: ${prList}`);
    assert.ok(logLines.some((line) => line.includes('\tissue list ') && line.endsWith('--limit 7')));

    // one PR
    const pull = await get(`/pull?cwd=${encodeURIComponent(prRepo)}&number=12&kind=change_request`);
    assert.equal(pull.ok, true);
    assert.equal(pull.item.kind, 'change_request');
    assert.equal(pull.item.number, 12);
    assert.equal(pull.item.state, 'open');
    assert.equal(pull.item.baseRefName, 'main');
    assert.equal(pull.item.headRefName, 'fix-login');
    assert.equal(pull.item.fork, false);
    assert.deepEqual(pull.item.labels, ['bug', 'ready']);
    assert.equal(pull.item.url, 'https://github.com/acme/widget/pull/12');
    const explicitPull = await get(`/pull?cwd=${encodeURIComponent(prRepo)}&number=12&kind=issue&host=github.com&owner=acme&repo=widget`);
    assert.equal(explicitPull.item.kind, 'issue', 'the versioned selector never falls through to the PR of the same number');
    const mismatched = await fetch(`${base}/pull?cwd=${encodeURIComponent(prRepo)}&number=12&kind=issue&host=ghe.example.test&owner=acme&repo=widget`);
    assert.equal(mismatched.status, 409, 'a stale ref cannot silently retarget after the repository changes');

    // a fork PR reports its origin
    const forkPull = await get(`/pull?cwd=${encodeURIComponent(prRepo)}&number=9`);
    assert.equal(forkPull.ok, true);
    assert.equal(forkPull.item.fork, true);
    assert.equal(forkPull.item.headOwnerLogin, 'alice-dev');

    // an issue number: `gh pr view` fails first, `gh issue view` answers
    const issue = await get(`/pull?cwd=${encodeURIComponent(prRepo)}&number=31`);
    assert.equal(issue.ok, true);
    assert.equal(issue.item.kind, 'issue');
    assert.equal(issue.item.title, 'Login page 500s on Safari');
    assert.equal('baseRefName' in issue.item, false);
    const issueExplicit = await get(`/pull?cwd=${encodeURIComponent(prRepo)}&number=31&kind=issue`);
    assert.equal(issueExplicit.ok, true);
    assert.equal(issueExplicit.item.kind, 'issue');

    // a number gh does not know: a plain answer, never a 500
    const goneResponse = await fetch(`${base}/pull?cwd=${encodeURIComponent(prRepo)}&number=404`);
    assert.equal(goneResponse.status, 404);
    const gone = await goneResponse.json();
    assert.equal(gone.ok, false);
    assert.equal(gone.authState, 'error');
    assert.equal(gone.reason, 'not_found');
    assert.match(gone.message, /no pull requests or issues matched/);

    // the route reports the auth state it got from the forge
    process.env.FAKE_GH_UNAUTH = '1';
    invalidateGhAuth();
    const gate = await get(`/pulls?cwd=${encodeURIComponent(prRepo)}`);
    assert.equal(gate.ok, true);
    assert.deepEqual(gate.items, []);
    assert.equal(gate.authState, 'unauthenticated');
    delete process.env.FAKE_GH_UNAUTH;
    invalidateGhAuth();
  } finally {
    api.dispose();
    server.close();
    await hub.dispose();
  }
});

await test('cleanup scheduler is single-flight and drains on dispose', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  const controller = new AbortController();
  const scheduler = createCleanupScheduler(async ({ abandoned, signal }) => {
    calls += 1;
    assert.equal(abandoned, true);
    assert.equal(signal, controller.signal);
    await gate;
  }, {
    start: false,
    signal: controller.signal,
    onStop: () => controller.abort(),
  });
  const first = scheduler.sweep();
  const second = scheduler.sweep();
  assert.equal(first, second);
  assert.equal(calls, 1);
  let drained = false;
  const disposing = scheduler.dispose().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(controller.signal.aborted, true);
  assert.equal(drained, false, 'dispose must await the committed sweep');
  release();
  await Promise.all([first, disposing]);
  assert.equal(calls, 1);
  assert.equal(scheduler.sweep(), null);
});

await test('cleanup revalidates its queued repository capability', async () => {
  const identity = statSync(repo);
  const capability = { ok: true, cwd: repo, root: repo, mainRepoRoot: repo, identity: { dev: identity.dev, ino: identity.ino } };
  let allowed = true;
  let markQueued;
  const queued = new Promise((resolveQueued) => { markQueued = resolveQueued; });
  const observed = {
    run(key, task, options) {
      markQueued();
      return hostMutationCoordinator.run(key, task, options);
    },
    acquire: (...args) => hostMutationCoordinator.acquire(...args),
  };
  const { createCleanup } = await import('../packages/core/lib/cleanup.js');
  const cleanup = createCleanup({
    get(name) {
      if (name === 'sessions') return { list: async () => [] };
      if (name === 'workspaceRegistry') return { list: () => [], delete: async () => true };
      return undefined;
    },
  }, { mutations: observed });
  const release = await hostMutationCoordinator.acquire(`git:${repo}`);
  const running = cleanup({
    cwd: repo,
    capability,
    reauthorize: async () => allowed ? capability : { ok: false, reason: 'unauthorized' },
  });
  await queued;
  allowed = false;
  release();
  const report = await running;
  assert.equal(report.ok, false);
  assert.match(report.error, /capability changed/);
  assert.equal(existsSync(wt1.path), true);
});

await test('cleanup sweep: dry-run, guards, archive + workspace delete', async () => {
  const { createCleanup } = await import('../packages/core/lib/cleanup.js');
  const deleted = [];
  const wsEntities = [];
  const registryMock = {
    list: () => wsEntities.slice(),
    delete: async (id) => {
      await new Promise((resolveDelete) => setTimeout(resolveDelete, 5));
      deleted.push(id);
      return true;
    },
  };
  const sessionsMock = (cwds) => ({
    list: () => ({ ids: cwds.map((c, i) => `s${i}`), byId: Object.fromEntries(cwds.map((c, i) => [`s${i}`, { header: { cwd: c } }])) }),
  });
  const mockCtx = {
    get(name) {
      if (name === 'sessions') return sessionsMock([]);
      if (name === 'workspaceRegistry') return registryMock;
      return undefined;
    },
  };
  const cleanup = createCleanup(mockCtx);

  const wtClean = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'clean-sweep-0001' });
  const wtDirty = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'dirty-sweep-0002' });
  const wtUnknown = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'unknown-sweep-0003' });
  const unknownBase = (await readMetadata(wtUnknown.path)).baseRef;
  await patchMetadata(wtUnknown.path, (metadata) => ({ ...metadata, baseRef: 'refs/heads/definitely-missing' }));
  writeFileSync(join(wtDirty.path, 'junk.txt'), 'x\n');
  wsEntities.push(
    { path: wtClean.path, workspaceId: 'ws-clean-sweep-0001' },
    { path: wtDirty.path, workspaceId: 'ws-dirty-sweep-0002' },
    { path: wtUnknown.path, workspaceId: 'ws-unknown-sweep-0003' },
  );

  const dry = await cleanup({ dryRun: true });
  assert.equal(dry.ok, false, JSON.stringify(dry));
  assert.ok(dry.archived.some((a) => a.path === wtClean.path && a.dryRun === true));
  assert.ok(dry.skipped.some((s) => s.path === wtDirty.path && s.reason === 'dirty'));
  assert.ok(dry.errors.some((entry) => entry.path === wtUnknown.path && /ownership: metadata-invalid/.test(entry.message)), JSON.stringify(dry.errors));
  assert.ok(existsSync(wtClean.path), 'dry run must not remove anything');
  assert.ok(existsSync(wtUnknown.path), 'unknown safety state is fail-closed even in discovery');

  const live = await cleanup({});
  assert.ok(live.archived.some((a) => a.path === wtClean.path && !a.dryRun), JSON.stringify(live));
  assert.ok(live.skipped.some((s) => s.path === wtDirty.path));
  assert.ok(!existsSync(wtClean.path), 'archived worktree dir removed');
  assert.ok(deleted.includes('ws-clean-sweep-0001'), JSON.stringify(deleted));
  assert.ok(existsSync(wtDirty.path), 'dirty worktree untouched');
  assert.ok(existsSync(wtUnknown.path), 'failed revision inspection must preserve worktree');
  assert.ok(!deleted.includes('ws-unknown-sweep-0003'), 'failed inspection must preserve registry row');
  // wt1 (committed + unpushed) must never be swept
  assert.ok(live.skipped.some((s) => s.path === wt1.path), 'committed worktree guarded');

  // live session cwd → skipped 'session'
  const wtSession = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'session-sweep-0003' });
  wsEntities.push({ path: wtSession.path, workspaceId: 'ws-session-sweep-0003' });
  const liveSubdir = join(wtSession.path, 'active-session-subdir');
  mkdirSync(liveSubdir);
  const guarded = await createCleanup({
    get(name) {
      if (name === 'sessions') return { list: () => [{ id: 'live-host-session', header: { cwd: liveSubdir }, seq: 1 }] };
      if (name === 'workspaceRegistry') return registryMock;
      return undefined;
    },
  })({});
  assert.ok(guarded.skipped.some((s) => s.path === wtSession.path && s.reason === 'session'));
  assert.ok(existsSync(wtSession.path));

  // A session that starts after the initial snapshot is rechecked at the
  // destructive boundary and must still prevent archival.
  const raceRepo = join(scratch, 'cleanup-session-race-repo');
  mkdirSync(raceRepo);
  gitInit(raceRepo, '-b', 'main');
  git(raceRepo, 'config', 'user.email', 'test@dsh.local');
  git(raceRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(raceRepo, 'tracked.txt'), 'one\n');
  git(raceRepo, 'add', '-A');
  git(raceRepo, 'commit', '-m', 'initial');
  const wtRaceSession = await createWorktree({ repoRoot: raceRepo, intent: 'branch-off', slug: 'session-race' });
  let sessionReads = 0;
  const raceGuarded = await createCleanup({
    get(name) {
      if (name === 'sessions') return {
        list: () => (++sessionReads === 1 ? [] : [{ id: 'late-session', header: { cwd: wtRaceSession.path }, seq: 1 }]),
      };
      if (name === 'workspaceRegistry') return registryMock;
      return undefined;
    },
  })({ cwd: raceRepo });
  assert.ok(raceGuarded.skipped.some((s) => s.path === wtRaceSession.path && s.reason === 'session'), JSON.stringify(raceGuarded));
  assert.ok(existsSync(wtRaceSession.path));
  await archiveWorktree(wtRaceSession.path, { force: true });

  // session guard unavailable without opt-in → refuse
  const refused = await createCleanup({ get: () => undefined })({});
  assert.equal(refused.ok, false);
  assert.match(refused.error, /allowNoSessionGuard/);

  // archive guard fix: clean fresh worktree (no origin branch) archives non-force
  const plainArchive = await archiveWorktree(wtSession.path, {});
  assert.equal(plainArchive.ok, true, JSON.stringify(plainArchive));
  assert.ok(!existsSync(wtSession.path));

  await archiveWorktree(wtDirty.path, { force: true });
  await patchMetadata(wtUnknown.path, (metadata) => ({ ...metadata, baseRef: unknownBase }));
  await archiveWorktree(wtUnknown.path, { force: true });

  // DSH 0.2.1: the header stays at the original project while the Session
  // works inside a managed worktree. The cleanup guard must follow the
  // workingDirectory projection, not only the header. Run this after the other
  // clean worktrees are archived so the projected one is the only candidate.
  const wtProjected = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'session-projected-0004' });
  wsEntities.push({ path: wtProjected.path, workspaceId: 'ws-session-projected-0004' });
  const projectedGuard = await createCleanup({
    get(name) {
      if (name === 'sessions') return { list: () => [{ id: 'projected-host-session', header: { cwd: repo }, seq: 1 }] };
      if (name === 'sessionProjections') {
        return { snapshot: () => ({ values: { workingDirectory: wtProjected.path } }) };
      }
      if (name === 'workspaceRegistry') return registryMock;
      return undefined;
    },
  })({});
  assert.ok(projectedGuard.skipped.some((s) => s.path === wtProjected.path && s.reason === 'session'),
    JSON.stringify(projectedGuard));
  assert.ok(existsSync(wtProjected.path));
  await archiveWorktree(wtProjected.path, { force: true });
});

await test('cleanup abandoned sweep: unreferenced+old only', async () => {
  const { createCleanup } = await import('../packages/core/lib/cleanup.js');
  const { patchMetadata } = await import('../packages/core/lib/worktree.js');
  const deleted = [];
  const wsEntities = [];
  const registryMock = {
    list: () => wsEntities.slice(),
    delete: async (id) => {
      await new Promise((resolveDelete) => setTimeout(resolveDelete, 5));
      deleted.push(id);
      return true;
    },
  };
  const mkCtx = (byId) => ({
    get(name) {
      if (name === 'sessions') {
        return {
          list: () => Object.entries(byId).map(([id, summary]) => ({
            id,
            header: summary.header,
            seq: summary.blank ? 0 : 1,
          })),
        };
      }
      if (name === 'workspaceRegistry') return registryMock;
      return undefined;
    },
  });
  const wtOld = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'abandon-old-0001' });
  const wtFresh = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'abandon-fresh-0002' });
  const wtBusy = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'abandon-busy-0003' });
  // A checkout that was switched to another branch must NOT be swept. Every risk
  // guard reads the LIVE HEAD, so after the switch the tree is clean and level
  // with the base while the real work sits on the branch it left — sweeping it
  // would remove the checkout, its ignored files and its Workspace row, and
  // report a branch that work was never done on. The strict form is what keeps
  // those guards honest; the drift is reported, never swept.
  const wtDrift = await createWorktree({ repoRoot: repo, intent: 'branch-off', slug: 'abandon-drift-0004' });
  writeFileSync(join(wtDrift.path, 'left-behind.txt'), 'real work\n');
  git(wtDrift.path, 'add', '-A');
  git(wtDrift.path, 'commit', '-m', 'unpushed work on the branch it leaves');
  const driftSha = git(wtDrift.path, 'rev-parse', 'HEAD').trim();
  git(wtDrift.path, 'checkout', '-b', 'abandon-drift-renamed', 'main');
  wsEntities.push(
    { path: wtOld.path, workspaceId: 'ws-abandon-old-0001' },
    { path: wtFresh.path, workspaceId: 'ws-abandon-fresh-0002' },
    { path: wtBusy.path, workspaceId: 'ws-abandon-busy-0003' },
    { path: wtDrift.path, workspaceId: 'ws-abandon-drift-0004' },
  );
  const aged = Date.now() - 3600000;
  for (const target of [wtOld.path, wtBusy.path, wtDrift.path]) await patchMetadata(target, (m) => ({ ...m, createdAt: aged }));
  const byId = {
    s2: { header: { cwd: wtFresh.path }, blank: true },
    s3: { header: { cwd: wtBusy.path }, blank: false },
  };
  const report = await createCleanup(mkCtx(byId))({ abandoned: true, minAgeMs: 60000 });
  assert.equal(report.ok, false,
    'a drifted checkout makes the sweep report a failure instead of passing silently: ' + JSON.stringify(report));
  assert.ok(report.archived.some((a) => a.path === wtOld.path), JSON.stringify(report));
  assert.equal(report.archived.some((a) => a.path === wtDrift.path), false,
    'a drifted checkout is never swept: the unpushed work is on the branch it left');
  assert.ok(report.errors.some((e) => e.path === wtDrift.path && /metadata-git-branch-mismatch/.test(String(e.message))),
    'the drift is reported instead of swept: ' + JSON.stringify(report.errors));
  assert.ok(existsSync(wtDrift.path), 'the checkout survives, with its ignored files');
  assert.equal(git(wtDrift.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'abandon-drift-renamed');
  assert.equal(git(repo, 'cat-file', '-t', driftSha).trim(), 'commit', 'and the work is still reachable');
  assert.equal(report.workspacesDeleted.includes('ws-abandon-drift-0004'), false);
  assert.ok(report.workspacesDeleted.includes('ws-abandon-old-0001'), JSON.stringify(report.workspacesDeleted));
  assert.ok(report.skipped.some((s) => s.path === wtFresh.path && s.reason === 'young'));
  assert.ok(report.skipped.some((s) => s.path === wtBusy.path && s.reason === 'session'));
  assert.ok(!existsSync(wtOld.path));
  assert.ok(existsSync(wtFresh.path) && existsSync(wtBusy.path));

  const abandonedRaceRepo = join(scratch, 'cleanup-abandoned-race-repo');
  mkdirSync(abandonedRaceRepo);
  gitInit(abandonedRaceRepo, '-b', 'main');
  git(abandonedRaceRepo, 'config', 'user.email', 'test@dsh.local');
  git(abandonedRaceRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(abandonedRaceRepo, 'tracked.txt'), 'one\n');
  git(abandonedRaceRepo, 'add', '-A');
  git(abandonedRaceRepo, 'commit', '-m', 'initial');
  const wtLateBusy = await createWorktree({ repoRoot: abandonedRaceRepo, intent: 'branch-off', slug: 'late-busy' });
  await patchMetadata(wtLateBusy.path, (metadata) => ({ ...metadata, createdAt: aged }));
  let abandonedSessionReads = 0;
  const lateBusy = await createCleanup({
    get(name) {
      if (name === 'sessions') return {
        list: () => [{ id: 'late-busy-session', header: { cwd: wtLateBusy.path }, seq: ++abandonedSessionReads === 1 ? 0 : 1 }],
      };
      if (name === 'workspaceRegistry') return registryMock;
      return undefined;
    },
  })({ cwd: abandonedRaceRepo, abandoned: true, minAgeMs: 60000 });
  assert.ok(lateBusy.skipped.some((item) => item.path === wtLateBusy.path && item.reason === 'session'), JSON.stringify(lateBusy));
  assert.ok(existsSync(wtLateBusy.path));
  await archiveWorktree(wtLateBusy.path, { force: true });

  for (const target of [wtFresh.path, wtBusy.path]) await archiveWorktree(target, { force: true });
});

/* ---------------- platform anchoring (ADR 0013) ---------------- */

await test('platform anchoring helpers', async () => {
  const stable = await import('../packages/core/lib/stable.js');
  try {
    // Git path normalization is shape-driven, independent of the host platform
    assert.equal(stable.normalizeGitPath('C:/Users/x/repo'), 'C:\\Users\\x\\repo');
    assert.equal(stable.normalizeGitPath('//server/share/repo'), '\\\\server\\share\\repo');
    assert.equal(stable.normalizeGitPath('C:\\Users\\x\\repo'), 'C:\\Users\\x\\repo');
    assert.equal(stable.normalizeGitPath('/tmp/plain/repo'), '/tmp/plain/repo');
    assert.equal(stable.normalizeGitPath('relative/path'), 'relative/path');
    // win32 folds case in equivalence; POSIX stays strict
    stable.__setPlatformForTests('win32');
    assert.equal(stable.isDirfdPinSupported(), false);
    assert.equal(stable.isFileExchangeSupported(), false);
    assert.equal(stable.isWindows(), true);
    assert.equal(stable.samePath('/a/B/c', '/A/b/C'), true);
    assert.equal(stable.samePath('/a/B/c', '/a/B/d'), false);
    // ownership rows: git prints forward-slash paths on Windows while every
    // recorded path uses backslashes, so the row match must normalize first
    // (a raw `worktree ${path}` comparison made every create fail post-add)
    const winRow = 'worktree C:/Users/x/.dsh/worktrees/ab12cd34/wt-1\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/wt-1';
    assert.equal(worktreeRowHasPath(winRow, 'C:\\Users\\x\\.dsh\\worktrees\\ab12cd34\\wt-1'), true);
    assert.equal(worktreeRowHasPath(winRow, 'C:\\Users\\X\\.dsh\\worktrees\\ab12cd34\\WT-1'), true);
    assert.equal(worktreeRowHasPath(winRow, 'C:\\Users\\x\\.dsh\\worktrees\\ab12cd34\\other'), false);
    assert.equal(worktreeRowHasPath('branch refs/heads/wt-1\nHEAD 1111', 'C:\\Users\\x\\.dsh\\worktrees\\ab12cd34\\wt-1'), false);
    stable.__setPlatformForTests(null);
    assert.equal(stable.isDirfdPinSupported(), process.platform === 'linux');
    assert.equal(stable.isFileExchangeSupported(), process.platform === 'linux');
    assert.equal(stable.isWindows(), process.platform === 'win32');
    // case folding is a win32 semantic, not a POSIX one: after the simulation
    // is restored the real platform decides, so Windows stays usable as a host
    assert.equal(stable.samePath('/a/B/c', '/A/b/C'), process.platform === 'win32');
    assert.equal(stable.samePath('/a/b/c', '/a/b/c'), true);
    // a POSIX-shaped row keeps matching through the same helper
    assert.equal(worktreeRowHasPath('worktree /tmp/a/wt\nbranch refs/heads/wt', '/tmp/a/wt'), true);
    assert.equal(worktreeRowHasPath('worktree /tmp/a/wt\nbranch refs/heads/wt', '/tmp/a/wt-2'), false);
    // stat identity verification is the path-mode anchor proof
    const info = statSync(repo);
    // A "different" identity must be one the platform can represent: an NTFS
    // file index exceeds 2^53, where `ino + 1` rounds back to the same number
    // and the mismatch silently becomes a false negative. A device bump always
    // differs, and the inode probe uses a delta above the spacing of that range.
    assert.equal(await stable.verifyStatIdentity(repo, { dev: info.dev, ino: info.ino }), true);
    assert.equal(await stable.verifyStatIdentity(repo, { dev: info.dev + 1, ino: info.ino }), false);
    assert.equal(await stable.verifyStatIdentity(repo, { dev: info.dev, ino: info.ino + 1_000_000 }), false);
    assert.equal(await stable.verifyStatIdentity(join(repo, 'missing-anchor'), { dev: info.dev, ino: info.ino }), false);
    assert.equal(await stable.verifyStatIdentity(repo, null), false);
  } finally {
    stable.__setPlatformForTests(null);
  }
});

await test('path mode (simulated win32): discovery, worktree creation, picker, editor save', async () => {
  const stable = await import('../packages/core/lib/stable.js');
  const pathRepo = join(scratch, 'path-mode-repo');
  mkdirSync(pathRepo);
  gitInit(pathRepo, '-b', 'main');
  git(pathRepo, 'config', 'user.email', 'test@dsh.local');
  git(pathRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(pathRepo, 'edit-me.txt'), 'before\n');
  git(pathRepo, 'add', '-A');
  git(pathRepo, 'commit', '-m', 'initial');
  const hub = createGitStateHub({ onChange: () => {} });
  const api = createApi(hub, {
    workspaceRoots: () => [pathRepo],
    resolveForgeIdentity: async () => ({ host: 'github.com', owner: 'test-owner', repo: 'test-repo' }),
  });
  const server = http.createServer((req, res) => api.route.handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
  const originHeaders = { 'Content-Type': 'application/json', Origin: new URL(base).origin };
  let created = null;
  let stateHub = null;
  try {
    stable.__setPlatformForTests('win32');
    // the composer GitHub picker's data source used to 503 off Linux
    const pulls = await (await fetch(`${base}/pulls?cwd=${encodeURIComponent(pathRepo)}`)).json();
    assert.equal(pulls.ok, true, JSON.stringify(pulls));
    assert.equal(pulls.isGit, true);
    const detect = await (await fetch(`${base}/detect?path=${encodeURIComponent(pathRepo)}`)).json();
    assert.equal(detect.ok, true, JSON.stringify(detect));
    assert.equal(detect.isGit, true);
    assert.equal(detect.isLinkedWorktree, false);
    const branches = await (await fetch(`${base}/branches?cwd=${encodeURIComponent(pathRepo)}`)).json();
    assert.ok(branches.ok, JSON.stringify(branches));
    assert.ok(branches.branches.some((branch) => branch.name === 'main' && branch.current));
    // hero dropdown worktree creation — journal, link publication, add,
    // postcondition and metadata all run in path mode
    const create = await fetch(`${base}/worktrees`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ cwd: pathRepo, base: 'main', intent: 'branch-off', slug: 'path-mode-wt' }),
    });
    assert.equal(create.status, 201);
    created = await create.json();
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.ok(existsSync(join(created.path, 'edit-me.txt')));
    const meta = await readMetadata(created.path);
    assert.equal(meta.intent, 'branch-off');
    assert.match(meta.branch, /^path-mode-wt/);
    const worktreesListed = await (await fetch(`${base}/worktrees?cwd=${encodeURIComponent(created.path)}`)).json();
    assert.ok(worktreesListed.items.some((item) => item.path === created.path && item.managed));
    // task diff out of the managed worktree
    const diff = await (await fetch(`${base}/diff?cwd=${encodeURIComponent(created.path)}&mode=task`)).json();
    assert.equal(diff.ok, true, JSON.stringify(diff));
    // editor save: fsync + CAS + rename replace (no exchange primitive off Linux)
    const before = await (await fetch(`${base}/file?cwd=${encodeURIComponent(created.path)}&path=edit-me.txt`)).json();
    assert.equal(before.kind, 'text');
    const saved = await fetch(`${base}/file`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ cwd: created.path, path: 'edit-me.txt', content: 'after\n', baseSha1: before.sha1 }),
    });
    assert.equal(saved.status, 200, JSON.stringify(await saved.json()));
    assert.equal(readFileSync(join(created.path, 'edit-me.txt'), 'utf8'), 'after\n');
    assert.equal(readdirSync(created.path).some((name) => name.startsWith('.bw-') && name.endsWith('.tmp')), false,
      'a path-mode save leaves no temporary file behind');
    const conflict = await fetch(`${base}/file`, {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ cwd: created.path, path: 'edit-me.txt', content: 'clobber\n', baseSha1: before.sha1 }),
    });
    assert.equal(conflict.status, 409, 'stale CAS bases are rejected in path mode too');
    assert.equal(readFileSync(join(created.path, 'edit-me.txt'), 'utf8'), 'after\n');
    // hub snapshots compute through the path-mode anchor (stat identity, no pinning)
    const pathModeAuthorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [pathRepo] });
    stateHub = createGitStateHub({
      authorizeTarget: (cwd) => pathModeAuthorizer.authorize(cwd),
      mutations: hostMutationCoordinator,
      onChange: () => {},
    });
    const snapshot = await stateHub.snapshotFor(created.path, { fresh: true });
    assert.equal(snapshot.branch, created.branch, JSON.stringify(snapshot));
    assert.equal(snapshot.managed, true);
    // archive also runs in path mode (no dirfd wrapper off Linux)
    const archived = await archiveWorktree(created.path, { force: true });
    assert.equal(archived.ok, true, JSON.stringify(archived));
    assert.ok(!existsSync(created.path));
    created = null;
    // the real platform is restored and unaffected (dirfd mode back on Linux)
    stable.__setPlatformForTests(null);
    assert.equal(stable.currentPlatform(), process.platform);
    const restoredDetect = await (await fetch(`${base}/detect?path=${encodeURIComponent(pathRepo)}`)).json();
    assert.equal(restoredDetect.ok, true, JSON.stringify(restoredDetect));
    assert.equal(restoredDetect.isGit, true);
  } finally {
    stable.__setPlatformForTests(null);
    if (created) await archiveWorktree(created.path, { force: true }).catch(() => {});
    await stateHub?.dispose().catch(() => {});
    api.dispose();
    server.close();
    await hub.dispose();
  }
});

/* ---------------- worktreesDir configuration (ADR 0017) ----------------
 * The base directory is the only layout constant a profile can set. These
 * cases pin the three claims the documentation makes: the value replaces the
 * built-in base, a relative value is refused rather than guessed, and moving
 * the base leaves earlier managed checkouts outside the managed namespace
 * (which is exactly what the boot-time warning reports).
 */
await test('normalizeWorktreesDir expands ~ and refuses anything not absolute', async () => {
  assert.equal(normalizeWorktreesDir(undefined), null, 'absent config means "use the built-in base"');
  assert.equal(normalizeWorktreesDir(null), null);
  assert.equal(normalizeWorktreesDir(''), null);
  assert.equal(normalizeWorktreesDir('~'), resolve(homedir()));
  assert.equal(normalizeWorktreesDir(`~${sep}bw-wt`), resolve(homedir(), 'bw-wt'));
  assert.equal(
    normalizeWorktreesDir(`${scratch}${sep}custom-base${sep}`),
    resolve(scratch, 'custom-base'),
    'trailing separators are collapsed, so the value compares equal to the managed root',
  );
  // The plugin cannot know the caller's cwd: guessing here is how worktrees end
  // up in a directory nobody looked at.
  assert.throws(() => normalizeWorktreesDir('relative/wt'), /must be an absolute path/);
  assert.throws(() => normalizeWorktreesDir(` ${scratch}`), /must be an absolute path/);
  assert.throws(() => normalizeWorktreesDir(42), /must be a string/);
});

await test('worktreesDir moves creation, listing and validation to the new base', async () => {
  const base = join(scratch, 'custom-base');
  let created = null;
  try {
    configureWorktreesBaseDir(normalizeWorktreesDir(base));
    assert.equal(worktreesRoot(), base);
    created = await createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'configured-base' });
    const expectedGroup = join(base, projectHash(realpathSync(repo)));
    assert.ok(created.path.startsWith(`${expectedGroup}${sep}`), `path under the configured base: ${created.path}`);
    assert.equal(await repoWorktreesRoot(repo), expectedGroup);
    assert.equal((await validateManagedWorktree(created.path)).ok, true, 'the configured base is a managed namespace');
    assert.equal((await listManagedWorktrees(repo)).root, expectedGroup);

    // Moving the base back is the documented consequence: managed identity is
    // namespace membership, so the same checkout stops being managed. The
    // refusal reason depends on whether this repository also has a group root
    // under the new base: absent → `managed-root-unavailable`, present but not
    // holding this path → `outside-managed-root`. Both mean "not managed".
    configureWorktreesBaseDir(null);
    assert.equal(worktreesRoot(), defaultWorktreesRoot());
    const outside = await validateManagedWorktree(created.path);
    assert.equal(outside.ok, false);
    assert.ok(
      ['outside-managed-root', 'managed-root-unavailable'].includes(outside.reason),
      `a checkout outside the current base is not managed: ${outside.reason}`,
    );

    // ... and the boot-time diagnostic can still see it under the old base.
    const stranded = await managedWorktreesUnder(base);
    assert.ok(
      stranded.some((item) => item.path === created.path),
      `the stranded scan reports the checkout under the previous base: ${JSON.stringify(stranded)}`,
    );

    configureWorktreesBaseDir(normalizeWorktreesDir(base));
    const archived = await archiveWorktree(created.path, { force: true });
    assert.equal(archived.ok, true, JSON.stringify(archived));
    created = null;
  } finally {
    if (created) await archiveWorktree(created.path, { force: true }).catch(() => {});
    configureWorktreesBaseDir(null);
  }
});

await test('managedWorktreesUnder finds default-base checkouts and ignores the new base', async () => {
  const base = join(scratch, 'custom-base-empty');
  const keeper = await createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'stranded-keeper' });
  try {
    configureWorktreesBaseDir(normalizeWorktreesDir(base));
    const stranded = await managedWorktreesUnder(defaultWorktreesRoot());
    assert.ok(
      stranded.some((item) => item.path === keeper.path),
      `the default base still holds this checkout: ${JSON.stringify(stranded.map((item) => item.path))}`,
    );
    assert.deepEqual(await managedWorktreesUnder(base), [], 'a freshly configured base holds nothing yet');
    assert.deepEqual(await managedWorktreesUnder(join(scratch, 'never-created')), [], 'a missing base is not an error');
  } finally {
    configureWorktreesBaseDir(null);
    await archiveWorktree(keeper.path, { force: true }).catch(() => {});
  }
});

await test('worktreesDir inside the main checkout is refused before it is created', async () => {
  const nested = join(repo, 'nested-base');
  try {
    configureWorktreesBaseDir(normalizeWorktreesDir(nested));
    await assert.rejects(
      createWorktree({ repoRoot: repo, base: 'main', intent: 'branch-off', branchName: 'nested-base' }),
      /inside the main checkout/,
    );
    assert.equal(existsSync(nested), false, 'the refusal happens before the base directory is created inside the repo');
  } finally {
    configureWorktreesBaseDir(null);
  }
});

/* ------------------------------------------------------------------ *
 * snapshot caching + split emit (ADR 0018, amendments 1-3)
 * ------------------------------------------------------------------ */

await test('diffStat reuses the head/status a compute already read', async () => {
  const dsRepo = join(scratch, 'diffstat-reuse');
  mkdirSync(dsRepo);
  gitInit(dsRepo, '-b', 'main');
  git(dsRepo, 'config', 'user.email', 'test@dsh.local');
  git(dsRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(dsRepo, 'a.txt'), 'alpha\n');
  git(dsRepo, 'add', '-A');
  git(dsRepo, 'commit', '-m', 'initial');
  writeFileSync(join(dsRepo, 'b.txt'), 'one\ntwo\nthree\n'); // untracked
  try {
    const plain = await diffStat(dsRepo, 'main');
    assert.equal(plain.ok, true);
    assert.equal(plain.additions, 3, 'the untracked lines are counted');
    const status = await porcelainStatus(dsRepo);
    const head = await headState(dsRepo);
    const reused = await diffStat(dsRepo, 'main', { status, head });
    assert.deepEqual(reused, plain, 'the handed-in facts produce the same answer');
    // The supplied status is really the one used: with no untracked entries the
    // untracked scan cannot invent the three lines.
    const blind = await diffStat(dsRepo, 'main', { status: { ok: true, entries: [] }, head });
    assert.equal(blind.ok, true);
    assert.equal(blind.additions, 0, 'the caller-supplied status is authoritative');
    // ...and so is the supplied HEAD half: a failed one must short-circuit
    // instead of spawning its own probe.
    const noHead = await diffStat(dsRepo, 'main', { head: { ok: false, error: 'supplied-head-failure' } });
    assert.equal(noHead.ok, false, 'the caller-supplied HEAD verdict is authoritative');
    assert.equal(noHead.error, 'supplied-head-failure');
  } finally {
    rmSync(dsRepo, { recursive: true, force: true });
  }
});

await test('the authorizer memoizes resolved roots and accepts a shared list', async () => {
  const memoRepo = join(scratch, 'memo-repo');
  mkdirSync(memoRepo);
  gitInit(memoRepo, '-b', 'main');
  git(memoRepo, 'config', 'user.email', 'test@dsh.local');
  git(memoRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(memoRepo, 'a.txt'), 'alpha\n');
  git(memoRepo, 'add', '-A');
  git(memoRepo, 'commit', '-m', 'initial');
  try {
    const authorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [memoRepo] });
    const first = await authorizer.registeredRoots();
    const second = await authorizer.registeredRoots();
    assert.equal(first, second, 'the resolved list is reused while the registry snapshot is unchanged');
    const fresh = await authorizer.registeredRoots({ fresh: true });
    assert.notEqual(fresh, first, 'the fresh path re-resolves, so a mutation never reads the memo');
    assert.deepEqual(fresh, first, 'and reaches the same answer');

    // An explicit roots list (one per batch) skips the provider entirely: that
    // is what makes a 37-selector page load cost one registry read, not 37.
    let providerCalls = 0;
    const batchAuthorizer = createWorkspaceAuthorizer({
      workspaceRoots: () => { providerCalls += 1; return []; },
    });
    const authorized = await batchAuthorizer.authorize(memoRepo, { roots: first });
    assert.equal(authorized.ok, true, 'an explicit roots list authorizes a registered root');
    assert.equal(providerCalls, 0, 'the provider is not consulted when the batch already resolved the roots');
  } finally {
    rmSync(memoRepo, { recursive: true, force: true });
  }
});

await test('a pruned target answers its last snapshot while the recompute runs', async () => {
  const keepRepo = join(scratch, 'keep-repo');
  mkdirSync(keepRepo);
  gitInit(keepRepo, '-b', 'main');
  git(keepRepo, 'config', 'user.email', 'test@dsh.local');
  git(keepRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(keepRepo, 'a.txt'), 'alpha\n');
  git(keepRepo, 'add', '-A');
  git(keepRepo, 'commit', '-m', 'initial');
  const authorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [keepRepo] });
  const hub = createGitStateHub({
    authorizeTarget: (cwd) => authorizer.authorize(cwd),
    // Test seams: production prunes on a three-minute timer against a live
    // `lastAccess`, and a cold compute on CI (especially Windows) can outlast
    // any small window. Drive the boundary explicitly instead of racing it.
    targetTtlMs: 0,
    pruneIntervalMs: 600000,
    lastKnownTtlMs: 60000,
  });
  try {
    const computed = await hub.snapshotFor(keepRepo);
    assert.equal(computed.branch, 'main');
    assert.equal(hub.stats().lastKnown, 0, 'nothing is retained while the target is live');
    hub.pruneNow();
    assert.equal(hub.stats().targets, 0, 'the idle target was pruned');
    assert.equal(hub.stats().lastKnown, 1, 'its last snapshot was retained');
    assert.equal(hub.peek(keepRepo), null, 'the live cache is empty again');

    const reopened = await hub.snapshotsFast([keepRepo]);
    assert.equal(reopened.byCwd[keepRepo]?.branch, 'main', 'the retained snapshot is answered immediately');
    assert.equal(reopened.byCwd[keepRepo]?.isGit, true);
    assert.deepEqual(reopened.pending, [keepRepo], 'and the recompute that supersedes it is already scheduled');

    // Let the scheduled recompute finish before mutating the checkout (a
    // concurrent `git status` could hold the index lock), then prove it
    // supersedes the retained answer.
    await hub.snapshotFor(keepRepo);
    git(keepRepo, 'checkout', '-b', 'after-reopen');
    const superseded = await hub.snapshotFor(keepRepo, { fresh: true });
    assert.equal(superseded.branch, 'after-reopen', 'the fresh compute is the authority');
  } finally {
    await hub.dispose();
    // recursive watch children close on the next ticks, not synchronously
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    rmSync(keepRepo, { recursive: true, force: true });
  }
});

await test('a replaced checkout does not inherit the retained snapshot', async () => {
  const swapRepo = join(scratch, 'swap-repo');
  mkdirSync(swapRepo);
  gitInit(swapRepo, '-b', 'main');
  git(swapRepo, 'config', 'user.email', 'test@dsh.local');
  git(swapRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(swapRepo, 'a.txt'), 'alpha\n');
  git(swapRepo, 'add', '-A');
  git(swapRepo, 'commit', '-m', 'initial');
  const authorizer = createWorkspaceAuthorizer({ workspaceRoots: () => [swapRepo] });
  const hub = createGitStateHub({
    authorizeTarget: (cwd) => authorizer.authorize(cwd),
    targetTtlMs: 0,
    pruneIntervalMs: 600000,
  });
  try {
    await hub.snapshotFor(swapRepo);
    hub.pruneNow();
    assert.equal(hub.stats().targets, 0, 'the target was pruned');
    assert.equal(hub.stats().lastKnown, 1);
    // Same spelling, different directory: the dev/ino proof is the whole safety
    // argument for serving a retained answer.
    rmSync(swapRepo, { recursive: true, force: true });
    mkdirSync(swapRepo);
    const reopened = await hub.snapshotsFast([swapRepo]);
    assert.equal(Object.hasOwn(reopened.byCwd, swapRepo), false,
      'a replaced checkout is "nothing known", not the previous repository\'s branch');
    assert.deepEqual(reopened.pending, [swapRepo]);
  } finally {
    await hub.dispose();
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    rmSync(swapRepo, { recursive: true, force: true });
  }
});

await test('the git half of a snapshot is emitted before the forge round trip', async () => {
  if (FAKE_GH_POSIX_ONLY) return skipped(FAKE_GH_POSIX_ONLY);
  const splitRepo = join(scratch, 'split-repo');
  mkdirSync(splitRepo);
  gitInit(splitRepo, '-b', 'main');
  git(splitRepo, 'config', 'user.email', 'test@dsh.local');
  git(splitRepo, 'config', 'user.name', 'DSH Test');
  writeFileSync(join(splitRepo, 'a.txt'), 'alpha\n');
  git(splitRepo, 'add', '-A');
  git(splitRepo, 'commit', '-m', 'initial');
  git(splitRepo, 'remote', 'add', 'origin', 'https://github.com/acme/widget.git');
  invalidateGhAuth();
  const emitted = [];
  const hub = createGitStateHub({ onChange: (snapshot) => emitted.push({ snapshot, at: Date.now() }) });
  process.env.FAKE_GH_SLOW_PR = '1';
  try {
    const final = await hub.snapshotFor(splitRepo, { fresh: true });
    assert.ok(emitted.length >= 2, `two frames — git half, then forge half (saw ${emitted.length})`);
    const first = emitted[0].snapshot;
    assert.equal(first.branch, 'main', 'the first frame already carries the branch');
    assert.equal(first.forgeAuth, 'pending', 'the first frame says the forge half is still pending');
    assert.equal(first.pr, null, 'no PR in the first frame');
    assert.equal(first.diffStat !== null, true, 'the first frame already carries the DiffStat');
    const last = emitted[emitted.length - 1].snapshot;
    assert.ok(last.at >= first.at, 'the frames are ordered');
    assert.ok(emitted[emitted.length - 1].at - emitted[0].at >= 250,
      'the forge half landed a round trip after the git half, not before it');
    assert.equal(final.forgeAuth, 'ok', 'the final snapshot carries the forge answer');
    assert.equal(final.pr && final.pr.number, 12, 'and the PR it found');
    assert.equal(hub.peek(splitRepo).forgeAuth, 'ok', 'the stored snapshot is the final one');
    assert.equal(hub.peek(splitRepo).pr.number, 12);
  } finally {
    delete process.env.FAKE_GH_SLOW_PR;
    await hub.dispose();
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    rmSync(splitRepo, { recursive: true, force: true });
  }
});

/* ---------------- host split (0.4.0): four rows lease one runtime ----------------
 * The 0.3.x suite exercised one plugin that owned the hub, the authorizer and
 * the single webServer prefix route. 0.4.0 ships four Loader rows that can be
 * switched independently, so these cases mount the real feature entries
 * against a fake Cordis context and prove the two invariants the split must not
 * lose: the prefix route/data plane exists once per root, and a row that is not
 * mounted contributes no routes (404 before any authorization work).
 */
const HOST_ROWS = [
  { id: 'bw-diff', spec: '../packages/diff/lib/index.js', groups: ['diff', 'file', 'actions', 'archive'] },
  { id: 'bw-worktree', spec: '../packages/worktree/lib/index.js', groups: ['worktree'] },
  { id: 'bw-status', spec: '../packages/status/lib/index.js', groups: ['status'] },
  { id: 'bw-forge', spec: '../packages/forge/lib/index.js', groups: [] },
];

// One representative route per group: 200 when the group is enabled, the
// disabled-feature 404 when it is not. The paths are the ones the browser
// surfaces actually call.
const HOST_GROUP_PROBE = {
  data: () => `/detect?path=${encodeURIComponent(repo)}`,
  diff: () => `/diff?cwd=${encodeURIComponent(repo)}`,
  file: () => `/file?cwd=${encodeURIComponent(repo)}&path=a.txt`,
  actions: () => `/actions?cwd=${encodeURIComponent(repo)}`,
  archive: () => `/worktrees/deferred?cwd=${encodeURIComponent(repo)}`,
  worktree: () => `/branches?cwd=${encodeURIComponent(repo)}`,
  status: () => '/worktree-workspaces',
};

// The catalogue is the contract: every advertised "METHOD /path" must resolve
// back to its group, or the isolation case below would assert against the wrong
// owner without failing.
for (const [group, routes] of Object.entries(API_GROUPS)) {
  for (const route of routes) {
    const [method, sub] = route.split(' ');
    assert.equal(groupForPath(method, sub), group, `${route} must belong to ${group}`);
  }
}
assert.equal(groupForPath('GET', '/no-such-route'), null, 'unknown paths are not a feature group');

/**
 * The smallest fake Cordis context a feature row can mount into. `ctx.root`
 * is the engine's WeakMap key; the effect list mirrors `ctx.effect` (which
 * executes its factory immediately in Cordis — the runner below does that),
 * and `webServer.register` counts registrations so duplicate-route failures
 * are visible as a number, not a swallowed throw.
 */
function createHostContext({ withWebServer = true, registerThrows = false, rows = [{ workspaceId: 'host-ws', path: repo }] } = {}) {
  const effects = [];
  const registrations = [];
  const unregistrations = [];
  let registerCalls = 0;
  const webServer = withWebServer ? {
    register(route) {
      registerCalls += 1;
      if (registerThrows) throw new Error('duplicate route');
      assert.equal(route.kind, 'prefix', 'the host mounts one prefix handler');
      assert.equal(route.path, API_PREFIX, 'the prefix path stays /better-workspaces/api');
      registrations.push(route);
      return () => { unregistrations.push(route); };
    },
    registerFallback() {
      return () => {};
    },
    tapIndex(fn) {
      assert.equal(typeof fn, 'function');
      return () => {};
    },
  } : null;
  const registry = {
    list: () => rows,
    create: async (path, title) => {
      const row = { workspaceId: `host-created-${rows.length}`, path, title };
      rows.push(row);
      return row;
    },
    delete: async () => true,
  };
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer ?? undefined;
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessions') return { list: async () => [] };
      return undefined;
    },
    on() {
      return () => {};
    },
    effect(factory, label) {
      effects.push({ factory, label });
    },
    logger: { warn() {}, error() {}, info() {} },
  };
  ctx.root = ctx;
  return { ctx, effects, registrations, unregistrations, registry, registerCalls: () => registerCalls };
}

/** `apply()` one row, then run the effect factories it registered. Returns an idempotent async disposer. */
async function applyHostRow(host, entry, config) {
  const start = host.effects.length;
  entry.apply(host.ctx, config);
  const disposers = [];
  try {
    for (let index = start; index < host.effects.length; index += 1) {
      const disposer = host.effects[index].factory();
      if (typeof disposer === 'function') disposers.push(disposer);
    }
  } catch (error) {
    // Cordis would dispose the row's earlier effects on a throw; mirror that.
    for (const dispose of [...disposers].reverse()) {
      try { await dispose(); } catch { /* the original failure is the report */ }
    }
    throw error;
  }
  let disposed = false;
  return async () => {
    if (disposed) return;
    disposed = true;
    // Cordis disposes a fiber's effects in reverse registration order.
    for (const dispose of [...disposers].reverse()) await dispose();
  };
}

/** Serve the registered prefix route on a loopback port for one case. */
async function startHostServer(host) {
  const route = host.registrations[0];
  assert.ok(route, 'the runtime did not register its prefix route');
  const server = http.createServer((req, res) => route.handler(req, res));
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  return {
    base: `http://127.0.0.1:${server.address().port}${API_PREFIX}`,
    close: () => new Promise((resolveClose) => {
      // fetch keeps its sockets alive; without this, close() waits for an idle
      // keep-alive connection and the case hangs instead of failing.
      server.closeAllConnections?.();
      server.close(resolveClose);
    }),
  };
}

/** Read the first SSE frame of `GET /events`, then leave the handler free to dispose. */
function openHostEventStream(url) {
  return new Promise((resolveStream, rejectStream) => {
    const request = http.get(url, (response) => {
      let received = '';
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (error) {
          response.destroy();
          request.destroy();
          rejectStream(error);
          return;
        }
        resolveStream({
          status: response.statusCode,
          contentType: response.headers['content-type'],
          body: received,
          close: () => {
            response.destroy();
            request.destroy();
          },
        });
      };
      response.on('data', (chunk) => {
        received += chunk.toString('utf8');
        if (received.includes(':connected')) finish(null);
      });
      response.on('error', () => finish(new Error('event stream failed before its first frame')));
      response.on('end', () => finish(new Error(`event stream ended before its first frame: ${JSON.stringify(received)}`)));
    });
    request.on('error', rejectStream);
    request.setTimeout(10000, () => {
      request.destroy();
      rejectStream(new Error('event stream timed out'));
    });
  });
}

await test('host split: each feature row mounts alone and gates only its own route groups', async () => {
  for (const row of HOST_ROWS) {
    const host = createHostContext();
    let disposeRow = null;
    let server = null;
    try {
      const entry = await import(row.spec);
      assert.equal(entry.name, row.id, `${row.spec} must export the row id as name`);
      assert.deepEqual([...(entry.inject ?? [])], ['webServer', 'workspaceRegistry'],
        `${row.id} must wait for the web server and the authorization registry`);
      disposeRow = await applyHostRow(host, entry, undefined);
      assert.equal(host.registerCalls(), 1, `${row.id} mounts exactly one prefix route`);
      server = await startHostServer(host);
      const enabled = new Set(['data', ...row.groups]);
      for (const group of Object.keys(API_GROUPS)) {
        const response = await fetch(server.base + HOST_GROUP_PROBE[group]());
        const body = await response.json().catch(() => null);
        if (enabled.has(group)) {
          assert.equal(response.status, 200, `${row.id}: claimed ${group} route answered ${response.status} ${JSON.stringify(body)}`);
          assert.equal(body?.ok, true, `${row.id}: claimed ${group} route must answer normally`);
        } else {
          assert.equal(response.status, 404, `${row.id}: unclaimed ${group} route must be disabled`);
          assert.deepEqual(body, { ok: false, error: 'feature module disabled' },
            `${row.id}: a disabled group is a feature-module 404, not an authorization answer`);
        }
      }
    } finally {
      await disposeRow?.();
      await server?.close();
    }
    assert.equal(host.unregistrations.length, 1, `${row.id}: the last lease unregisters the prefix`);
  }
});

await test('host split: the four rows share one prefix route and the always-on data plane', async () => {
  const host = createHostContext();
  const disposers = [];
  let server = null;
  let stream = null;
  try {
    for (const row of HOST_ROWS) {
      const entry = await import(row.spec);
      disposers.push(await applyHostRow(host, entry, undefined));
    }
    assert.equal(host.registerCalls(), 1, 'four rows must not register four prefix routes');
    assert.equal(host.registrations.length, 1);
    server = await startHostServer(host);

    // The data plane is not owned by any one row: with all four mounted it is
    // live, and it is still live with only the route-less row mounted (case 1).
    const detects = await fetch(`${server.base}/detect?path=${encodeURIComponent(repo)}`);
    assert.equal(detects.status, 200);
    assert.equal((await detects.json()).isGit, true, 'the always-on data plane answers');

    stream = await openHostEventStream(`${server.base}/events`);
    assert.equal(stream.status, 200);
    assert.match(String(stream.contentType), /text\/event-stream/);
    assert.match(stream.body, /:connected/, 'the SSE data plane is served by the shared route');

    // Disposing one row removes exactly its groups; the prefix and the other
    // rows stay mounted.
    const [disposeDiff, disposeWorktree] = disposers;
    await disposeDiff();
    const disabledDiff = await fetch(`${server.base}/diff?cwd=${encodeURIComponent(repo)}`);
    assert.equal(disabledDiff.status, 404);
    assert.deepEqual(await disabledDiff.json(), { ok: false, error: 'feature module disabled' },
      'disposing bw-diff disables its whole group set');
    const disabledFile = await fetch(`${server.base}/file?cwd=${encodeURIComponent(repo)}&path=a.txt`);
    assert.equal(disabledFile.status, 404, 'sibling groups of the disposed row are disabled too');
    const worktreeAlive = await fetch(`${server.base}/branches?cwd=${encodeURIComponent(repo)}`);
    assert.equal(worktreeAlive.status, 200, 'a remaining row keeps its own route');
    const statusAlive = await fetch(`${server.base}/worktree-workspaces`);
    assert.equal(statusAlive.status, 200);
    assert.equal(host.unregistrations.length, 0, 'disposing rows must not unregister the shared prefix');

    await disposeWorktree();
    const worktreeGone = await fetch(`${server.base}/branches?cwd=${encodeURIComponent(repo)}`);
    assert.equal(worktreeGone.status, 404);
    const statusStillAlive = await fetch(`${server.base}/worktree-workspaces`);
    assert.equal(statusStillAlive.status, 200);
    assert.equal(host.unregistrations.length, 0);
  } finally {
    stream?.close();
    for (const dispose of [...disposers].reverse()) await dispose();
    await server?.close();
  }
  assert.equal(host.unregistrations.length, 1, 'the last row disposal unregisters the prefix exactly once');
});

await test('host split: the last runtime lease unregisters once and disposes the hub', async () => {
  const host = createHostContext();
  const intervals = new Set();
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (...args) => {
    const token = originalSetInterval(...args);
    intervals.add(token);
    return token;
  };
  globalThis.clearInterval = (token) => {
    intervals.delete(token);
    return originalClearInterval(token);
  };
  let first = null;
  let second = null;
  try {
    first = acquireRuntime(host.ctx, {});
    second = acquireRuntime(host.ctx, {});
    assert.equal(host.registerCalls(), 1, 'two leases share one runtime and one prefix route');
    assert.equal(first.hub, second.hub, 'two leases in one process must share one git-state hub');
    assert.equal(first.cleanup, second.cleanup, 'and one cleanup function');
    assert.ok(intervals.size >= 4, `the hub and API start their housekeeping intervals (saw ${intervals.size})`);
    first.release();
    assert.equal(host.unregistrations.length, 0, 'a release with another lease left keeps the route mounted');
    assert.ok(intervals.size >= 4, 'and keeps the hub alive');
    await second.release();
    assert.equal(host.unregistrations.length, 1, 'the last release unregisters the prefix exactly once');
    assert.equal(intervals.size, 0, 'the last release disposes the hub and API timers');
    second.release();
    first.release();
    assert.equal(host.unregistrations.length, 1, 'releasing an already-released lease is a no-op');
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    await first?.release?.();
    await second?.release?.();
  }
});

await test('host split: conflicting worktreesDir across rows fails the mount by name', async () => {
  const configured = join(scratch, 'host-worktrees');
  const conflicting = join(scratch, 'host-worktrees-other');
  const host = createHostContext({ withWebServer: false });
  let first = null;
  let second = null;
  let third = null;
  try {
    // A row without the key pins nothing: bw-diff mounts first in a real
    // profile, while the config is written on bw-worktree.
    first = acquireRuntime(host.ctx, {});
    second = acquireRuntime(host.ctx, { worktreesDir: configured });
    assert.equal(worktreesRoot(), resolve(configured), 'the first non-null worktreesDir fixes the base');
    third = acquireRuntime(host.ctx, { worktreesDir: configured });
    assert.throws(
      () => acquireRuntime(host.ctx, { worktreesDir: conflicting }),
      /worktreesDir/,
      'two rows disagreeing about the managed namespace must fail the mount loudly',
    );
    assert.throws(
      () => acquireRuntime(host.ctx, { worktreeDir: configured }),
      /unknown plugin config key/,
      'a misspelled key must fail loudly: ignoring it would move worktrees silently',
    );
    assert.equal(worktreesRoot(), resolve(configured), 'a refused config cannot change the fixed base');
  } finally {
    await third?.release?.();
    await second?.release?.();
    await first?.release?.();
    configureWorktreesBaseDir(null);
  }
});

rmSync(scratch, { recursive: true, force: true });

// Report a leaked handle and exit on purpose. A finished suite must never turn
// into a job that waits out its timeout: on a GitHub Windows runner every case
// had reported within 17 s, then the process sat on the event loop for the next
// 44 minutes until the job was cancelled. Naming the residue here is what makes
// the next occurrence a one-minute diagnosis instead of an afternoon.
const IGNORED_HANDLES = new Set(['Socket', 'WriteStream', 'ReadStream', 'Pipe', 'TTY']);
const residue = [...new Set((process._getActiveHandles?.() ?? [])
  .map((handle) => handle?.constructor?.name ?? 'unknown')
  .filter((name) => !IGNORED_HANDLES.has(name)))];
const summary = [...results, `SMOKE: ${process.exitCode ? 'FAILED' : 'ALL PASS'}`];
if (residue.length > 0) summary.push(`SMOKE: handles still open at exit: ${residue.join(', ')}`);
// The callback runs once the pipe has flushed, so CI never loses the report.
process.stdout.write(`${summary.join('\n')}\n`, () => process.exit(process.exitCode ?? 0));
