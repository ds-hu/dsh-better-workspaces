/**
 * api/http.js — the wire half of the HTTP surface: route ownership metadata,
 * JSON responses, body parsing and same-origin/forwarded-header checks.
 *
 * Everything here is policy about the HTTP exchange, not about workspaces. The
 * route modules and `context.js` depend on it; it depends on no route.
 */
import { resolve } from 'node:path';
import { isWithinRoot } from '../authorize.js';

export const API_PREFIX = '/better-workspaces/api';

/**
 * Every route the prefix router answers, tagged with the feature row that owns
 * it (docs/ARCHITECTURE-modules.md §5). 0.4.0 mounts four independent Loader
 * rows; each row claims the groups its browser surface calls, and the runtime
 * (engine.js) always owns `data` so a read-only row such as bw-forge still has
 * its data plane. A route whose group nobody claimed is a *disabled feature*,
 * not an unknown route: it answers 404 before authorization, so a switched-off
 * row cannot leak even an authorization answer.
 */
export const API_GROUPS = Object.freeze({
  data: Object.freeze(['GET /detect', 'POST /snapshots', 'GET /snapshot', 'GET /events', 'GET /pulls', 'GET /pull']),
  diff: Object.freeze(['GET /diff', 'GET /commits', 'GET /raw']),
  file: Object.freeze(['GET /file', 'POST /file']),
  actions: Object.freeze(['GET /actions', 'POST /action']),
  archive: Object.freeze(['GET /worktrees/deferred', 'POST /worktrees/finalize-delete']),
  worktree: Object.freeze([
    'GET /branches',
    'GET /worktrees',
    'POST /worktrees',
    'POST /worktrees/archive',
    'POST /worktrees/cleanup',
  ]),
  status: Object.freeze(['GET /worktree-workspaces']),
});

const ROUTE_GROUPS = new Map();
for (const [group, routes] of Object.entries(API_GROUPS)) {
  for (const route of routes) ROUTE_GROUPS.set(route, group);
}

/**
 * The feature group owning `METHOD /sub`, or `null` for a path this router does
 * not serve at all. The `null` distinction matters: an unknown path must keep
 * its 0.3.x `unknown route` 404, while a known path of a disabled row answers
 * the feature-disabled 404.
 *
 * @param method - request method (`GET`, `POST`, …).
 * @param sub - pathname below {@link API_PREFIX}, including the leading slash.
 * @returns {string|null}
 */
export function groupForPath(method, sub) {
  if (typeof method !== 'string' || typeof sub !== 'string') return null;
  return ROUTE_GROUPS.get(`${method.toUpperCase()} ${sub}`) ?? null;
}

export const TEXT_MAX_BYTES = 1024 * 1024;

export function sendJson(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function actionFailureStatus(actionName, result) {
  if (Number.isInteger(result?.status) && result.status >= 400 && result.status <= 599) return result.status;
  if (result?.reason === 'inspect-failed') return 500;
  if (['target-unauthorized', 'not-managed'].includes(result?.reason)) return 403;
  if (result?.reasonKey === 'actions.commit.noMessage') return 422;
  const conflict = result?.reasonKey || ['merge-in-progress', 'conflict', 'dirty', 'ahead', 'unpushed', 'unsafe'].includes(result?.reason);
  if (conflict) return 409;
  if (['pull', 'push', 'fetch', 'createPr', 'mergePr', 'enableAutoMerge', 'disableAutoMerge'].includes(actionName)) return 502;
  return 500;
}

export function worktreeFailureStatus(result) {
  if (Number.isInteger(result?.status)) return result.status;
  const reason = result?.error || result?.reason;
  if (['dirty', 'ahead', 'unpushed', 'active-session', 'unsafe'].includes(reason)) return 409;
  if (reason === 'not-managed') return 403;
  return 500;
}

export function readBody(req, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > TEXT_MAX_BYTES) {
      req.resume();
      rejectPromise(new ApiError(413, 'body too large'));
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      const error = Object.assign(new Error('request aborted'), { code: 'ABORT_ERR', name: 'AbortError' });
      settle(rejectPromise, error);
      req.destroy();
    };
    const onError = (error) => settle(rejectPromise, error);
    const onData = (chunk) => {
      size += chunk.length;
      if (size > TEXT_MAX_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    };
    const onEnd = () => {
      if (tooLarge) return settle(rejectPromise, new ApiError(413, 'body too large'));
      if (chunks.length === 0) return settle(resolvePromise, {});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(400, 'JSON object required');
        settle(resolvePromise, parsed);
      } catch (error) {
        settle(rejectPromise, error instanceof ApiError ? error : new ApiError(400, 'malformed JSON'));
      }
    };
    if (signal?.aborted) return onAbort();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Resolve `rel` inside `cwd`; null on escape attempts. */
export function safeResolve(cwd, rel) {
  if (typeof cwd !== 'string' || cwd === '') return null;
  const base = resolve(cwd);
  if (rel === undefined || rel === null || rel === '') return base;
  if (typeof rel !== 'string') return null;
  const target = resolve(base, rel);
  if (!isWithinRoot(base, target)) return null;
  return target;
}

/** First entry of a forwarded header list, normalized; null when absent/empty. */
export function firstForwarded(value) {
  if (typeof value !== 'string') return null;
  const first = value.split(',', 1)[0].trim().toLowerCase();
  return first === '' ? null : first;
}

/**
 * Is the TCP peer a loopback address? Trustworthy local reverse proxies (e.g.
 * cloudflared) connect from there, and browsers cannot forge X-Forwarded-*
 * (forbidden header names), so only this class of peer may vouch for the
 * browser-visible scheme/host. Remote peers stay bound to the socket truth.
 */
export function isLoopbackPeer(socket) {
  const raw = socket?.remoteAddress;
  if (typeof raw !== 'string') return false;
  const address = raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
  return address === '::1' || address.split('.', 1)[0] === '127';
}

export function sameOrigin(req) {
  const rawOrigin = req.headers.origin;
  const host = req.headers.host;
  if (typeof rawOrigin !== 'string' || typeof host !== 'string') return false;
  let origin;
  try {
    origin = new URL(rawOrigin);
  } catch {
    return false;
  }
  const socketProtocol = req.socket?.encrypted ? 'https' : 'http';
  if (origin.host.toLowerCase() === host.toLowerCase() && origin.protocol === `${socketProtocol}:`) return true;
  // TLS-terminating tunnels/proxies speak plain HTTP to this server, so the
  // socket scheme cannot describe what the browser saw. Only a loopback peer
  // may supply that missing context, and only through an explicit forwarded
  // header (a direct loopback request without one keeps the strict check).
  if (!isLoopbackPeer(req.socket)) return false;
  const forwardedProto = firstForwarded(req.headers['x-forwarded-proto']);
  const forwardedHost = firstForwarded(req.headers['x-forwarded-host']);
  if (forwardedProto === null && forwardedHost === null) return false;
  const effectiveHost = forwardedHost ?? host.toLowerCase();
  const effectiveProtocol = forwardedProto ?? socketProtocol;
  return origin.host.toLowerCase() === effectiveHost && origin.protocol === `${effectiveProtocol}:`;
}

