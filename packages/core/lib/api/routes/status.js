/**
 * api/routes/status.js — the sidebar badge projection (owner: bw-status).
 *
 * The registry rows are the only input; a missing registry (older Host build)
 * is an empty list, not an error, so the badge surface degrades to "no rows".
 */
export function createStatusRoutes(api) {
  const { sendJson, worktreeWorkspaces } = api;
  return {
    'GET /worktree-workspaces': async (req, res) => {
      if (!worktreeWorkspaces) return sendJson(res, 200, { ok: true, items: [] });
      try {
        return sendJson(res, 200, { ok: true, items: await worktreeWorkspaces() });
      } catch (error) {
        return sendJson(res, 503, { ok: false, message: String(error?.message ?? error).slice(0, 300) });
      }
    },
  };
}
