/**
 * api/routes/files.js — the diff view's text editor (owner: bw-diff).
 *
 * Reads and writes are anchored by `../file-anchor.js`; this module owns the
 * editor protocol: sha1 compare-and-swap, atomic replacement, conflict/recovery
 * answers and the one-per-path file lock. A save is a mutation and therefore
 * shares the repository-family gate with actions and worktree creation.
 */
import { basename, dirname } from 'node:path';
import { open, rename, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileCreateFlags, isFileExchangeSupported, isWindows } from '../../stable.js';
import { ApiError, API_PREFIX, TEXT_MAX_BYTES } from '../http.js';
import {
  exchangeAnchored,
  existingPathWithin,
  openAnchoredParent,
  openRegularFile,
  openRootAnchor,
  readAnchoredRegular,
  readCapped,
  removeMatchingIdentity,
  verifyOpenIdentity,
  verifyParentIdentity,
} from '../file-anchor.js';

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp', '.avif']);

export function createFileRoutes(api) {
  const {
    sendJson,
    readBody,
    authorize,
    assertAuthorizationCurrent,
    mutationKeyFor,
    mutations,
    lockFileMutation,
    hub,
    beforeFileExchange,
  } = api;
  return {
    'GET /file': async (req, res, rc) => {
      const { query } = rc;
      const cwd = query.get('cwd');
      const rel = query.get('path') || '';
      if (!cwd || rel === '') return sendJson(res, 400, { ok: false, error: 'cwd and path required' });
      const auth = await authorize(res, cwd);
      if (!auth) return;
      let rootAnchor;
      try {
        rootAnchor = await openRootAnchor(auth);
      } catch {
        return sendJson(res, 409, { ok: false, error: 'workspace identity changed during read' });
      }
      const anchoredAuth = { ...auth, anchorCwd: rootAnchor.anchorCwd };
      const located = await existingPathWithin(anchoredAuth, rel);
      if (!located.ok) {
        await rootAnchor.release();
        if (located.status === 404) return sendJson(res, 404, { ok: true, kind: 'missing' });
        return sendJson(res, located.status, { ok: false, error: located.error });
      }
      try {
      const file = located.file;
      let opened;
      try {
        opened = await openRegularFile(anchoredAuth, located);
      } catch {
        return sendJson(res, 403, { ok: false, error: 'path unavailable' });
      }
      if (!opened) return sendJson(res, 422, { ok: true, kind: 'not-file' });
      const { handle, stat: fileStat } = opened;
      try {
        const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
        if (IMAGE_EXT.has(ext)) {
          const encoded = rel.split('/').map(encodeURIComponent).join('/');
          return sendJson(res, 200, {
            ok: true,
            kind: 'image',
            size: fileStat.size,
            url: `${API_PREFIX}/raw?cwd=${encodeURIComponent(cwd)}&path=${encoded}`,
          });
        }
        if (fileStat.size > TEXT_MAX_BYTES) {
          return sendJson(res, 413, { ok: true, kind: 'too_large', size: fileStat.size });
        }
        const buffer = await readCapped(handle, TEXT_MAX_BYTES);
        if (!buffer) return sendJson(res, 413, { ok: true, kind: 'too_large', size: fileStat.size });
        const head = buffer.subarray(0, 8000);
        if (head.includes(0)) return sendJson(res, 415, { ok: true, kind: 'binary', size: fileStat.size });
        // sha1 lets the editor's POST /file do compare-and-swap on save
        return sendJson(res, 200, {
          ok: true,
          kind: 'text',
          size: fileStat.size,
          content: buffer.toString('utf8'),
          sha1: createHash('sha1').update(buffer).digest('hex'),
        });
      } finally {
        await handle.close().catch(() => {});
      }
      } finally {
        await rootAnchor.release();
      }
    },
    'POST /file': async (req, res, rc) => {
      const { signal } = rc;
      const body = await readBody(req, signal);
      const cwd = body && body.cwd;
      const rel = body && body.path;
      const content = body && body.content;
      const baseSha1 = body && body.baseSha1;
      if (!cwd || !rel || typeof content !== 'string') {
        return sendJson(res, 400, {
          ok: false,
          error: 'cwd, path and content required',
          message: 'cwd, path and content required',
        });
      }
      if (content.includes('\0')) {
        return sendJson(res, 415, { ok: false, error: 'binary content rejected', message: 'binary content rejected' });
      }
      const auth = await authorize(res, cwd, { fresh: true });
      if (!auth) return;
      let located = await existingPathWithin(auth, rel);
      if (!located.ok) {
        const error = located.status === 404 ? 'existing file required' : located.error;
        return sendJson(res, located.status, { ok: false, error, message: error });
      }
      if (typeof baseSha1 !== 'string' || !/^[0-9a-f]{40}$/i.test(baseSha1)) {
        return sendJson(res, 400, { ok: false, error: 'invalid baseSha1', message: 'invalid baseSha1' });
      }
      let file = located.file;
      let rootAnchor = null;
      let parent = null;
      let unlockMutation = null;
      let unlockFile = null;
      let tempName = null;
      let tempPath = null;
      let tempCleanupIdentity = null;
      let nextIdentity = null;
      let exchanged = false;
      try {
        unlockMutation = await mutations.acquire(mutationKeyFor(auth), { signal: signal });
        const currentAuth = await assertAuthorizationCurrent(auth);
        try {
          rootAnchor = await openRootAnchor(currentAuth);
        } catch {
          throw new ApiError(409, 'workspace identity changed at file commit point');
        }
        const anchoredAuth = { ...currentAuth, anchorCwd: rootAnchor.anchorCwd };
        located = await existingPathWithin(anchoredAuth, rel);
        if (!located.ok) throw new ApiError(409, 'file identity changed while waiting for mutation');
        file = located.file;
        unlockFile = await lockFileMutation(file);
        if (signal.aborted) {
          throw Object.assign(new Error('request aborted'), { code: 'ABORT_ERR', name: 'AbortError' });
        }
        parent = await openAnchoredParent(anchoredAuth, located);
        const name = basename(file);
        const current = await readAnchoredRegular(parent.anchor, name);
        if (!current) {
          return sendJson(res, 404, { ok: false, error: 'existing file required', message: 'existing file required' });
        }
        if (current.stat.size > TEXT_MAX_BYTES || !current.buffer) {
          return sendJson(res, 413, { ok: false, error: 'file too large', message: 'file too large' });
        }
        if (current.buffer.includes(0)) {
          return sendJson(res, 415, { ok: false, error: 'binary file rejected', message: 'binary file rejected' });
        }
        const currentSha1 = createHash('sha1').update(current.buffer).digest('hex');
        if (baseSha1 !== currentSha1) {
          return sendJson(res, 409, {
            ok: false,
            error: 'conflict',
            message: 'file changed on disk since it was loaded',
            sha1: currentSha1,
          });
        }

        const next = Buffer.from(content, 'utf8');
        tempName = `.bw-${randomUUID()}.tmp`;
        tempPath = `${parent.anchor}/${tempName}`;
        const temp = await open(
          tempPath,
          fileCreateFlags(),
          current.stat.mode & 0o777,
        );
        try {
          // win32 chmod only toggles the read-only bit; the create mode
          // above already carried the intended access (ADR 0013).
          if (!isWindows()) await temp.chmod(current.stat.mode & 0o777);
          await temp.writeFile(next);
          await temp.sync();
          nextIdentity = await temp.stat();
          tempCleanupIdentity = nextIdentity;
        } finally {
          await temp.close().catch(() => {});
        }
        if (parent.handle
          ? !(await verifyOpenIdentity(parent.handle, currentAuth, parent.lexicalParent))
          : !(await verifyParentIdentity(currentAuth, dirname(file), parent.lexicalParent))) {
          throw new ApiError(409, 'file path changed during save');
        }
        // Recheck CAS at the commit point after the potentially slow write.
        const latest = await readAnchoredRegular(parent.anchor, name);
        const latestSha1 = latest?.buffer ? createHash('sha1').update(latest.buffer).digest('hex') : null;
        if (!latest || latestSha1 !== baseSha1) {
          const removedTemp = await removeMatchingIdentity(tempPath, tempCleanupIdentity);
          const recovery = removedTemp ? null : tempName;
          tempPath = null;
          return sendJson(res, 409, {
            ok: false,
            error: 'conflict',
            message: 'file changed on disk since it was loaded',
            ...(latestSha1 ? { sha1: latestSha1 } : {}),
            ...(recovery ? { recovery } : {}),
          });
        }
        if (beforeFileExchange) await beforeFileExchange({ cwd: currentAuth.cwd, path: file });
        if (!isFileExchangeSupported()) {
          // Path mode (paseo's file-editor save): the CAS re-check above was
          // the commit decision, and rename() replaces the target in one
          // step. No displaced copy exists to roll back — a failed rename
          // leaves the original untouched and only the temp to clean up.
          await rename(tempPath, file);
          tempPath = null;
          const savedStat = await stat(file);
          await hub.invalidate(auth.cwd);
          return sendJson(res, 200, {
            ok: true,
            sha1: createHash('sha1').update(next).digest('hex'),
            bytes: next.length,
            size: savedStat.size,
          });
        }
        await exchangeAnchored(parent.handle, tempName, name);
        exchanged = true;
        // The displaced target now lives at tempName. Verify the expected
        // value after the atomic exchange; a mismatch swaps it back before
        // returning conflict, so no concurrent pre-commit write is lost.
        const displaced = await readAnchoredRegular(parent.anchor, tempName);
        if (displaced) tempCleanupIdentity = displaced.stat;
        const displacedSha1 = displaced?.buffer ? createHash('sha1').update(displaced.buffer).digest('hex') : null;
        if (!displaced || displacedSha1 !== baseSha1) {
          await exchangeAnchored(parent.handle, tempName, name);
          exchanged = false;
          tempCleanupIdentity = nextIdentity;
          const removedTemp = await removeMatchingIdentity(tempPath, tempCleanupIdentity);
          const recovery = removedTemp ? null : tempName;
          tempPath = null;
          return sendJson(res, 409, {
            ok: false,
            error: 'conflict',
            message: 'file changed on disk during save',
            ...(displacedSha1 ? { sha1: displacedSha1 } : {}),
            ...(recovery ? { recovery } : {}),
          });
        }
        const removedDisplaced = await removeMatchingIdentity(tempPath, tempCleanupIdentity);
        const recovery = removedDisplaced ? null : tempName;
        tempPath = null;
        exchanged = false;
        await parent.handle.sync();
        await hub.invalidate(auth.cwd);
        return sendJson(res, 200, {
          ok: true,
          sha1: createHash('sha1').update(next).digest('hex'),
          bytes: next.length,
          ...(recovery ? { recovery } : {}),
        });
      } catch (error) {
        let failure = error;
        if (exchanged && parent?.handle && tempName) {
          try {
            await exchangeAnchored(parent.handle, tempName, basename(file));
            exchanged = false;
            tempCleanupIdentity = nextIdentity;
          } catch (rollbackError) {
            // tempName contains the displaced original; retain it for manual
            // recovery instead of deleting the only pre-save copy.
            tempPath = null;
            failure = new Error(`${String(error?.message ?? error)}; rollback failed: ${String(rollbackError?.message ?? rollbackError)}`);
          }
        }
        if (tempPath) {
          try {
            if (await removeMatchingIdentity(tempPath, tempCleanupIdentity)) tempPath = null;
          } catch (cleanupError) {
            failure = new Error(
              `${String(failure?.message ?? failure)}; temporary file cleanup failed: ${String(cleanupError?.message ?? cleanupError)}`,
              { cause: failure },
            );
          }
        }
        const status = failure instanceof ApiError
          ? failure.status
          : failure?.code === 'ABORT_ERR'
            ? 499
            : ['ELOOP', 'ENOENT', 'EPERM', 'EBUSY', 'EACCES'].includes(failure?.code) ? 409 : 500;
        return sendJson(res, status, { ok: false, message: String(failure?.message ?? failure).slice(0, 300) });
      } finally {
        if (tempPath) await removeMatchingIdentity(tempPath, tempCleanupIdentity).catch(() => {});
        if (parent?.handle) await parent.handle.close().catch(() => {});
        await rootAnchor?.release?.();
        unlockFile?.();
        unlockMutation?.();
      }
    },
  };
}
