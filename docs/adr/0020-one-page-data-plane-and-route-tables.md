# ADR 0020 — One browser data plane, one route table per owner

Status: accepted (0.5.0).

## Context

The 0.4.0 split made four independent Loader rows and four independent browser
bundles. Two costs were left over from the single-row era:

1. **Four copies of the browser data plane.** `packages/core/client/feed.js`
   was bundled into each row and each bundle called `createGitFeed()` for
   itself. A normal page therefore held four SSE connections (four of the
   browser's six HTTP/1.1 sockets), four 15 s poll timers, four learned-alias
   tables and four `localStorage` writers. The host saw four event streams for
   one page, and the no-MergeDiff page load paid the same browser socket budget
   as four GUI tabs.
2. **Repeated read-path work on the host.** Authorization and snapshot compute
   had a detected Git directory in hand, but `readMetadata()` asked
   `git rev-parse --git-dir` again for every metadata read. The same read path
   also re-read every unchanged untracked file on every badge recompute, and
   the fetch scheduler had a *start* budget per tick but no bound on how many
   fetches were in flight; ADR 0018 noted up to ~12 concurrent fetches on a
   burst. The API module that implemented all of this had grown to 2,021 lines.

None of these were correctness bugs; they were the cost of shipping the modular
surface without a page-level and read-path budget.

## Decision

**Browser: one page-global feed, leased by each bundle.**

`createGitFeed()` becomes a ref-counted lease over one instance stored in
`window.__dshBwSharedGitFeedV1`. The first caller creates it; later callers join
the same store, SSE stream and timer; the last release disposes it and removes
the registry entry. A lease exposes the same `{ store, track, untrack, refresh,
dispose }` shape as before, so surfaces do not know how many rows are mounted.
The key is versioned because the four bundles are separate artifacts: a
partially reloaded page must get a fresh instance rather than hand a 0.5.x
facade to a 0.4.x copy. `{ shared: false }` remains the isolated-instance seam
for offline suites and a context without a `window`; diagnostics
(`sharedFeedRefCount`, `sharedFeedStore`) never create the registry entry.

**Host: thread proven facts instead of re-proving them cheaply.**

* `metadataPathFor(cwd, { gitDir })` and `readMetadata(cwd, { gitDir })` use the
  detected Git dir. The hub, authorizer callers, diff and managed-worktree
  validation pass the authorized `gitDir`; creation and recovery paths that do
  not have one keep discovering.
* Untracked line counts are cached by the file's complete stat identity
  (dev, ino, size, mtime, ctime) with a 2 s timestamp-granularity guard. This is
  a display fact (DiffStat), not a security proof: the cache is keyed by the
  same stat Git's own `status` used, and a changed file misses it.
* The fetch scheduler enforces a hard in-flight cap (`MAX_CONCURRENT_FETCHES =
  2`) in addition to the per-tick start budget. PR polling re-authorizes its
  due targets concurrently instead of serially.
* The boot diagnostic over the default worktree namespace reads each linked
  checkout's `.git` file and passes its Git dir to `readMetadata`, instead of
  paying one `rev-parse --git-dir` per entry (the scan is bounded at 200, so
  this used to be up to 200 spawns before the first snapshot).
* esbuild builds the four browser targets concurrently.

**Host: split the HTTP surface by change reason.**

`packages/core/lib/api.js` becomes the transport shell (URL parsing, group
switch, request tracking, SSE, dispatch, lifecycle) and compatibility entry.
The rest moves to focused modules:

| Module | Owns |
| --- | --- |
| `api/http.js` | route-group contract, JSON bodies/responses, origin checks |
| `api/context.js` | authorization, repository-family gate, stable-root execution, Workspace reconciliation |
| `api/file-anchor.js` | dirfd/path-mode anchoring and atomic file exchange |
| `api/routes/data.js` | always-on read plane (`detect`, `pulls`, `snapshots`…) |
| `api/routes/worktree.js` | worktree creation/listing/archive/cleanup + deferred recovery |
| `api/routes/diff.js` | diff, commits, raw image projection |
| `api/routes/files.js` | the text-editor protocol |
| `api/routes/actions.js` | the action ladder |
| `api/routes/status.js` | workspace badge rows |

Each route table is an object keyed by `METHOD /path`; dispatch is a map lookup
and a duplicate key fails at mount. Route modules receive the context instead
of reaching into engine options, so a new route cannot invent a weaker
authorization path. No route, status code or response shape changed; the
feature-group 404 still runs before authorization.

## Rejected alternatives

**Minify the four bundles.** Tempting for download size, but the offline suites
assert source shapes on the exact bytes the build produces (`test/client-smoke`
looks for the resolver's service key and the attach function's structure).
Publishing an artifact that CI never exercised is worse than the bytes saved;
size work has to come with guards that read the minified output.

**Cache the ownership `git worktree list` proof.** It dominates managed-worktree
authorization, but a short TTL can authorize a just-deleted checkout or reject a
just-created one until it expires. Fail-closed correctness at a 2 s window is
still a window; the metadata spawn removal is the safe half of the cost.

**Cache the local-config safety inspection.** `inspectExecutableLocalConfig`
spawns one `git config` for status/diff/add and decides whether repository
filters may execute. A cache would turn a one-second config change into a
security bypass. The bind stays.

**Drop the second authorization in `ensureTarget`.** It is a race guard around
the detect step. The metadata change already makes each authorization cheaper;
removing a guard to save one worktree-list spawn is the wrong trade.

## Consequences

* One page has one feed regardless of how many rows are enabled; a bundle
  reload joins the live feed until every surface has applied.
* A cold managed-worktree authorization no longer pays a `rev-parse --git-dir`
  spawn per metadata read; warm badge recomputes no longer re-read unchanged
  untracked files.
* The HTTP surface is nine files whose names state their contract. `api.js`
  keeps the named exports host tests and `engine.js` import, so no caller or
  route test changed.
* 0.5.0 is a compatible minor release: routes, response shapes, patch rows and
  configuration keys are unchanged. The only observable browser difference is
  one event stream and one poll loop per page.
