/**
 * api/routes/worktree.js — the worktree lifecycle (owner: bw-worktree) plus the
 * archive saga's recovery routes (owner: bw-diff).
 *
 * Creation, archiving and finalization all take the repository-family mutation
 * gate; the two recovery *reads* (`GET /worktrees/deferred`) deliberately do
 * not, because ADR 0011 only serializes mutations and a listing queued behind a
 * slow deletion used to take over a minute. The listing still re-proves the
 * same authorization, so it is stale at worst, never unsound.
 */
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import {
  currentBranchInfo,
  listBranches,
  listWorktreesRaw,
  originUrl,
  resolveDefaultBranch,
  runGit,
} from '../../git.js';
import {
  archiveWorktree,
  claimWorktreeCreationSource,
  completeWorkspaceDeletion,
  createWorktree,
  deferredWorkspaceDeletion,
  findWorktreeCreation,
  isValidCreationTxId,
  listDeferredWorkspaceDeletions,
  listManagedWorktrees,
  prepareManagedRoot,
  prepareWorkspaceDeletion,
  recoverPendingTransactions,
  releaseWorktreeCreationSource,
  validateWorktreeSelectors,
} from '../../worktree.js';
import { forgeRepositoryKey } from '../../forge.js';
import { ApiError } from '../http.js';

