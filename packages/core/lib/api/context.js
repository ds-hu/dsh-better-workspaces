/**
 * api/context.js — everything a route needs to know *about this Host*: how a
 * selector becomes an authorization, how a mutation is serialized against its
 * repository family, and how a created or archived checkout is reconciled with
 * the Workspace registry.
 *
 * The route modules never reach into engine options or construct an authorizer;
 * they receive this context. That keeps the route files about "what the route
 * does" and this file about "what the Host guarantees", and it means a new route
 * cannot accidentally invent a weaker authorization path.
 */
import { basename, relative, resolve, sep } from 'node:path';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import {
  isDirfdPinSupported,
  procFdPath,
  verifyStatIdentity,
  verifyStatIdentityFields,
} from '../stable.js';
import { withPinnedGitEnvironment } from '../git.js';
import { forgeIdentityForCwd, pullRequestDetail } from '../forge.js';
import {
  commitWorktreeCreationReceipt,
  completeWorkspaceDeletion,
  reconcileWorktreeCreationReceipt,
} from '../worktree.js';
import { createWorkspaceAuthorizer } from '../authorize.js';
import { hostMutationCoordinator } from '../mutation.js';
import { ApiError, sendJson } from './http.js';
import { hostFileMutationMutex } from './file-anchor.js';

