# Repo research: teamclaude 1.0.8 (installed) for the conversation-affinity fork

Scope: patterns, with a plan-level upstream finding. Research date 2026-09-23. Read-only; nothing outside this scratch dir was modified.

Artifacts in this dir:
- `pristine/package/`: `npm pack @karpeleslab/teamclaude@1.0.8`, extracted
- `pristine-vs-installed.diff`: full `diff -ruN` of pristine vs installed (122 lines)
- `latest/package/`: `npm pack @karpeleslab/teamclaude@1.1.21`, extracted (current upstream)
- `commits.txt`, `commits-older.txt`: upstream commit subjects (395 commits, newest first)
- `routing.md`: upstream `docs/routing.md` at HEAD (explains the 1.1.x conversation routing)
- `tag108-*.js`: upstream files at git tag `v1.0.8` (used to show the tag matches the tarball)
- `tree.txt`, `tree-108.txt`, `tags.txt`: upstream repo trees at HEAD and at v1.0.8, plus the tag list

Installed root: `/Users/charlesabrooker/.nvm/versions/node/v24.4.1/lib/node_modules/@karpeleslab/teamclaude` (called INST below).

---

## 0. Finding that changes the plan: upstream already built most of this feature

Upstream is at **1.1.21** (published 2026-09-20). There are 32 versions after 1.0.8, which was published 2026-06-24. `src/` grew from about 6,000 lines to about 27,400. The upstream repo has **204 test files** under `test/`, run with `node --test --test-timeout=120000`. It also has tsc typechecking, eslint, CI on Node 18/20/22/24, a Dockerfile and a nix module.

Features in 1.1.x that overlap the planned feature (commit subjects from `commits*.txt`):

