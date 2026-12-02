/**
 * api/file-anchor.js — verified filesystem anchors for the file editor.
 *
 * A request's `cwd` is only a selector. Every read and write here re-proves the
 * checkout identity at the boundary it touches: instead of trusting an ambient
 * path, Linux keeps the verified directory fd open and routes through
 * `/proc/self/fd` (ADR 0013), while path mode re-checks dev/ino before and after
 * the operation. Keeping this mechanics layer separate from the route handlers
 * makes the trust story readable on its own; the routes decide what to do,
 * these functions decide what is allowed to be opened.
 */
import { dirname, relative, sep } from 'node:path';
import { lstat, open, realpath, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import {
  isDirfdPinSupported,
  fileOpenFlags,
  verifyStatIdentity,
} from '../stable.js';
import { isWithinRoot } from '../authorize.js';
import { ApiError, TEXT_MAX_BYTES, safeResolve } from './http.js';

export async function existingPathWithin(auth, rel) {
  const resolutionRoot = auth.anchorCwd || auth.cwd;
  const anchoredLexical = safeResolve(resolutionRoot, rel);
  const lexical = safeResolve(auth.cwd, rel);
  if (!anchoredLexical || !lexical) return { ok: false, status: 403, error: 'path escapes workspace' };
  const relFromRoot = relative(resolutionRoot, anchoredLexical);
  if (relFromRoot.split(sep).includes('.git')) {
    return { ok: false, status: 403, error: 'git administrative paths are not editable' };
  }
  try {
    const [file, anchoredRoot] = await Promise.all([realpath(anchoredLexical), realpath(resolutionRoot)]);
    if (!isWithinRoot(anchoredRoot, file)) return { ok: false, status: 403, error: 'path escapes workspace' };
    if (relative(anchoredRoot, file).split(sep).includes('.git')) {
      return { ok: false, status: 403, error: 'git administrative paths are not accessible' };
    }
    return { ok: true, file, lexical };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, status: 404, error: 'missing' };
    return { ok: false, status: 403, error: 'path unavailable' };
  }
}

export async function verifyOpenIdentity(handle, auth, lexical) {
  try {
    const rebound = await realpath(lexical);
    if (!isWithinRoot(auth.root, rebound)) return false;
    const [openedStat, reboundStat] = await Promise.all([handle.stat(), stat(rebound)]);
    return openedStat.dev === reboundStat.dev && openedStat.ino === reboundStat.ino;
  } catch {
    return false;
  }
}

export async function readCapped(handle, maxBytes) {
  const chunks = [];
  let offset = 0;
  while (offset <= maxBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - offset));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (bytesRead === 0) return Buffer.concat(chunks, offset);
    chunks.push(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return null;
}

export async function openRegularFile(auth, located) {
  const handle = await open(located.file, fileOpenFlags());
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || !(await verifyOpenIdentity(handle, auth, located.lexical))) {
      await handle.close();
      return null;
    }
    return { handle, stat: fileStat };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/** Path-mode parent verification: canonical vs re-resolved parent identity. */
export async function verifyParentIdentity(auth, canonicalParent, lexicalParent) {
  try {
    const rebound = await realpath(lexicalParent);
    if (!isWithinRoot(auth.root, rebound)) return false;
    const [canonicalInfo, reboundInfo] = await Promise.all([stat(canonicalParent), stat(rebound)]);
    return canonicalInfo.dev === reboundInfo.dev && canonicalInfo.ino === reboundInfo.ino;
  } catch {
    return false;
  }
}

/**
 * Verified read anchor for one authorized workspace root. dirfd mode holds
 * the verified directory open and anchors reads through /proc; path mode
 * (paseo model) proves the stat identity and anchors at the canonical path.
 * @returns {Promise<{anchorCwd:string, release:()=>Promise<void>}>}
 */
