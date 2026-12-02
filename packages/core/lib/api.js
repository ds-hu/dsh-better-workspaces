/**
 * api.js — the same-origin HTTP surface for the client half, mounted on the
 * harness webServer under `/better-workspaces/api`. JSON everywhere plus one
 * SSE stream (`GET /events`) that re-emits hub snapshots on change.
 *
 * This module is the transport shell: URL parsing, the feature-group switch,
 * request tracking/abort, SSE fan-out, dispatch and lifecycle. The route
 * handlers live in `./api/routes/`, the workspace authorization/mutation
 * guarantees in `./api/context.js`, the filesystem anchors in
 * `./api/file-anchor.js` and the wire helpers in `./api/http.js`.
 *
 * Boundary safety: cwd/path values only select a registry-backed Workspace or
 * verified managed worktree. File paths must remain inside it both lexically
 * and after realpath resolution; Git revisions are typed before execution.
 *
 * The named exports below are the 0.3.x/0.4.x module surface host tests import
 * directly; they re-export from the focused modules so the split is invisible
 * to callers (`packages/core/lib/index.js` and `engine.js` keep importing this
 * path).
 */
import {
  actionFailureStatus,
  ApiError,
  API_PREFIX,
  groupForPath,
  readBody,
  sameOrigin,
  sendJson,
  worktreeFailureStatus,
} from './api/http.js';
import { createApiContext } from './api/context.js';
import { createActionRoutes } from './api/routes/actions.js';
import { createDataRoutes } from './api/routes/data.js';
import { createDiffRoutes } from './api/routes/diff.js';
import { createFileRoutes } from './api/routes/files.js';
import { createStatusRoutes } from './api/routes/status.js';
import { createWorktreeRoutes } from './api/routes/worktree.js';

export {
  API_GROUPS,
  API_PREFIX,
  firstForwarded,
  groupForPath,
  isLoopbackPeer,
  sameOrigin,
} from './api/http.js';

const MAX_SSE_CLIENTS = 32;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;

/**
 * Build the webServer route + SSE broadcaster bound to one hub.
 *
 * `options.groups` is the 0.4.0 feature switch: a `Set<string>` of enabled
 * route groups (or a function returning the live set). Omitted/`null` means
 * every group is enabled — the 0.3.x behaviour the host suites depend on.
 * The runtime in `engine.js` passes a function, because its rows claim and
 * release groups while they mount and dispose.
 *
 * @returns {{route:object, broadcast:(snapshot:object)=>void, dispose:()=>void}}
 */