export function createWorktreeRoutes(api) {
  const {
    sendJson,
    readBody,
    authorizeGit,
    withStableRoot,
    assertAuthorizationCurrent,
    authorizer,
    mutations,
    mutationKeyFor,
    sameAuthorization,
    workspaceForPath,
    resolveForgeIdentity,
    assertArchiveAllowed,
    convergeArchivedWorkspace,
    ensureCreatedWorkspace,
    assertCreationSource,
    deleteWorkspace,
    cleanup,
    resolvePull,
    hub,
    worktreeFailureStatus,
  } = api;
  return {
    'GET /branches': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd, { allowNonGit: true });
      if (!auth) return;
      const payload = await withStableRoot(auth, async (stableCwd) => {
        if (auth.gitBoundary === 'none') return { ok: true, isGit: false, branches: [] };
        const [branches, defaultBranch, branchInfo] = await Promise.all([
          listBranches(stableCwd),
          resolveDefaultBranch(stableCwd),
          currentBranchInfo(stableCwd),
        ]);
        return {
          ok: true,
          isGit: true,
          defaultBranch,
          current: branchInfo.branch,
          branches: branches.map((b) => ({ ...b, current: b.name === branchInfo.branch })),
        };
      }, { pinGit: true });
      return sendJson(res, 200, payload);
    },
    'GET /worktrees': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd, { allowNonGit: true });
      if (!auth) return;
      if (auth.gitBoundary === 'none') return sendJson(res, 200, { ok: true, isGit: false, items: [] });
      const raw = await withStableRoot(auth, (stableCwd) => listWorktreesRaw(stableCwd), { pinGit: true });
      const result = await listManagedWorktrees(auth.cwd, auth.cwd, { mainRepoRoot: auth.mainRepoRoot, raw });
      const items = [];
      for (const item of result.items) {
        const itemAuth = await authorizer.authorize(item.path);
        if (itemAuth.ok && itemAuth.gitBoundary === 'root') items.push({ ...item, path: itemAuth.cwd });
      }
      const mainAuth = await authorizer.authorize(result.mainRepoRoot);
      await assertAuthorizationCurrent(auth);
      return sendJson(res, 200, {
        ok: true,
        mainRepoRoot: mainAuth.ok && mainAuth.gitBoundary === 'root' ? mainAuth.cwd : null,
        root: mainAuth.ok && mainAuth.gitBoundary === 'root' ? result.root : null,
        items,
      });
    },
    'POST /worktrees': async (req, res, rc) => {
      const { signal } = rc;
      // A creation mutates: its authorization takes the repository-family gate
      // key, so it must re-discover instead of trusting the read cache
      // (ADR 0011, ADR 0013 Amendment 1).
      const body = await readBody(req, signal);
      if (typeof body.cwd !== 'string' || body.cwd === '') {
        return sendJson(res, 400, { ok: false, error: 'cwd required', message: 'cwd required' });
      }
      const auth = await authorizeGit(res, body.cwd, { fresh: true });
      if (!auth) return;
      if ((body.base !== undefined && typeof body.base !== 'string')
        || (body.branchName !== undefined && typeof body.branchName !== 'string')
        || (body.slug !== undefined && typeof body.slug !== 'string')
        || (body.sourceTitle !== undefined && typeof body.sourceTitle !== 'string')
        || (body.txId !== undefined && !isValidCreationTxId(body.txId))
        || (body.sourceSessionId !== undefined && (typeof body.sourceSessionId !== 'string'
          || !/^[A-Za-z0-9_-]{8,120}$/.test(body.sourceSessionId)))
        || ((body.txId === undefined) !== (body.sourceSessionId === undefined))
        || (body.intent !== undefined && !['checkout', 'branch-off'].includes(body.intent))) {
        return sendJson(res, 400, { ok: false, error: 'invalid worktree request' });
      }
      if (body.pull !== undefined && (!body.pull || !Number.isSafeInteger(body.pull.number)
        || body.pull.number <= 0 || typeof body.pull.host !== 'string' || body.pull.host === ''
        || typeof body.pull.owner !== 'string' || body.pull.owner === ''
        || typeof body.pull.repo !== 'string' || body.pull.repo === ''
        || typeof body.pull.headRef !== 'string' || body.pull.headRef === ''
        || (body.pull.baseRef !== undefined && body.pull.baseRef !== null && typeof body.pull.baseRef !== 'string')
        || (body.pull.forkOwner !== undefined && body.pull.forkOwner !== null && typeof body.pull.forkOwner !== 'string'))) {
        return sendJson(res, 400, { ok: false, error: 'invalid pull request selector' });
      }
      let pull = body.pull
        ? {
            host: body.pull.host,
            owner: body.pull.owner,
            repo: body.pull.repo,
            number: body.pull.number,
            headRef: body.pull.headRef,
            baseRef: typeof body.pull.baseRef === 'string' && body.pull.baseRef !== '' ? body.pull.baseRef : null,
            forkOwner: typeof body.pull.forkOwner === 'string' && body.pull.forkOwner !== '' ? body.pull.forkOwner : null,
          }
        : null;
      const intent = pull ? 'pr-checkout' : body.intent === 'branch-off' ? 'branch-off' : 'checkout';
      const creationTxId = typeof body.txId === 'string' ? body.txId : null;
      const creationFingerprint = creationTxId
        ? createHash('sha256').update(JSON.stringify({
            cwd: auth.cwd,
            base: body.base ?? null,
            branchName: body.branchName ?? null,
            slug: body.slug ?? null,
            sourceTitle: body.sourceTitle ?? null,
            sourceSessionId: body.sourceSessionId ?? null,
            intent,
            pull,
          })).digest('hex')
        : null;
      try {
        validateWorktreeSelectors({ base: body.base, branchName: body.branchName, intent, pull });
      } catch (error) {
        return sendJson(res, 422, {
          ok: false,
          error: error.message,
          ...(creationTxId ? { txId: creationTxId, txState: 'absent' } : {}),
        });
      }
      if (creationTxId && assertCreationSource) {
        try {
          await assertCreationSource(body.sourceSessionId, auth.cwd);
        } catch (error) {
          return sendJson(res, 409, {
            ok: false,
            error: 'creation_source_changed',
            message: String(error?.message ?? error),
            txId: creationTxId,
            txState: 'absent',
          });
        }
      }
      if (creationTxId) {
        const replay = await mutations.run(`git:${auth.mainRepoRoot}`, async () => {
          const current = await assertAuthorizationCurrent(auth);
          return withStableRoot(current, async () => {
            // Adopt a managed root that predates the owner record before
            // resolving the transaction: the resolver verifies ownership
            // without creating, so a legacy root would otherwise be reported
            // as replaced and every txId-carrying creation would 409 forever.
            await prepareManagedRoot(current.mainRepoRoot);
            await recoverPendingTransactions(current.mainRepoRoot);
            const found = await findWorktreeCreation(current.mainRepoRoot, creationTxId, creationFingerprint);
            if (found.status === 'committed') {
              found.result = await ensureCreatedWorkspace(found.result, body.sourceTitle, {
                mainRepoRoot: current.mainRepoRoot,
                txId: creationTxId,
                fingerprint: creationFingerprint,
              });
            } else if (found.status === 'retired' && body.sourceSessionId) {
              await releaseWorktreeCreationSource(
                current.mainRepoRoot,
                body.sourceSessionId,
                creationTxId,
                creationFingerprint,
              );
            }
            return found;
          });
        }, { signal: signal });
        if (replay.status === 'committed') {
          return sendJson(res, 200, { ok: true, replayed: true, txId: creationTxId, ...replay.result });
        }
        if (replay.status === 'retired') {
          return sendJson(res, 410, {
            ok: false,
            error: 'transaction_retired',
            txState: 'retired',
            txId: creationTxId,
            ...replay.result,
          });
        }
        if (replay.status !== 'absent') {
          return sendJson(res, 409, {
            ok: false,
            error: replay.status === 'pending' ? 'transaction_pending' : 'transaction_conflict',
            txId: creationTxId,
            ...(replay.path ? { path: replay.path } : {}),
            ...(replay.reason ? { reason: replay.reason } : {}),
          });
        }
      }
      if (pull) {
        const actualIdentity = await resolveForgeIdentity(auth.cwd);
        if (!actualIdentity || forgeRepositoryKey(actualIdentity) !== forgeRepositoryKey(pull)) {
          return sendJson(res, 409, {
            ok: false,
            error: 'repository identity changed',
            ...(creationTxId ? { txId: creationTxId, txState: 'absent' } : {}),
          });
        }
        const detail = await resolvePull({ cwd: auth.cwd, identity: actualIdentity, number: pull.number, kind: 'change_request', signal: signal });
        if (!detail?.ok) {
          const status = detail?.reason === 'not_found'
            ? 404
            : ['cli_missing', 'unauthenticated'].includes(detail?.authState)
              ? 503
              : 502;
          return sendJson(res, status, {
            ok: false,
            error: 'pull request verification failed',
            message: detail?.message,
            ...(creationTxId ? { txId: creationTxId, txState: 'absent' } : {}),
          });
        }
        const item = detail.item;
        if (item?.kind !== 'change_request' || item.number !== pull.number
          || typeof item.headRefName !== 'string' || item.headRefName === ''
          || typeof item.fork !== 'boolean'
          || typeof item.headRefOid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(item.headRefOid)
          || typeof item.host !== 'string' || typeof item.owner !== 'string' || typeof item.repo !== 'string'
          || (item.fork && (typeof item.headOwnerLogin !== 'string' || item.headOwnerLogin === ''))) {
          return sendJson(res, 502, {
            ok: false,
            error: 'forge returned invalid pull request identity',
            ...(creationTxId ? { txId: creationTxId, txState: 'absent' } : {}),
          });
        }
        pull = {
          number: item.number,
          headRef: item.headRefName,
          baseRef: typeof item.baseRefName === 'string' && item.baseRefName !== '' ? item.baseRefName : null,
          forkOwner: item.fork ? item.headOwnerLogin : null,
          headSha: item.headRefOid,
          host: item.host,
          owner: item.owner,
          repo: item.repo,
        };
        try {
          validateWorktreeSelectors({ intent: 'pr-checkout', pull, requireVerifiedPull: true });
        } catch {
          return sendJson(res, 502, {
            ok: false,
            error: 'forge returned unsafe pull request identity',
            ...(creationTxId ? { txId: creationTxId, txState: 'absent' } : {}),
          });
        }
      }
      const verifiedPull = pull;
      const mainRoot = auth.mainRepoRoot;
      try {
        const created = await mutations.run(`git:${mainRoot}`, async () => {
          const current = await assertAuthorizationCurrent(auth);
          return withStableRoot(current, async (stableRoot) => {
            if (creationTxId && body.sourceSessionId) {
              await claimWorktreeCreationSource(
                current.mainRepoRoot,
                body.sourceSessionId,
                creationTxId,
                creationFingerprint,
              );
            }
            // Give origin refs one bounded freshness attempt while holding
            // both the family gate and the authorized root dirfd.
            try {
              if (await originUrl(stableRoot)) {
                await runGit(['fetch', 'origin', '--prune'], { cwd: stableRoot, timeout: 4000 });
              }
            } catch {
              /* fetch is best-effort; creation proceeds regardless */
            }
            const createdWorktree = await createWorktree({
              repoRoot: stableRoot,
              base: body.base || undefined,
              intent,
              branchName: body.branchName || undefined,
              slug: body.slug || undefined,
              sourceTitle: typeof body.sourceTitle === 'string' ? body.sourceTitle : undefined,
              pull: verifiedPull,
              creationTxId,
              creationFingerprint,
            });
            return ensureCreatedWorkspace(createdWorktree, body.sourceTitle, creationTxId ? {
              mainRepoRoot: current.mainRepoRoot,
              txId: creationTxId,
              fingerprint: creationFingerprint,
            } : null);
          }, { pinGit: true });
        }, { signal: signal });
        try {
          await assertAuthorizationCurrent(auth);
          await hub.invalidate(auth.cwd);
        } catch {
          /* a rebound selector must not refresh the replacement workspace */
        }
        return sendJson(res, created.replayed ? 200 : 201, {
          ok: true,
          ...(creationTxId ? { txId: creationTxId } : {}),
          ...created,
        });
      } catch (error) {
        if (creationTxId && body.sourceSessionId
          && !['WORKTREE_TX_PENDING', 'WORKTREE_SOURCE_CONFLICT'].includes(error?.code)) {
          try {
            const state = await mutations.run(`git:${mainRoot}`, async () => {
              const current = await assertAuthorizationCurrent(auth);
              await prepareManagedRoot(current.mainRepoRoot);
              const found = await findWorktreeCreation(current.mainRepoRoot, creationTxId, creationFingerprint);
              if (found.status === 'absent') {
                await releaseWorktreeCreationSource(
                  current.mainRepoRoot,
                  body.sourceSessionId,
                  creationTxId,
                  creationFingerprint,
                );
              }
              return found.status;
            });
            if (state === 'absent') error.txState = 'absent';
          } catch { /* an uncertain transaction must retain its source claim */ }
        }
        const message = String(error?.message ?? error).slice(0, 600);
        const status = error?.code === 'ABORT_ERR'
          ? 499
          : ['WORKTREE_TX_PENDING', 'WORKTREE_TX_CONFLICT', 'WORKTREE_SOURCE_CONFLICT'].includes(error?.code)
            ? 409
            : /not allowed|does not exist|requires|cannot resolve|not a git repository|did not resolve to a commit/.test(message) ? 422 : 502;
        return sendJson(res, status, {
          ok: false,
          ...(error?.code === 'WORKTREE_TX_PENDING' ? { error: 'transaction_pending', txId: creationTxId } : {}),
          ...(error?.code === 'WORKTREE_TX_CONFLICT' ? { error: 'transaction_conflict', txId: creationTxId } : {}),
          // The admission refusal is typed so the client can render its own
          // copy instead of surfacing this Host text verbatim.
          ...(error?.code === 'WORKTREE_SOURCE_CONFLICT' ? { error: 'source_conflict' } : {}),
          ...(error?.previous ? { previous: error.previous } : {}),
          ...(error?.txState ? { txState: error.txState, txId: creationTxId } : {}),
          message,
        });
      }
    },
    'POST /worktrees/archive': async (req, res, rc) => {
      const { signal } = rc;
      const body = await readBody(req, signal);
      if (typeof body.path !== 'string' || body.path === '') {
        return sendJson(res, 400, { ok: false, error: 'path required' });
      }
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'force must be boolean' });
      }
      if (body.deferWorkspaceDelete !== undefined && typeof body.deferWorkspaceDelete !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'deferWorkspaceDelete must be boolean' });
      }
      const auth = await authorizeGit(res, body.path, { fresh: true });
      if (!auth) return;
      const workspaceRecord = await workspaceForPath(auth.cwd);
      const workspaceId = workspaceRecord?.workspaceId ?? null;
      const result = await mutations.run(mutationKeyFor(auth), async () => {
        const current = await assertAuthorizationCurrent(auth);
        return withStableRoot(current, async (stableRoot) => {
          const currentWorkspace = await workspaceForPath(current.cwd);
          if ((currentWorkspace?.workspaceId ?? null) !== workspaceId) {
            throw new ApiError(409, 'workspace ownership changed before archive');
          }
          await assertArchiveAllowed(workspaceId, current.cwd);
          const deferred = body.deferWorkspaceDelete === true;
          const deletionJournal = workspaceId !== null
            ? await prepareWorkspaceDeletion(current.mainRepoRoot, stableRoot, workspaceId, {
                deferred,
                sessionIds: currentWorkspace?.sessionIds || [],
              })
            : null;
          const archived = await archiveWorktree(stableRoot, {
            force: Boolean(body.force),
            beforeRemove: () => assertArchiveAllowed(workspaceId, current.cwd),
          });
          if (deferred && deletionJournal) {
            if (!archived.ok && !archived.partial) {
              await completeWorkspaceDeletion(deletionJournal);
              return archived;
            }
            return {
              ...archived,
              workspaceId,
              workspaceSessionIds: currentWorkspace?.sessionIds || [],
              workspaceDeletionToken: basename(deletionJournal),
              workspaceDeletionDeferred: true,
            };
          }
          return convergeArchivedWorkspace(archived, workspaceId, deletionJournal, currentWorkspace?.sessionIds);
        });
      }, { signal: signal });
      return sendJson(res, result.ok ? 200 : worktreeFailureStatus(result), result);
    },
    'GET /worktrees/deferred': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd);
      if (!auth) return;
      if (auth.kind !== 'workspace' || auth.gitBoundary !== 'root' || auth.cwd !== auth.mainRepoRoot) {
        return sendJson(res, 403, { ok: false, error: 'deferred recovery requires the registered main checkout' });
      }
      // A listing of durable tombstone files is a READ: ADR 0011 serializes
      // mutations, and queueing this behind a running worktree deletion made a
      // read take over a minute. The gate is still the only way to *finalize*
      // one (the route below revalidates the token inside it), so a listing
      // that races an archive is stale at worst, never unsound.
      const current = await authorizer.authorize(auth.cwd);
      if (!sameAuthorization(auth, current)) {
        return sendJson(res, 409, { ok: false, error: 'workspace identity changed during read' });
      }
      const items = await listDeferredWorkspaceDeletions(current.mainRepoRoot);
      return sendJson(res, 200, { ok: true, items });
    },
    'POST /worktrees/finalize-delete': async (req, res, rc) => {
      const { signal } = rc;
      const body = await readBody(req, signal);
      if (typeof body.cwd !== 'string' || body.cwd === '' || typeof body.token !== 'string' || body.token === '') {
        return sendJson(res, 400, { ok: false, error: 'cwd and token required' });
      }
      const auth = await authorizeGit(res, body.cwd, { fresh: true });
      if (!auth) return;
      if (!deleteWorkspace) return sendJson(res, 503, { ok: false, error: 'workspace registry unavailable' });
      if (auth.kind !== 'workspace' || auth.gitBoundary !== 'root' || auth.cwd !== auth.mainRepoRoot) {
        return sendJson(res, 403, { ok: false, error: 'finalization requires the registered main checkout' });
      }
      const result = await mutations.run(mutationKeyFor(auth), async () => {
        const current = await assertAuthorizationCurrent(auth);
        const pending = await deferredWorkspaceDeletion(current.mainRepoRoot, body.token);
        if (!pending) return { ok: false, status: 409, error: 'deferred workspace deletion is unavailable' };
        const deleted = await deleteWorkspace(pending.workspaceId, pending.path, pending.sessionIds);
        await completeWorkspaceDeletion(pending.file);
        return {
          ok: true,
          workspaceId: pending.workspaceId,
          ...(deleted ? { workspaceDeleted: pending.workspaceId } : { workspaceAlreadyAbsent: pending.workspaceId }),
        };
      }, { signal: signal });
      return sendJson(res, result.ok ? 200 : result.status || 409, result);
    },
    'POST /worktrees/cleanup': async (req, res, rc) => {
      const { signal } = rc;
      const body = await readBody(req, signal);
      if (typeof body.cwd !== 'string' || body.cwd === '') {
        return sendJson(res, 400, { ok: false, error: 'cwd required' });
      }
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'dryRun must be boolean' });
      }
      const auth = await authorizeGit(res, body.cwd, { fresh: true });
      if (!auth) return;
      if (!cleanup) return sendJson(res, 503, { ok: false, message: 'cleanup unavailable on this host build' });
      const cleanupRoot = auth.mainRepoRoot;
      if (auth.kind !== 'workspace' || cleanupRoot !== auth.cwd) {
        return sendJson(res, 403, { ok: false, error: 'repo-wide cleanup requires the registered main checkout' });
      }
      const report = await cleanup({
        cwd: cleanupRoot,
        dryRun: Boolean(body.dryRun),
        signal: signal,
        capability: auth,
        reauthorize: () => authorizer.authorize(auth.cwd, { fresh: true }),
      });
      return sendJson(res, report.ok ? 200 : Number.isInteger(report.status) ? report.status : 500, report);
    },
  };
}
