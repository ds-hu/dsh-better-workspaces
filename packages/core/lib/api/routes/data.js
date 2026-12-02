/**
 * api/routes/data.js — the always-mounted data plane (owner: runtime).
 *
 * These routes are read-shaped except `POST /snapshots`, which is the client's
 * batch selector path. They ship with every profile because a row such as
 * bw-forge still needs its data plane when the diff page is disabled.
 */
import { withBackgroundGitLane } from '../../git.js';
import { currentBranchInfo, resolveDefaultBranch } from '../../git.js';
import { readMetadata } from '../../worktree.js';
import { forgeRepositoryKey, listForgeItems, pullRequestDetail } from '../../forge.js';

export function createDataRoutes(api) {
  const {
    sendJson,
    readBody,
    authorizeGit,
    withStableRoot,
    authorizer,
    hub,
    resolveForgeIdentity,
  } = api;
  return {
    'GET /detect': async (req, res, rc) => {
      const { query } = rc;
      const path = query.get('path');
      if (!path) return sendJson(res, 400, { ok: false, error: 'path required' });
      const auth = await authorizeGit(res, path, { allowNonGit: true });
      if (!auth) return;
      const payload = await withStableRoot(auth, async (stableCwd) => {
        if (auth.gitBoundary === 'none') return { ok: true, isGit: false };
        const [defaultBranch, branchInfo, metadata] = await Promise.all([
          resolveDefaultBranch(stableCwd),
          currentBranchInfo(stableCwd),
          readMetadata(stableCwd, { gitDir: auth.gitDir }).catch(() => null),
        ]);
        return {
          ok: true,
          isGit: true,
          repoRoot: auth.cwd,
          mainRepoRoot: auth.mainRepoRoot,
          isLinkedWorktree: auth.mainRepoRoot !== auth.cwd,
          managed: auth.kind === 'managed-worktree',
          defaultBranch,
          branch: branchInfo.branch,
          ...(metadata && metadata.sourceWorkspaceTitle
            ? { sourceWorkspaceTitle: metadata.sourceWorkspaceTitle }
            : {}),
        };
      }, { pinGit: true });
      return sendJson(res, 200, payload);
    },
    'GET /pulls': async (req, res, rc) => {
      const { query, signal } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd, { allowNonGit: true });
      if (!auth) return;
      const limit = Math.min(Math.max(Number(query.get('limit')) || 20, 1), 50);
      const payload = await withStableRoot(auth, async (stableCwd) => {
        if (auth.gitBoundary === 'none') return { ok: true, isGit: false, items: [], authState: 'no_remote' };
        const identity = await resolveForgeIdentity(stableCwd);
        if (!identity) return { ok: true, isGit: true, items: [], authState: 'no_remote' };
        const result = await listForgeItems({ cwd: stableCwd, identity, query: '', limit, signal: signal });
        return { ok: true, isGit: true, ...result };
      }, { pinGit: true });
      return sendJson(res, 200, payload);
    },
    'GET /pull': async (req, res, rc) => {
      const { query, signal } = rc;
      const cwd = query.get('cwd');
      const number = Number(query.get('number'));
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      if (!Number.isSafeInteger(number) || number <= 0) {
        return sendJson(res, 400, { ok: false, error: 'number required' });
      }
      const auth = await authorizeGit(res, cwd, { allowNonGit: true });
      if (!auth) return;
      if (auth.gitBoundary === 'none') return sendJson(res, 422, { ok: false, authState: 'no_remote', message: 'not a git repository' });
      const kindParam = query.get('kind');
      if (kindParam !== null && !['issue', 'change_request'].includes(kindParam)) {
        return sendJson(res, 400, { ok: false, error: 'invalid forge kind' });
      }
      const kind = kindParam || undefined;
      const selectorParts = [query.get('host'), query.get('owner'), query.get('repo')];
      if (selectorParts.some(Boolean) && !selectorParts.every(Boolean)) {
        return sendJson(res, 400, { ok: false, error: 'incomplete repository identity' });
      }
      const response = await withStableRoot(auth, async (stableCwd) => {
        const actualIdentity = await resolveForgeIdentity(stableCwd);
        if (!actualIdentity) return { status: 422, payload: { ok: false, authState: 'no_remote', message: 'GitHub repository identity unavailable' } };
        if (selectorParts.every(Boolean)) {
          const requestedIdentity = { host: selectorParts[0], owner: selectorParts[1], repo: selectorParts[2] };
          if (forgeRepositoryKey(requestedIdentity) !== forgeRepositoryKey(actualIdentity)) {
            return { status: 409, payload: { ok: false, error: 'repository identity changed' } };
          }
        }
        const result = await pullRequestDetail({ cwd: stableCwd, identity: actualIdentity, number, kind, signal: signal });
        if (!result.ok) {
          const status = result.reason === 'not_found'
            ? 404
            : ['cli_missing', 'unauthenticated'].includes(result.authState)
              ? 503
              : 502;
          return { status, payload: { ok: false, authState: result.authState, reason: result.reason, message: result.message } };
        }
        return { status: 200, payload: { ok: true, item: result.item } };
      }, { pinGit: true });
      return sendJson(res, response.status, response.payload);
    },
    'POST /snapshots': async (req, res, rc) => {
      const { signal } = rc;
      const body = await readBody(req, signal);
      if (!Array.isArray(body.cwds)) return sendJson(res, 400, { ok: false, error: 'cwds array required' });
      if (body.fresh !== undefined && typeof body.fresh !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'fresh must be boolean' });
      }
      const selectors = body.cwds;
      if (selectors.some((selector) => typeof selector !== 'string' || selector === '')) {
        return sendJson(res, 400, { ok: false, error: 'cwds must contain paths' });
      }
      if (selectors.length > 200) return sendJson(res, 413, { ok: false, error: 'too many workspaces' });
      // Every selector is authorized before the hub sees anything: an
      // unauthorized path never becomes a hub target (ADR 0010). The
      // authorizations run concurrently.
      //
      // A denied selector is reported, not fatal: the sidebar asks for every
      // rendered row in one batch, and a Session that moved into a
      // subdirectory, or a checkout that has since been deleted, is an
      // ordinary condition of one row. Failing the whole batch for it left
      // every other row's badges blank, with the hub never asked at all — so
      // a batch whose selectors are only partly authorized answers the
      // authorized ones and names the rest in `unauthorized`. A batch with no
      // authorized selector at all still fails, and the first denial in
      // request order decides status and message so an error never depends on
      // timing.
      //
      // The default shape never waits for a compute, so its authorizations are
      // background-class too (ADR 0018): N concurrent `authorize()` calls are N
      // foreground lane entries, and a `/diff` the user just opened must not
      // queue behind a page load's fan-out. `{ fresh: true }` is the awaited
      // refresh, and that one keeps foreground priority. Lane promotion (10 s)
      // keeps this batch moving if the user never goes idle.
      // One registry snapshot for the whole batch: every selector used to
      // resolve every registered root again (ADR 0018, amendment 3), which is
      // what made a 37-workspace page load spend ~1.1 s before the first
      // badge. `fresh` asks for a live resolution instead of the 5 s memo (the
      // client uses this shape only for its single-cwd post-action refresh),
      // and the live result is shared just like the memoized one.
      const authorizeAll = async () => {
        const roots = await authorizer.registeredRoots({ fresh: body.fresh === true });
        return Promise.all(selectors.map((selector) => authorizer.authorize(selector, { roots })));
      };
      const results = body.fresh === true ? await authorizeAll() : await withBackgroundGitLane(authorizeAll);
      const authorized = [];
      const unauthorized = [];
      results.forEach((result, index) => {
        if (!result.ok) {
          // `enclosingRoot` is the registered root that contains this
          // selector when there is one: the path itself stays refused, but
          // the caller can read the root it is physically inside. Nothing is
          // promoted — the answer names a path the caller could have asked
          // for directly (ADR 0010, amendment).
          const entry = { cwd: selectors[index], status: result.status || 403, error: result.error || 'workspace not authorized' };
          if (typeof result.enclosingRoot === 'string' && result.enclosingRoot !== '') entry.enclosingRoot = result.enclosingRoot;
          unauthorized.push(entry);
          return;
        }
        if (result.gitBoundary === 'nested') {
          unauthorized.push({ cwd: selectors[index], status: 403, error: 'git repository root not authorized' });
          return;
        }
        authorized.push(result.cwd);
      });
      // A batch with nothing authorized fails — but only when there was
      // something to authorize. An empty batch has no refusals to report and
      // falls through to the hub, which answers it empty as it always did.
      if (authorized.length === 0 && unauthorized.length > 0) {
        const first = unauthorized[0];
        // The refusals still travel with the failure: a client whose only row
        // is a subdirectory needs the enclosing root to read that root next,
        // and next time the batch it sends will be authorized.
        return sendJson(res, first.status || 403, { ok: false, error: first.error, unauthorized });
      }
      // `fresh` keeps the await-everything shape for an explicit refresh; the
      // default answers from what is known and lets SSE deliver the rest
      // (ADR 0018) — the only way one request can stay short on a cold host.
      if (body.fresh === true) {
        const byCwd = await hub.snapshots(authorized);
        return sendJson(res, 200, { ok: true, byCwd, pending: [], unauthorized });
      }
      const fast = await hub.snapshotsFast(authorized);
      return sendJson(res, 200, { ok: true, byCwd: fast.byCwd, pending: fast.pending, unauthorized });
    },
    'GET /snapshot': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd, { allowNonGit: true });
      if (!auth) return;
      // explicit single-target request: always fresh (batch /snapshots keeps the 3 s cache)
      const snapshot = await hub.snapshotFor(auth.cwd, { fresh: true });
      return sendJson(res, 200, { ok: true, snapshot });
    },
  };
}
