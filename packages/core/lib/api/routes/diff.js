/**
 * api/routes/diff.js — diff, commit list and the raw-image projection
 * (owner: bw-diff).
 *
 * The bytes of `/raw` come from the same verified anchor as the editor's
 * `/file` read; the response is marked `sandbox` with `nosniff` because an image
 * may be SVG, which is a document. Keeping `/raw` with the diff routes reflects
 * who owns the surface, while `../file-anchor.js` owns how the file is opened.
 */
import { pipeline } from 'node:stream/promises';
import {
  currentBranchInfo,
  hasRemoteBranch,
  listCommits,
  unpushedShas,
  upstreamInfo,
} from '../../git.js';
import { readMetadata } from '../../worktree.js';
import { commitDiff, computeDiff, resolveDiffRefs } from '../../diff.js';
import { ApiError } from '../http.js';
import {
  existingPathWithin,
  openRegularFile,
  openRootAnchor,
} from '../file-anchor.js';

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp', '.avif']);
const CONTENT_TYPE = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export function createDiffRoutes(api) {
  const {
    sendJson,
    authorizeGit,
    withStableRoot,
    authorizer,
  } = api;
  return {
    'GET /diff': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd);
      if (!auth) return;
      const modeRaw = query.get('mode');
      if (modeRaw !== null && !['uncommitted', 'session', 'base', 'task'].includes(modeRaw)) {
        return sendJson(res, 422, { ok: false, error: 'invalid diff mode' });
      }
      // Shared-workspace session mode requests the uncommitted superset;
      // the client then filters it by transcript-touched literal paths.
      const mode = modeRaw === 'session' ? 'uncommitted' : modeRaw || 'uncommitted';
      const commit = query.get('commit');
      const path = query.get('path') || undefined;
      const ignoreWhitespace = query.get('w') === '1';
      let result;
      try {
        result = await withStableRoot(auth, async (stableCwd) => {
          if (mode === 'task') {
            const meta = await readMetadata(stableCwd, { gitDir: auth.gitDir }).catch(() => null);
            if (!meta || !meta.baseRef) throw new Error('task-base-missing');
          }
          return commit
            ? commitDiff(stableCwd, commit, { ignoreWhitespace, path })
            : computeDiff(stableCwd, { mode, baseRef: query.get('base') || undefined, ignoreWhitespace, path, gitDir: auth.gitDir });
        }, { pinGit: true });
      } catch (error) {
        if (error?.message === 'task-base-missing') return sendJson(res, 409, { ok: false, error: 'task-base-missing' });
        if (error?.message === 'commit oid not found') return sendJson(res, 404, { ok: false, error: error.message });
        if (/^invalid (?:base revision|stored base revision|commit oid|diff path)$/.test(error?.message || '')) {
          return sendJson(res, 422, { ok: false, error: error.message });
        }
        throw error;
      }
      return sendJson(res, 200, { ok: true, ...result });
    },
    'GET /commits': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      if (!cwd) return sendJson(res, 400, { ok: false, error: 'cwd required' });
      const auth = await authorizeGit(res, cwd);
      if (!auth) return;
      let payload;
      try {
        payload = await withStableRoot(auth, async (stableCwd) => {
          const refs = await resolveDiffRefs(stableCwd, { mode: 'base', baseRef: query.get('base') || undefined });
          const commitResult = await listCommits(stableCwd, `${refs.baseRef}..HEAD`, 200);
          if (!commitResult.ok) {
            throw new ApiError(500, `git-inspection-failed:commits:${String(commitResult.error || 'git log failed').trim().slice(0, 600)}`);
          }
          const commits = commitResult.commits;
          const branchInfo = await currentBranchInfo(stableCwd);
          let remoteRef = null;
          if (branchInfo.branch) {
            const up = await upstreamInfo(stableCwd, branchInfo.branch);
            if (up.upstreamRef) remoteRef = up.upstreamRef;
            else if (await hasRemoteBranch(stableCwd, branchInfo.branch)) remoteRef = `refs/remotes/origin/${branchInfo.branch}`;
          }
          const unpushed = remoteRef ? await unpushedShas(stableCwd, remoteRef) : null;
          const pushedSet = unpushed && unpushed.ok ? unpushed.shas : null;
          return {
            ok: true,
            base: refs.label,
            baseRef: refs.baseRef,
            remoteRef,
            commits: commits.map((commitItem) => ({
              ...commitItem,
              // Unknown/no remote is conservative: never label a commit pushed.
              unpushed: pushedSet ? pushedSet.has(commitItem.sha) : true,
            })),
            ...(unpushed && !unpushed.ok ? { degraded: ['unpushed'] } : {}),
          };
        }, { pinGit: true });
      } catch (error) {
        if (/^invalid /.test(error?.message || '')) return sendJson(res, 422, { ok: false, error: error.message });
        if (error instanceof ApiError && error.status === 500 && error.message.startsWith('git-inspection-failed:commits:')) {
          return sendJson(res, 500, { ok: false, error: 'git-inspection-failed', stage: 'commits', message: error.message.slice('git-inspection-failed:commits:'.length) });
        }
        throw error;
      }
      return sendJson(res, 200, payload);
    },
    'GET /raw': async (req, res, rc) => {
      const { query, signal } = rc;
      const cwd = query.get('cwd');
      const rel = query.get('path') || '';
      if (!cwd || rel === '') {
        res.writeHead(400).end();
        return;
      }
      const auth = await authorizer.authorize(cwd);
      if (!auth.ok) {
        res.writeHead(auth.status || 403).end();
        return;
      }
      let rootAnchor;
      try {
        rootAnchor = await openRootAnchor(auth);
      } catch {
        res.writeHead(409).end();
        return;
      }
      const anchoredAuth = { ...auth, anchorCwd: rootAnchor.anchorCwd };
      const located = await existingPathWithin(anchoredAuth, rel);
      if (!located.ok) {
        await rootAnchor.release();
        res.writeHead(located.status).end();
        return;
      }
      try {
      const file = located.file;
      const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
      if (!IMAGE_EXT.has(ext)) {
        res.writeHead(415).end();
        return;
      }
      try {
        const opened = await openRegularFile(anchoredAuth, located);
        if (!opened) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': CONTENT_TYPE[ext] ?? 'application/octet-stream',
          'Content-Length': opened.stat.size,
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'X-Content-Type-Options': 'nosniff',
        });
        const stream = opened.handle.createReadStream();
        await pipeline(stream, res, { signal: signal });
      } catch {
        if (!res.headersSent) res.writeHead(404).end();
        else if (!res.writableEnded) res.destroy();
      }
      } finally {
        await rootAnchor.release();
      }
      return;
    },
  };
}