export async function openRootAnchor(auth) {
  if (isDirfdPinSupported()) {
    const handle = await open(auth.cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const rootIdentity = await handle.stat();
      if (rootIdentity.dev !== auth.identity?.dev || rootIdentity.ino !== auth.identity?.ino) {
        throw new Error('workspace identity changed');
      }
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    return { anchorCwd: `/proc/self/fd/${handle.fd}`, release: () => handle.close().catch(() => {}) };
  }
  if (!(await verifyStatIdentity(auth.cwd, auth.identity))) throw new Error('workspace identity changed');
  return { anchorCwd: auth.cwd, release: () => Promise.resolve() };
}

export async function openAnchoredParent(auth, located) {
  // Writes stay attached to the verified directory for their whole lifetime.
  // On Linux every temp/open/rename goes through the /proc/self/fd dirfd
  // bridge (below); elsewhere the canonical parent path is the anchor and
  // stat identity is re-proven at the boundaries (paseo model, ADR 0013).
  if (located.file !== located.lexical) throw new ApiError(403, 'saving through symlinks is not allowed');
  const canonicalParent = dirname(located.file);
  const lexicalParent = dirname(located.lexical);
  if (!isDirfdPinSupported()) {
    if (!(await verifyParentIdentity(auth, canonicalParent, lexicalParent))) {
      throw new ApiError(409, 'file path changed during save');
    }
    return { handle: null, anchor: canonicalParent, lexicalParent };
  }
  const handle = await open(canonicalParent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!(await verifyOpenIdentity(handle, auth, lexicalParent))) throw new ApiError(409, 'file path changed during save');
    const anchor = `/proc/self/fd/${handle.fd}`;
    if ((await realpath(anchor)) !== canonicalParent) throw new ApiError(409, 'file path changed during save');
    return { handle, anchor, lexicalParent };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function readAnchoredRegular(anchor, name) {
  const handle = await open(anchor === null || anchor === undefined ? name : `${anchor}/${name}`, fileOpenFlags());
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) return null;
    return { buffer: fileStat.size <= TEXT_MAX_BYTES ? await readCapped(handle, TEXT_MAX_BYTES) : null, stat: fileStat };
  } finally {
    await handle.close().catch(() => {});
  }
}

function createKeyedMutex() {
  const tails = new Map();
  return async (key) => {
    const previous = tails.get(key) || Promise.resolve();
    let releaseGate;
    const gate = new Promise((resolveGate) => { releaseGate = resolveGate; });
    const tail = previous.then(() => gate);
    tails.set(key, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseGate();
      if (tails.get(key) === tail) tails.delete(key);
    };
  };
}

export const hostFileMutationMutex = createKeyedMutex();

export async function removeMatchingIdentity(path, identity) {
  if (!path || !identity) return false;
  try {
    const current = await lstat(path);
    if (current.dev !== identity.dev || current.ino !== identity.ino) return false;
    await rm(path, { force: true });
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
}

export function exchangeAnchored(parentHandle, sourceName, targetName) {
  return new Promise((resolveExchange, rejectExchange) => {
    // GNU mv --exchange maps to renameat2(RENAME_EXCHANGE); --no-copy makes a
    // missing kernel primitive fail closed. Child fd 3 inherits the verified
    // parent directory, so neither operand is reopened through an ambient path.
    const child = spawn(
      '/usr/bin/mv',
      [
        '--exchange',
        '--no-copy',
        '-T',
        '--',
        `/proc/self/fd/3/${sourceName}`,
        `/proc/self/fd/3/${targetName}`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe', parentHandle.fd], windowsHide: true },
    );
    const chunks = [];
    let size = 0;
    child.stderr.on('data', (chunk) => {
      if (size >= 64 * 1024) return;
      const kept = chunk.subarray(0, 64 * 1024 - size);
      chunks.push(kept);
      size += kept.length;
    });
    child.once('error', (error) => rejectExchange(new ApiError(503, `atomic file exchange unavailable: ${error.message}`)));
    child.once('close', (code, signal) => {
      if (code === 0 && !signal) resolveExchange();
      else {
        const stderr = Buffer.concat(chunks).toString('utf8').trim();
        rejectExchange(new ApiError(503, `atomic file exchange unavailable: ${stderr || signal || `exit ${code}`}`.slice(0, 300)));
      }
    });
  });
}