export function createApi(hub, options = {}) {
  const groups = options.groups;
  const enabledGroups = () => {
    const current = typeof groups === 'function' ? groups() : groups;
    if (current === undefined || current === null) return null;
    return current;
  };
  const groupEnabled = (group) => {
    const current = enabledGroups();
    if (current === null) return true;
    return typeof current.has === 'function' ? current.has(group) : Array.from(current).includes(group);
  };

  const context = createApiContext(options);
  const routeApi = { ...context, hub, sendJson, readBody, actionFailureStatus, worktreeFailureStatus };
  // Route ownership is data, so a feature module's routes are registered by
  // building its table, not by threading four boolean flags through one
  // 1,500-line if-chain. Duplicate keys cannot silently shadow: the table is
  // keyed by METHOD + path, exactly like API_GROUPS.
  const routes = new Map();
  for (const table of [
    createDataRoutes(routeApi),
    createWorktreeRoutes(routeApi),
    createDiffRoutes(routeApi),
    createFileRoutes(routeApi),
    createActionRoutes(routeApi),
    createStatusRoutes(routeApi),
  ]) {
    for (const [key, routeHandler] of Object.entries(table)) {
      if (routes.has(key)) throw new Error(`api: duplicate route ${key}`);
      routes.set(key, routeHandler);
    }
  }

  const sseClients = new Set();
  const writeSse = (res, chunk) => {
    try {
      if (res.destroyed || res.writableEnded || (res.writableLength || 0) > MAX_SSE_BUFFER_BYTES) {
        sseClients.delete(res);
        res.destroy?.();
        return false;
      }
      res.write(chunk);
      if ((res.writableLength || 0) > MAX_SSE_BUFFER_BYTES) {
        sseClients.delete(res);
        res.destroy?.();
        return false;
      }
      return true;
    } catch {
      sseClients.delete(res);
      res.destroy?.();
      return false;
    }
  };
  const heartbeat = setInterval(() => {
    for (const res of sseClients) writeSse(res, ':hb\n\n');
  }, 25000);

  const lifecycle = new AbortController();
  const inflightRequests = new Set();
  let disposed = false;

  const broadcast = (snapshot) => {
    if (disposed || sseClients.size === 0) return;
    let data;
    try {
      data = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
    } catch {
      return;
    }
    for (const res of sseClients) writeSse(res, data);
  };

  const handler = async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://dsh.local');
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad url' });
      return;
    }
    if (disposed) return sendJson(res, 503, { ok: false, error: 'API is stopping' });
    const sub = url.pathname.slice(API_PREFIX.length) || '/';
    const query = url.searchParams;
    // Feature switch before anything else: a route of a row that is not
    // mounted answers the documented disabled-feature shape, never an
    // authorization or filesystem answer computed on its behalf. Unknown paths
    // (groupForPath → null) keep the 0.3.x `unknown route` 404 below.
    const routeGroup = groupForPath(req.method, sub);
    if (routeGroup !== null && !groupEnabled(routeGroup)) {
      return sendJson(res, 404, { ok: false, error: 'feature module disabled' });
    }
    if (req.method === 'POST') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.split(';', 1)[0].trim() !== 'application/json') {
        return sendJson(res, 415, { ok: false, error: 'application/json required' });
      }
      if (!sameOrigin(req) || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        return sendJson(res, 403, { ok: false, error: 'same-origin request required' });
      }
    }
    let finishRequest;
    const requestCompletion = new Promise((resolve) => { finishRequest = resolve; });
    inflightRequests.add(requestCompletion);
    options.onRequestStart?.(sub);
    const requestAbort = new AbortController();
    const abortQueuedMutation = () => requestAbort.abort();
    const abortOnPrematureClose = () => {
      if (!res.writableEnded) requestAbort.abort();
    };
    req.once('aborted', abortQueuedMutation);
    res.once('close', abortOnPrematureClose);
    lifecycle.signal.addEventListener('abort', abortQueuedMutation, { once: true });
    if (lifecycle.signal.aborted) requestAbort.abort();
    try {
      // SSE is transport, not a feature route: it owns the response for its
      // entire lifetime and must not be wrapped in a JSON return contract.
      if (req.method === 'GET' && sub === '/events') {
        if (sseClients.size >= MAX_SSE_CLIENTS) return sendJson(res, 503, { ok: false, error: 'too many event streams' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        sseClients.add(res);
        writeSse(res, 'retry: 5000\n:connected\n\n');
        req.on('close', () => sseClients.delete(res));
        req.on('error', () => sseClients.delete(res));
        return; // keep the response open
      }

      const route = routes.get(`${req.method} ${sub}`);
      if (!route) return sendJson(res, 404, { ok: false, error: `unknown route ${sub}` });
      await route(req, res, { query, signal: requestAbort.signal });
    } catch (error) {
      const status = error instanceof ApiError ? error.status : error?.code === 'ABORT_ERR' ? 499 : 500;
      if (!res.headersSent) sendJson(res, status, { ok: false, error: String(error?.message ?? error).slice(0, 400) });
      else res.end();
    } finally {
      req.off('aborted', abortQueuedMutation);
      res.off('close', abortOnPrematureClose);
      lifecycle.signal.removeEventListener('abort', abortQueuedMutation);
      inflightRequests.delete(requestCompletion);
      finishRequest();
    }
  };

  const route = { kind: 'prefix', path: API_PREFIX, handler };
  const dispose = async () => {
    if (!disposed) {
      disposed = true;
      lifecycle.abort();
    }
    clearInterval(heartbeat);
    for (const res of sseClients) {
      try {
        res.destroy?.();
        if (!res.destroy) res.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();
    await Promise.allSettled([...inflightRequests]);
  };
  return { route, broadcast, dispose };
}