| Planned item | Upstream status |
|---|---|
| Pin each conversation to one account | **Done.** `distributeSessions: true \| "adaptive"`. Added in #122 (session-aware, 2026-07-22). Changed to pin per weekly bucket in #189. Changed from client session to **per conversation** in #438 (2026-09-20). The key is `x-claude-code-session-id` plus a digest of the first message (`src/conversation.js`, `src/session-tracker.js`). |
| Send new conversations to the account with most headroom (in-flight + quota) | **Mostly done.** Even mode picks the fewest active conversations, then the fewest in-flight requests. Adaptive mode (#290) uses plan tier, AIMD-learned tolerated concurrency and weekly headroom, and tapers toward switchThreshold. Upstream deliberately concentrates on the account with the *least* remaining weekly credit, which is the opposite of "most headroom". See `routing.md` §Adaptive distribution. |
| Cap concurrent in-flight per account, with a bounded in-proxy queue | **Partial.** `src/admission-gate.js` plus `upstream-fetch.js:34-57,236-241` add bounded admission **per upstream origin**, not per account: a queue with a timeout, and a 503 when full. Storm control (#89, `stormRamp`) paces a just-switched-to account. Adaptive concurrency "shapes placement only; it does not bound admission" (`routing.md` line 168). **A per-account admission cap does not exist upstream**, so this is new work in either base. |
| Exponential backoff on 429 honoring retry-after | **Different design upstream.** Upstream classifies 429s three ways: quota rejection, rate-limit and request-scoped (headerless). It absorbs short retry-after values inline (≤60s, `TEAMCLAUDE_RATE_LIMIT_ABSORB_MAX_SECONDS`), makes one failover hop (#271), retries a headerless 429 once after 2s (#431), and holds on exhaustion with `holdSeconds` (#113). It has no exponential ladder. |
| Move a conversation only when its account stays blocked or nears threshold | **Done.** A pin stops being honoured when the account cannot serve the request (blocked, rate-limit hold or quota) or a higher-priority account is available. `routing.md` line 212. |
| Drop priority preemption and the 5h-reset switch for healthy conversations | **Partial.** Upstream keeps priority preemption over pins by design ("Account priority still wins"). The session-reset switch applies to the sticky cursor. Pinned conversations are left alone except on expiry-routing rollover when `preempt` is on. |
| One JSONL record per request with cache_read / cache_creation tokens | **Partial.** Upstream parses `cache_read_input_tokens` and `cache_creation_input_tokens` (`session-tracker.js:263-264`, `account-manager.js:3573`) and records per-session and per-family cost (#192/#241). It also has `--activity-log FILE` (text lines from the TUI activity feed, #112). **I found no per-request JSONL routing log** with queue wait, retries and switch reason. |
| CLI command that summarizes the log | **Not found upstream.** |
| Parse the 429 error body to record the limit kind | Upstream classifies by headers plus `unified-*-status: rejected`, and reads a structured `error.details.error_code` on 403 (`routing.md` line 37). I did not confirm 429-body parsing. |
| Keep the local hand edits | **Upstream contains neither edit.** The 7d/`unifiedStatus==='allowed'`/Sonnet exemption is absent. Upstream gates on `unifiedStatus === 'rejected'` (`latest/package/src/account-manager.js:1835`) and has status-staleness logic, a different approach. Upstream has no `EXHAUSTED_HOLD_*` or `PER_RETRY_HOLD_*`. Its equivalents are `holdSeconds` (config) and the headerless-429 handling. |

Other 1.1.x items that matter: MITM mode now picks an account per request (#60) and terminates with cross-account retry (#65). HTTP/1.1 upstream connections are pooled because of a concurrency serialization bug (#123). A 401 triggers re-auth and retry (#136) and fails over (#439). The config file has an advisory lock (#360). SSE usage is read line by line with a bounded partial (#356). An unused `x-claude-code-session-id` shape is bounded (commit 44f10771).

**Implication for the plan (confidence: high):** the fork's base choice is load-bearing. The candidate bases are:
- (a) fork 1.0.8 plus the hand edits and build everything, as the brief assumes;
- (b) fork upstream 1.1.21 (or HEAD), configure `distributeSessions`, re-apply only the hand edits still needed, and add the missing pieces: per-account admission cap, per-request JSONL log with a summary CLI, and 429-body limit kind;
- (c) upgrade to 1.1.21 as-is with config only.

The plan should evaluate these before committing to (a). One detail favours (a): upstream adaptive mode deliberately concentrates load on the account with least remaining credit, so "most headroom" matches only upstream's `distributeSessions: true` (even) mode.

---

## 1. Hand edits recovered (pristine 1.0.8 vs installed)

Method: `npm pack @karpeleslab/teamclaude@1.0.8`, then `diff -ruN pristine/package INST`. **Only two files differ**: `src/account-manager.js` (1 hunk) and `src/server.js` (4 hunks). `package.json`, README, LICENSE and the other 15 src files, h2/ included, are byte-identical. The upstream git tag `v1.0.8` (4ccad40465) `src/server.js` and `src/account-manager.js` are byte-identical to the tarball (`cmp` exit 0). So the tag plus this diff reproduces the installed tree exactly, and it includes the tag's test suite.

### Hunk A: account-manager.js @@ -298,7 +298,16 @@ (`_isNearQuota`, installed lines 301-310)
- **What:** the 7d-utilization bench (`unified7d >= switchThreshold`) now applies only when `unifiedStatus !== 'allowed'` AND NOT (`unified7dSonnet` is known and below threshold).
- **Why (from its comment):** the 7d unified utilization header can read about 1.0 while Anthropic still serves the account (status `allowed`), usually because only the Sonnet weekly bucket has headroom. Without the edit a healthy account is dropped from rotation and the pool collapses to "all over threshold". The launchd log has 117 "All accounts over threshold" probe lines and 818 "All 4 accounts exhausted" lines.
- **Caveat for the plan:** `unified7dSonnet` is filled **only** by the usage prober (`applyUsageData`, account-manager.js:528-531). `updateQuota` (428-482) does not parse a Sonnet header. So the Sonnet arm depends on `quotaProbeSeconds` > 0. The live config has 900.

### Hunk B: server.js @@ -13,6 +13,29 @@ (new constants, installed lines 16-37)
- `EXHAUSTED_HOLD_MAX_SECONDS`: env `TEAMCLAUDE_EXHAUSTED_HOLD_MAX_SECONDS`, default 120.
- `EXHAUSTED_HOLD_CYCLES`: env `TEAMCLAUDE_EXHAUSTED_HOLD_CYCLES`, default 2.
- `PER_RETRY_HOLD_MAX_SECONDS`: env `TEAMCLAUDE_PER_RETRY_HOLD_MAX_SECONDS`, default 15, minimum 1.
- **Why:** the comments cite observed transient dropouts under 60s, and edge 429s on 2026-07-25 that carried no retry-after, where the old 60s fallback held sockets for 240s.

### Hunk C: server.js @@ -210,6 +233,26 @@ (hold-and-retry when no account is available, installed lines 235-255)
- **What:** when `getActiveAccount` returns null, compute the soonest cooldown (`computeRetryAfter`). If it is ≤ 120s and fewer than 2 hold cycles have run, sleep for cooldown+1s. Then, if the client is still connected, clear `ctx.tried` and re-dispatch with retryCount 0. Otherwise fall through to the synthetic 429.
- **Why:** agent sessions die on a client-visible 429, so a short all-accounts cooldown is waited out server-side.
- **Test impact:** the v1.0.8 test `test/server-429.test.js` expects a bounded, fast 429. With this edit the same test holds up to 2×(retry+1)s, so tests must set `TEAMCLAUDE_EXHAUSTED_HOLD_CYCLES=0` or the constant must be made injectable.

### Hunk D: server.js @@ -307,7 +350,20 @@ (429 classification, installed lines 352-367)
- **What:** adds `isHeaderlessRejection = retry-after missing AND no anthropic-ratelimit-* headers`. The fallback retry-after changes from **60 to 2**.
- **Why (from its comment):** a header-less 429 (only `x-should-retry`) is upstream rejecting the request, not publishing a quota window. The confirmed cause on 2026-07-25 was request shape: an OAuth request without the Claude Code system prompt 429s identically on every account. Sleeping on the same account buys nothing.

### Hunk E: server.js @@ -332,6 +388,18 @@ (rotate instead of sleeping, installed lines 391-402)
- **What:** if the 429 is headerless OR retry-after exceeds 15s, `markRateLimited(account, retryAfter)` and re-dispatch immediately with retryCount+1, which lets `getActiveAccount` rotate. Otherwise the old path runs: sleep retryAfter, then retry.
- **Why:** do not pin one client socket for a long quota window. The Hunk C hold still shields the client.

### Prior variant in the log (not in code)
`~/Library/Logs/teamclaude.log` (launchd stdout; last write Aug 23; the agent plist is now `.plist.disabled`) contains 297 lines reading `429 on "X" — edge/IP throttle (no retry-after, no ratelimit headers) — same account will 429 again`. That string is **not** in any installed file. Those lines (around log line 20706) come before the current wording (first at line 22060). So Hunk D/E went through at least one earlier revision. The installed text is the latest.

Log totals (same file): 2052 headerless-rotate, 593 "waiting Ns", 304 "Persistent 429", 33 "retry-after exceeds cap", 2686 "rate limited for Ns". The headerless 429 is the dominant 429 shape in this fleet.

### Unpatched sibling path
`src/mitm.js:350-367` (`makeQuotaObserver`) still uses the **60s** fallback and has no hold or rotation. It is used only for `run --mitm`. The live sessions use base-URL mode (see §3.7), so the hand edits cover the path that is actually in use.

---

## 2. Upstream check

- `npm view`: versions 1.0.0 to 1.1.21. The 1.0.8 tarball ships `files: ["src/"]` only, so tests exist in git but are not published. 1.0.8 has `engines.node >=18`, `type: module`, **no runtime dependencies**, devDependency eslint, and `test: node --test`. 1.1.21 has engines `>=20`, devDependencies `@types/node`, `eslint` and `typescript`, still no runtime dependencies, and `test: node --test --test-timeout=120000`.
- The upstream tag `v1.0.8` already had 22 tests, including `server-429.test.js`, `rotation-priority.test.js`, `probe-on-exhaustion.test.js`, `quota-persistence.test.js`, `server-reload.test.js`, `server-log.test.js`, `account-uuid-rewrite.test.js`, `h2-relay.test.js` and `mitm-integration.test.js`. **The fork should be seeded from git tag v1.0.8 (tests included) plus `pristine-vs-installed.diff`**, not from the npm tarball.
- Upstream changes to account selection, 429 handling and session affinity after 1.0.8: see §0. Key commits: #60/#65 (MITM per-request plus retry), #68/#77 (bounded 429 recovery, revalidate throttled), #89 (storm control), #113 (holdSeconds), #122/#189/#232/#438/#389 (session and conversation distribution), #271/#307 (one hop; headerless 429 is request-scoped), #290 (adaptive), #321 (per-origin admission), #431 (headerless 429 retried once).
- Upstream does not contain either hand edit (see §0 table).

---

## 3. Request path map (installed 1.0.8, INST/src)

### 3.1 Entry: `server.js`
- `createProxyServer(accountManager, config, hooks, sx)` at :39. `http.createServer(requestHandler)` at :134. MITM `connect` handler at :148.
- `requestHandler` :49-132, in order:
  - auth check (localhost exempt) :52-62
  - `GET /teamclaude/status` :65-69
  - `POST /teamclaude/reload` :74-89
  - `/v1/oauth/token` passthrough (`relayRaw`) :94-97
  - `reqId = ++requestCounter` and `hooks.onRequestStart` :100-101
  - **buffer the full body** :104-108
  - `ctx = {account, status, tried:Set}` :110
  - `forwardRequest(...)` :112
  - `finally hooks.onRequestEnd` :124-127
- **The body is fully buffered before the account is chosen, but it is never JSON-parsed.** A new router can parse `model` and `metadata` and hash the first message at that point, and read `req.headers['x-claude-code-session-id']`.

### 3.2 Account choice
- `forwardRequest` :227 calls `accountManager.getActiveAccount(ctx.tried)` at :234. This is the single global cursor `this.currentIndex` in `account-manager.js:62,76-109`.
- `getActiveAccount`, account-manager.js:76-109, in order:
  - `refreshExpiredQuotas()` at :80, which can call `_switchOnSessionReset` (:251-261, :268-293: the 5h-reset switch)
  - requalify after a probe learns the weekly window :87-91
  - **priority preemption** :92-99
  - `_selectNext` :383-423, which calls `_pickBestAvailable` :337-361 (priority, then unknown weekly first, then soonest weekly reset)
  - `_selectProbe` :147-172 (one probe per 60s when all are over threshold)
- `_isAvailable` :174-192 checks disabled, throttled-until, exhausted/error and `_isNearQuota` (:295-324, Hunk A).
- **In the live config every `priority` is null, so all are 0.** Priority preemption at :97-98 therefore never fires today. Dropping it changes behaviour only for users who set priorities.
- Other state writers: `selectActiveAccount` :370-381 (startup), `markRateLimited` :544-550, `setDisabled` :499-508, `updateQuota` :428-482, `updateUsage` :487-492 (input and output totals only), `applyUsageData` :515-539 (prober), `ensureTokenFresh` :557+ (coalesced refresh; `refreshFn` injectable at :33-36 "for tests"), `export/restoreQuotaState` :667-694, `getStatus` :696+.

### 3.3 Upstream fetch
- server.js :285-309 builds the headers:
  - drops hop-by-hop headers, `x-api-key` and `accept-encoding`
  - injects `authorization: Bearer <token>` (OAuth) or `x-api-key`
  - `patchAccountUuid(body, account.accountUuid)` at :309
- `upstreamFetch(url, opts, sx, route)` at :329 is in `upstream-fetch.js:18-21`. It is plain global `fetch` unless sx is provisioned. The live config has `sx.mode:"always"` but no `sx.apiKey`, so sx is dormant and upstream traffic goes through global fetch (undici). The sx path, :23-85, uses `https.request` through the sx tunnel.
- 1.0.8 has **no admission, pooling or concurrency control of its own**. Upstream #123 later found an HTTP/1.1 serialization bug in its node:http path. 1.0.8's base-URL path uses undici fetch, so that bug probably does not apply here. Not verified.

### 3.4 429 and 5xx paths plus the retry loop
- The retry loop is **recursion**: `forwardRequest(..., retryCount+1, ...)` at :282, :386, :402, :409, :479, and the hold re-entry at :254 with retryCount 0. `maxRetries = accountManager.accounts.length` at :228 (4 live).
- 429 at :347-410:
  - retry-after parse :352
  - headerless classification :364-365
  - fallback 2s and clamp to [1,300] :366-367
  - **error body discarded** by `upstreamRes.body?.cancel()` at :369, so the limit kind is lost here
  - sx switching :374-376
  - "Persistent 429" when `retryCount >= maxRetries` :383-387
  - rotate branch :391-402
  - sleep-and-retry on the same account :403-409
- **5xx is not special-cased.** Any non-429 status, 5xx and 529 included, goes straight to the client (:412-453).
- Thrown errors :454-490:
  - transient codes (`fetch failed`, ECONNRESET, ECONNREFUSED, ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT) cause `res.destroy()` with no retry
  - other throws add the account to `ctx.tried` and fail over, only if headers have not been sent
- `err.log` shows many `fetch failed` lines (transient, so the connection was dropped).
- Account `status==='error'` after the token refresh also fails over (:280-283).

### 3.5 Response streaming and usage
- Rate-limit headers are extracted and `updateQuota` is called at :337-343. This runs for every response, 429 included.
- `res.writeHead` :428. SSE goes through `streamResponse` (:496-546): chunk forward, backpressure, disconnect bail-out, and a `\n\n` event split buffer. Non-SSE goes through `arrayBuffer` and `extractUsageFromBody` (:564-573).
- `parseSSEUsage` :548-562 reads **only** `message_start.message.usage.input_tokens` and `message_delta.usage.output_tokens`. `extractUsageFromBody` reads input and output only. Adding `cache_read_input_tokens` and `cache_creation_input_tokens` means extending these two functions. `message_start.message.usage` carries the cache fields.
- `streamResponse` has no end-of-request callback carrying usage. A JSONL writer needs `streamResponse` to return the parsed usage, or needs a per-request accumulator passed in.

### 3.6 Existing logging
- `config.logDir` / `--log-to DIR` (index.js:96-98) enables the per-request **full dump** in `openRequestLog` (server.js:201-218). The file is `<YYYYMMDD_HHMMSS.mmm>_<reqId>.log` and holds headers, masked auth and full bodies. It is not structured, and a request that only got 429s writes no file (:311-313).
- `request-log.js` holds the MITM taps:
  - `makeMitmTap(logDir, accountName)` :88+ writes files `*_mitm_<n>.log`
  - `BodyWriter` :67
  - `makeActivityTap(hooks, accountName)` :154-183 maps relay stream ids to `m<n>` ids and calls `hooks.onRequestStart/Routed/End`
  - `combineTaps` :186-194
- **The live config has no `logDir`, and the running server was not started with `--log-to`**, so there are no request or header logs on disk. There is no `~/.teamclaude` directory. Launchd stdout and stderr (`~/Library/Logs/teamclaude.log` and `.err.log`) hold only `[TeamClaude]` console lines, stopping 2026-08-23.

### 3.7 Lifecycle, state files and cutover
- Config: `getConfigPath()` = `$TEAMCLAUDE_CONFIG` or `${XDG_CONFIG_HOME:-~/.config}/teamclaude.json` (config.js:6-10). State: `teamclaude.state.json` alongside it (:18-21), holding `{quota:{0..3}}`.
- Live config shape, no secrets read:
  - keys: `accounts`(4, all oauth), `proxy{apiKey,port}`, `quotaProbeSeconds: 900`, `switchThreshold: 0.98`, `sx{mode:"always"}`, `upstream`
  - **`proxy.port = 13456`**
  - account fields: accessToken, accountUuid, disabled, expiresAt, name, orgName, orgUuid, refreshToken, source, type. None has priority.
- Server start (`serverCommand`, index.js:93-311):
  - load config
  - `resolveAccounts`
  - `new AccountManager` :116
  - restore state :121-125
  - `selectActiveAccount` :129
  - `onTokenRefresh` writes tokens to config through `atomicConfigUpdate` :139-166
  - sx setup :176-182
  - `reloadAccounts` :188-208 (sync accounts, sx, probe interval; used by the TUI 'R' key and `POST /teamclaude/reload`)
  - TUI and hooks :213-250. The hooks exist **only when the TUI runs**; headless has no onRequest hooks.
  - `listen(port)` :262
  - quota persisted every 60s :293
  - `Prober` started :297-298
  - SIGINT/SIGTERM `shutdown` (headless only) :300-310: persist state, then `server.close()`, then exit
- No PID file, lock file or graceful drain beyond `server.close`.
- Running now: PID 46396 `teamclaude server`, foreground in a terminal (stat `S+`, started Sep 18), so the TUI is likely on. The launchd agent `com.greentree.teamclaude` is **disabled** (`~/Library/LaunchAgents/com.greentree.teamclaude.plist.disabled`, which ran `node INST/src/index.js server --headless` with KeepAlive). The `tc()` zsh function (`~/.zshrc:95-184`) drives start/stop/restart through launchctl, or through `lsof` port kill for a manual server.
- Clients: `teamclaude run` (index.js:444-499) probes the port and spawns `claude` with `ANTHROPIC_BASE_URL=http://localhost:<port>`, or with HTTPS_PROXY and NODE_EXTRA_CA_CERTS under `--mitm`. **The env is fixed when claude is spawned.** The live claude child (PID 1357) has `ANTHROPIC_BASE_URL=http://localhost:13456` and no HTTPS_PROXY, so it uses **base-URL mode**. 4-5 `teamclaude run` wrappers are alive.
- Cutover implication:
  - Existing sessions keep reaching port 13456. A fork on another port serves only newly launched sessions, which allows a canary run using a second config via `TEAMCLAUDE_CONFIG` with a different `proxy.port`.
  - The final swap must rebind 13456. During that gap a request gets ECONNREFUSED, which Claude Code retries on its own; that part is unverified here.
  - `server.close()` waits for in-flight requests.
  - Both processes would write the same config (token refresh) and state files if they share `TEAMCLAUDE_CONFIG`. 1.0.8 has no config lock (upstream added one in #360). Two live processes refreshing the same OAuth refresh token is a token-rotation race, so the canary should use a disjoint account set or accept the risk.
- If `run` finds no proxy up, it launches claude **directly**, bypassing the pool (index.js:455-480).

### 3.8 Prober (`prober.js`, 82 lines)
Opt-in, driven by `quotaProbeSeconds` (live: 900s). `probeAll` covers the OAuth accounts in parallel and skips overlapping cycles. `probeOne` does `ensureTokenFresh`, then `fetchUsage(token)` (oauth.js, `/api/oauth/usage`, zero spend), forces a refresh and retries once on 401, then calls `applyUsageData`. `probeFn` is injectable. `reschedule(ms)` changes the interval live.

### 3.9 TUI in-flight tracking (`tui.js`)
`this.active = new Map()` at :128. `onRequestStart` :181, `onRequestRouted` :186, `onRequestEnd` :191-193. The header shows `N active` at :575-576. This is **display only and exists only with the TUI**. No per-account in-flight count exists anywhere in AccountManager. The router needs its own counter, incremented at dispatch and decremented at stream end, error or client close.

### 3.10 account-uuid-rewrite.js (115 lines)
`AccountUuidPatcher` (a streaming byte state machine, :18-110) and `patchAccountUuid(buf, uuid)` at :111. It finds top-level `metadata.user_id`, a string holding **escaped JSON**, then the `account_uuid\":\"` prefix inside it (:16). It overwrites the 36-character UUID with the same length, so content-length is unchanged, and it patches only once. It does not parse JSON. **It confirms Claude Code's `metadata.user_id` is a JSON-encoded string containing `account_uuid`.** It likely also carries a session id; not confirmed locally because no body logs exist.

### 3.11 CLI command registration (`index.js`)
- A top-level `switch (command)` at :20-89. Each case is `await xCommand(); process.exit(0); break;`. Unknown non-flag input prints help and exits 1. No command starts the server.
- Helpers: `argValue(flag)` :1115, and `showHelp()` :876 (hand-maintained usage text; add the new command there).
- Pattern for a `log summary` command: add `case 'log': await logCommand(); process.exit(0); break;` and branch on `args[1]==='summary'`. `status` (:503) is the closest existing read-only reporter.

---

## 4. What the routing point can see

- **Headers:** the full client headers (`req.headers`) are available at `forwardRequest` in base-URL mode. Evidence that Claude Code sends `x-claude-code-session-id`:
  - upstream `latest/package/src/server.js:946-952`, `session-tracker.js:7`, `conversation.js:5`
  - upstream docs: "Claude Code sends the same session id for its own turns and for every subagent it launches"
  - upstream measured that parallel subagents share the system prompt and tools byte for byte and differ only in their first message (`conversation.js:41-45`)
  - So **the session id header is NOT a conversation id**. Pinning on it alone funnels subagent fan-out onto one account (upstream #109 and #438).
- **Body:** available as a Buffer before selection. It carries `model`, `metadata.user_id` (escaped JSON with `account_uuid`), `system`, `tools` and `messages`. Upstream's conversation key is the session id header plus a SHA over the first message's raw bytes, capped at 64 KiB and bounded in how far it searches for the start of `messages`.
- **Local header evidence:** none on disk. There is no logDir, `teamclaude.log` has no `session-id` or `x-claude-code` strings (grep count 0), and `~/.teamclaude` does not exist. To observe headers first-hand, run a canary with `--log-to` (it masks auth to 20 characters but writes full bodies; disk-sensitive).
- **MITM mode (1.0.8):** the account is picked **once per CONNECT tunnel** (`mitm.js:152`) and bytes are relayed transparently (h2 or h1). Headers and body are visible only as frames inside `h2/relay.js`, after the account is already fixed, and there is no retry. Per-request routing in MITM mode would need upstream's #60/#65 rework. Not in use by the live sessions.

---

## 5. Runtime, module type and test approach

- Node **v24.4.1** (launchd plist and nvm; v22.17.0 is also installed and has no teamclaude). ESM (`"type": "module"`, top-level await in index.js). **Zero runtime dependencies.** Uses `node:http`, `node:https`, `node:tls`, `node:net`, `node:crypto` and global `fetch`/undici.
- Lightest viable approach: **`node:test` plus `node:assert/strict`, which upstream already uses.** Seed `test/` from upstream tag v1.0.8 (22 files).
- Pure or nearly pure, unit-testable directly:
  - `AccountManager` selection (`_isNearQuota` for Hunk A, `_pickBestAvailable`, `getActiveAccount`, `markRateLimited`, `updateQuota` header parsing, `export/restoreQuotaState`). The constructor takes plain account objects plus an injectable `refreshFn`, and uses `Date.now()` directly, so time-dependent tests need `mock.timers` from node:test or crafted timestamps.
  - `patchAccountUuid`, `AccountUuidPatcher`, `parseSSEUsage` and `extractUsageFromBody` (not exported today; export them or move them to a module), `computeRetryAfter`.
  - The new pieces: conversation-key derivation, placement scoring, the per-account semaphore and queue, backoff schedule, 429-body classifier, JSONL record builder, log summarizer. Design these as pure modules.
  - `Prober` with an injected `probeFn`.
- Needs a fake upstream: anything through `forwardRequest`. The pattern is in upstream `test/server-429.test.js`:
  - `http.createServer` as upstream on port 0
  - `createProxyServer(am, {proxy:{apiKey:'k'}, upstream:'http://127.0.0.1:<p>'})`
  - `fetch` against the proxy
  - This works because `upstreamFetch` is plain fetch with sx off.
  - The fake upstream can script sequences: 429 with or without retry-after, headerless 429, `anthropic-ratelimit-unified-*` headers, SSE bodies with `message_start` usage including cache fields, slow streams to test concurrency caps and queue wait.
- Test hazards:
  - the Hunk C hold (120s×2) and the sleep-and-retry path (≤15s) make tests slow; use env overrides or injectable constants
  - `console.log` noise
  - module-level constants read env at import time, so set env before the dynamic `import()` or refactor to config injection

---

## 6. Risks and conventions for the plan

1. Base choice (§0) is the dominant risk. Building on 1.0.8 re-implements months of upstream work, including its hard-won edge cases. The biggest example is keying on conversation rather than session id.
2. Per-account in-flight counting must decrement on every exit path: stream end, client disconnect (`res.destroyed` checks at :252, :408, :507), thrown errors, and the recursive re-dispatch. Recursion makes "one record per request" easy to double-count; the record should come from `requestHandler`'s `finally` (:123-128), not from `forwardRequest`.
3. Queueing before selection versus after: the Hunk C hold already sleeps before selection. A per-account queue plus the hold plus a backoff sleep can stack, so bound the total wait per request.
4. The hand-edit semantics to preserve: the headerless 429 is request-scoped (rotate, no long sleep) and the dominant 429 in this fleet (2052 of about 2900 logged). Exponential backoff on the *same* account would contradict Hunk D/E for headerless 429s. Upstream reached the same conclusion (#307, #431).
5. Sonnet-exemption (Hunk A) depends on the prober being on.
6. Two proxy processes sharing one config or state file during cutover means token-refresh races and state clobbering. 1.0.8 has no lock.
7. Style conventions in 1.0.8: long "why" comments above non-obvious branches, `[TeamClaude]` log prefix, env-overridable constants with `Math.max` clamps, injectable dependencies for tests (`refreshFn`, `probeFn`), zero dependencies, ESM.
