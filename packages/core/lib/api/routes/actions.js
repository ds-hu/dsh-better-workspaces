/**
 * api/routes/actions.js — the diff page's action ladder (owner: bw-diff).
 *
 * The GET is a pure projection of a *fresh* snapshot because the ladder drives
 * destructive buttons. The POST is a mutation: it re-authorizes, prepares the
 * exact Workspace deletion journal, and then delegates the git work to
 * `../actions.js`. Archive cleanup is shared with the archive route so the two
 * entry points cannot disagree about when a workspace may be removed.
 */
import { basename } from 'node:path';
import { completeWorkspaceDeletion, prepareWorkspaceDeletion } from '../../worktree.js';
import { buildActionLadder, executeAction } from '../../actions.js';
import { withoutPinnedGitEnvironment } from '../../git.js';
import { ApiError } from '../http.js';

export function createActionRoutes(api) {
  const {
    sendJson,
    readBody,
    authorizeGit,
    withStableRoot,
    assertAuthorizationCurrent,
    authorizer,
    mutations,
    mutationKeyFor,
    workspaceForPath,
    assertArchiveAllowed,
    convergeArchivedWorkspace,
    hub,
    actionFailureStatus,
  } = api;
  return {
    'GET /actions': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd);
      if (!auth) return;
      // the ladder drives destructive buttons — always compute fresh
      const snapshot = await hub.snapshotFor(auth.cwd, { fresh: true });
      const ladder = buildActionLadder(snapshot, { agentRunning: query.get('running') === '1' });
      return sendJson(res, 200, { ok: true, ladder, snapshot });
    },
    'POST /action': async (req, res, rc) => {
      const { signal } = rc;
      const body = await readBody(req, signal);
      if (typeof body.cwd !== 'string' || body.cwd === '' || typeof body.name !== 'string' || body.name === '') {
        return sendJson(res, 400, { ok: false, error: 'cwd and name required' });
      }
      if (body.params !== undefined && (!body.params || typeof body.params !== 'object' || Array.isArray(body.params))) {
        return sendJson(res, 400, { ok: false, error: 'params must be an object' });
      }
      const auth = await authorizeGit(res, body.cwd, { fresh: true });
      if (!auth) return;
      const params = body.params ?? {};
      if (body.name === 'archive' && params.force !== undefined && typeof params.force !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'force must be boolean' });
      }
      if (body.name === 'archive' && params.deferWorkspaceDelete !== undefined && typeof params.deferWorkspaceDelete !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'deferWorkspaceDelete must be boolean' });
      }
      if (body.name === 'archive' && params.path !== undefined) {
        const pathAuth = await authorizer.authorize(params.path, { fresh: true });
        if (!pathAuth.ok || pathAuth.cwd !== auth.cwd) {
          return sendJson(res, 403, { ok: false, error: 'archive path does not match authorized cwd' });
        }
      }
      const workspaceRecord = body.name === 'archive' ? await workspaceForPath(auth.cwd) : null;
      const workspaceId = workspaceRecord?.workspaceId ?? null;
      let result = await mutations.run(mutationKeyFor(auth), async () => {
        const current = await assertAuthorizationCurrent(auth);
        return withStableRoot(current, async (stableRoot) => {
          const currentWorkspace = body.name === 'archive' ? await workspaceForPath(current.cwd) : null;
          if (body.name === 'archive' && (currentWorkspace?.workspaceId ?? null) !== workspaceId) {
            throw new ApiError(409, 'workspace ownership changed before archive');
          }
          if (body.name === 'archive') await assertArchiveAllowed(workspaceId, current.cwd);
          const deferred = body.name === 'archive' && params.deferWorkspaceDelete === true;
          const deletionJournal = workspaceId !== null
            ? await prepareWorkspaceDeletion(current.mainRepoRoot, stableRoot, workspaceId, {
                deferred,
                sessionIds: currentWorkspace?.sessionIds || [],
              })
            : null;
          const actionResult = await executeAction(hub, stableRoot, body.name, params, {
            sourceMainRoot: current.mainRepoRoot,
            sourceMainIdentity: current.mainIdentity,
            skipInvalidate: true,
            beforeArchiveRemove: body.name === 'archive'
              ? () => assertArchiveAllowed(workspaceId, current.cwd)
              : null,
            authorizeTarget: (candidate) => withoutPinnedGitEnvironment(() => authorizer.authorize(candidate, { fresh: true })),
          });
          if (deferred && deletionJournal) {
            if (!actionResult?.ok && !actionResult?.partial) {
              await completeWorkspaceDeletion(deletionJournal);
              return actionResult;
            }
            return {
              ...actionResult,
              workspaceId,
              workspaceSessionIds: currentWorkspace?.sessionIds || [],
              workspaceDeletionToken: basename(deletionJournal),
              workspaceDeletionDeferred: true,
            };
          }
          return convergeArchivedWorkspace(actionResult, workspaceId, deletionJournal, currentWorkspace?.sessionIds);
        }, { pinGit: body.name !== 'archive' });
      }, { signal: signal });
      try {
        await assertAuthorizationCurrent(auth);
        await hub.invalidate(auth.cwd);
        if (typeof result?.mergedInto === 'string' && result.mergedInto !== auth.cwd) {
          const owner = await authorizer.authorize(result.mergedInto, { fresh: true });
          if (owner.ok && owner.gitBoundary === 'root' && owner.mainRepoRoot === auth.mainRepoRoot) {
            await hub.invalidate(owner.cwd);
          }
        }
      } catch {
        /* do not retarget a completed mutation's refresh */
      }
      const status = result?.ok ? 200 : result?.reasonKey === 'actions.unknown' ? 400 : actionFailureStatus(body.name, result);
      return sendJson(res, status, result ?? { ok: false });
    },
  };
}