export function createApiContext(options = {}) {
  const cleanup = typeof options.cleanup === 'function' ? options.cleanup : null;
  const resolvePull = typeof options.resolvePull === 'function' ? options.resolvePull : pullRequestDetail;
  const resolveForgeIdentity = typeof options.resolveForgeIdentity === 'function' ? options.resolveForgeIdentity : forgeIdentityForCwd;
  const beforeFileExchange = typeof options.beforeFileExchange === 'function' ? options.beforeFileExchange : null;
  const worktreeWorkspaces =
    typeof options.worktreeWorkspaces === 'function' ? options.worktreeWorkspaces : null;
  const workspaceRows = typeof options.workspaceRows === 'function' ? options.workspaceRows : worktreeWorkspaces;
  const createWorkspace = typeof options.createWorkspace === 'function' ? options.createWorkspace : null;
  const assertCreationSource = typeof options.assertCreationSource === 'function'
    ? options.assertCreationSource : null;
  const assertWorkspaceArchivable = typeof options.assertWorkspaceArchivable === 'function'
    ? options.assertWorkspaceArchivable : null;
  const deleteWorkspace = typeof options.deleteWorkspace === 'function' ? options.deleteWorkspace : null;
  const assertArchiveAllowed = async (workspaceId, path) => {
    if (!assertWorkspaceArchivable) return;
    try {
      await assertWorkspaceArchivable(workspaceId, path);
    } catch (error) {
      throw new ApiError(409, String(error?.message ?? error));
    }
  };
  const workspaceForPath = async (path) => {
    if (!workspaceRows) return null;
    const rows = await workspaceRows();
    const matches = Array.isArray(rows) ? rows.filter((workspace) => workspace?.path === path) : [];
    if (matches.length > 1) throw new ApiError(409, 'workspace registry contains ambiguous path ownership');
    const hit = matches[0] || null;
    if (!hit) return null;
    return {
      workspaceId: hit.workspaceId ?? hit.id ?? null,
      path: hit.path,
      sessionIds: Array.isArray(hit.sessionIds) ? hit.sessionIds.map(String) : [],
    };
  };
  const ensureCreatedWorkspace = async (created, sourceTitle, creation = null) => {
    if (!created?.path || !createWorkspace) return created;
    if (typeof created.workspaceId === 'string') {
      const rows = workspaceRows ? await workspaceRows() : [];
      const exact = Array.isArray(rows)
        ? rows.find((row) => (row?.workspaceId ?? row?.id) === created.workspaceId)
        : null;
      if (exact?.path === created.path) return created;
      const replacements = Array.isArray(rows) ? rows.filter((row) => row?.path === created.path) : [];
      if (exact || replacements.length > 1 || !creation?.txId) {
        throw new Error('worktree: creation receipt Workspace ownership changed');
      }
      if (replacements.length === 1) {
        const adoptedId = replacements[0].workspaceId ?? replacements[0].id;
        if (typeof adoptedId !== 'string' || adoptedId === '') {
          throw new Error('worktree: replacement Workspace identity is invalid');
        }
        const adopted = { ...created, workspaceId: adoptedId };
        await reconcileWorktreeCreationReceipt(
          creation.mainRepoRoot,
          creation.txId,
          creation.fingerprint,
          adopted,
        );
        return adopted;
      }
      const title = `${sourceTitle ? `${sourceTitle} · ` : ''}${created.branch || basename(created.path)}`;
      const workspace = await createWorkspace(created.path, title);
      const workspaceId = workspace?.workspaceId ?? workspace?.id;
      if (typeof workspaceId !== 'string' || workspace?.path !== created.path) {
        throw new Error('workspace registry returned an invalid reconciliation result');
      }
      const reconciled = { ...created, workspaceId };
      await reconcileWorktreeCreationReceipt(
        creation.mainRepoRoot,
        creation.txId,
        creation.fingerprint,
        reconciled,
      );
      return reconciled;
    }
    const title = `${sourceTitle ? `${sourceTitle} · ` : ''}${created.branch || basename(created.path)}`;
    const workspace = await createWorkspace(created.path, title);
    const workspaceId = workspace?.workspaceId ?? workspace?.id;
    if (typeof workspaceId !== 'string' || workspace?.path !== created.path) {
      throw new Error('workspace registry returned an invalid create result');
    }
    const result = { ...created, workspaceId };
    if (creation?.txId) {
      await commitWorktreeCreationReceipt(creation.mainRepoRoot, creation.txId, creation.fingerprint, result);
    }
    return result;
  };
  const convergeArchivedWorkspace = async (result, workspaceId, journalFile, capturedSessionIds) => {
    if (!result?.ok || !deleteWorkspace || workspaceId === null) return result;
    try {
      const deleted = await deleteWorkspace(workspaceId, result.path, capturedSessionIds);
      if (journalFile) await completeWorkspaceDeletion(journalFile);
      return { ...result, ...(deleted ? { workspaceDeleted: workspaceId } : { workspaceAlreadyAbsent: workspaceId }) };
    } catch (error) {
      return {
        ...result,
        warnings: [
          ...(Array.isArray(result.warnings) ? result.warnings : []),
          { stage: 'workspace-delete', message: String(error?.message ?? error) },
        ],
      };
    }
  };
  const authorizer = createWorkspaceAuthorizer({ workspaceRoots: options.workspaceRoots });
  const mutations = options.mutations || hostMutationCoordinator;
  const lockFileMutation = options.fileMutationMutex || hostFileMutationMutex;
  const authorize = async (res, selector, options) => {
    const result = await authorizer.authorize(selector, options);
    if (!result.ok) sendJson(res, result.status || 403, { ok: false, error: result.error });
    return result.ok ? result : null;
  };
  const mutationKeyFor = (auth) => {
    // A registered subdirectory has file authority only, but its writes still
    // share the containing repository's mutation schedule.
    if (typeof auth.mainRepoRoot === 'string' && auth.mainRepoRoot !== '') {
      return `git:${auth.mainRepoRoot}`;
    }
    return `workspace:${auth.root}`;
  };
  const sameAuthorization = (before, after) => after?.ok
    && before.cwd === after.cwd
    && before.root === after.root
    && before.gitBoundary === after.gitBoundary
    && before.mainRepoRoot === after.mainRepoRoot
    && before.gitDir === after.gitDir
    && before.gitCommonDir === after.gitCommonDir
    && before.gitDirIdentity?.dev === after.gitDirIdentity?.dev
    && before.gitDirIdentity?.ino === after.gitDirIdentity?.ino
    && before.gitCommonIdentity?.dev === after.gitCommonIdentity?.dev
    && before.gitCommonIdentity?.ino === after.gitCommonIdentity?.ino
    && before.identity?.dev === after.identity?.dev
    && before.identity?.ino === after.identity?.ino
    && before.mainIdentity?.dev === after.mainIdentity?.dev
    && before.mainIdentity?.ino === after.mainIdentity?.ino;
  const assertAuthorizationCurrent = async (before) => {
    const after = await authorizer.authorize(before.cwd, { fresh: true });
    if (!sameAuthorization(before, after)) throw new ApiError(409, 'workspace identity changed while waiting for mutation');
    return after;
  };
  const withStableRoot = async (auth, task, { pinGit = false } = {}) => {
    if (!isDirfdPinSupported()) {
      // Path mode (paseo model): the canonical cwd is the anchor; stat
      // identity is proven before the task and re-authorized after it, Git
      // discovers from the working tree (ADR 0013).
      if (!(await verifyStatIdentity(auth.cwd, auth.identity))) {
        throw new ApiError(409, 'workspace identity changed at operation commit point');
      }
      if (auth.mainRepoRoot && auth.mainRepoRoot !== auth.cwd
        && !(await verifyStatIdentity(auth.mainRepoRoot, auth.mainIdentity))) {
        throw new ApiError(409, 'repository family identity changed at operation commit point');
      }
      if (pinGit && auth.gitBoundary === 'root') {
        if (!(await verifyStatIdentityFields(auth.gitDir, auth.gitDirIdentity?.dev, auth.gitDirIdentity?.ino))) {
          throw new ApiError(409, 'Git directory identity changed at operation commit point');
        }
        if (auth.gitCommonDir !== auth.gitDir
          && !(await verifyStatIdentityFields(auth.gitCommonDir, auth.gitCommonIdentity?.dev, auth.gitCommonIdentity?.ino))) {
          throw new ApiError(409, 'Git common directory identity changed at operation commit point');
        }
      }
      const pathResult = pinGit ? await withPinnedGitEnvironment(null, () => task(auth.cwd)) : await task(auth.cwd);
      if (pinGit) await assertAuthorizationCurrent(auth);
      return pathResult;
    }
    const handle = await open(auth.cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    let mainHandle = null;
    let gitHandle = null;
    let commonHandle = null;
    try {
      const identity = await handle.stat();
      if (identity.dev !== auth.identity?.dev || identity.ino !== auth.identity?.ino) {
        throw new ApiError(409, 'workspace identity changed at operation commit point');
      }
      if (auth.mainRepoRoot && auth.mainRepoRoot !== auth.cwd) {
        mainHandle = await open(auth.mainRepoRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const mainIdentity = await mainHandle.stat();
        if (mainIdentity.dev !== auth.mainIdentity?.dev || mainIdentity.ino !== auth.mainIdentity?.ino) {
          throw new ApiError(409, 'repository family identity changed at operation commit point');
        }
      }
      const stableCwd = procFdPath(handle);
      let pinned = null;
      if (pinGit && auth.gitBoundary === 'root') {
        const anchoredPath = (targetPath) => {
          const inTarget = relative(auth.cwd, targetPath);
          if (inTarget === '' || (inTarget !== '..' && !inTarget.startsWith(`..${sep}`) && resolve(inTarget) !== inTarget)) {
            return inTarget === '' ? stableCwd : `${stableCwd}/${inTarget}`;
          }
          if (mainHandle) {
            const inMain = relative(auth.mainRepoRoot, targetPath);
            if (inMain === '' || (inMain !== '..' && !inMain.startsWith(`..${sep}`) && resolve(inMain) !== inMain)) {
              return inMain === '' ? procFdPath(mainHandle) : `${procFdPath(mainHandle)}/${inMain}`;
            }
          }
          return targetPath;
        };
        const openGitDirectory = async (path, expected, label) => {
          if (typeof path !== 'string' || path === '') throw new ApiError(409, `${label} is unavailable`);
          const opened = await open(anchoredPath(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          const identity = await opened.stat();
          if (identity.dev !== expected?.dev || identity.ino !== expected?.ino) {
            await opened.close().catch(() => {});
            throw new ApiError(409, `${label} identity changed at operation commit point`);
          }
          return opened;
        };
        gitHandle = await openGitDirectory(auth.gitDir, auth.gitDirIdentity, 'Git directory');
        commonHandle = auth.gitCommonDir === auth.gitDir
          ? gitHandle
          : await openGitDirectory(auth.gitCommonDir, auth.gitCommonIdentity, 'Git common directory');
        pinned = {
          GIT_DIR: procFdPath(gitHandle),
          GIT_COMMON_DIR: procFdPath(commonHandle),
          GIT_WORK_TREE: procFdPath(handle),
        };
      }
      const result = pinGit
        ? await withPinnedGitEnvironment(pinned, () => task(stableCwd))
        : await task(stableCwd);
      if (pinGit) await assertAuthorizationCurrent(auth);
      return result;
    } finally {
      if (commonHandle && commonHandle !== gitHandle) await commonHandle.close().catch(() => {});
      await gitHandle?.close().catch(() => {});
      await mainHandle?.close().catch(() => {});
      await handle.close().catch(() => {});
    }
  };
  const authorizeGit = async (res, selector, { allowNonGit = false, fresh = false } = {}) => {
    const result = await authorize(res, selector, { fresh });
    if (!result) return null;
    if (result.gitBoundary === 'nested') {
      sendJson(res, 403, { ok: false, error: 'git repository root not authorized' });
      return null;
    }
    if (result.gitBoundary === 'none' && !allowNonGit) {
      sendJson(res, 422, { ok: false, error: 'git repository required' });
      return null;
    }
    return result;
  };

  return {
    authorizer,
    mutations,
    lockFileMutation,
    authorize,
    authorizeGit,
    mutationKeyFor,
    sameAuthorization,
    assertAuthorizationCurrent,
    withStableRoot,
    assertArchiveAllowed,
    workspaceForPath,
    ensureCreatedWorkspace,
    convergeArchivedWorkspace,
    cleanup,
    resolvePull,
    resolveForgeIdentity,
    beforeFileExchange,
    worktreeWorkspaces,
    assertCreationSource,
    deleteWorkspace,
  };
}
