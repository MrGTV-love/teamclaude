---
title: Conversation-Affinity Account Rotation - Plan
type: feat
date: 2026-09-22
topic: conversation-affinity-rotation
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
deepened: 2026-09-23
---

# Conversation-Affinity Account Rotation - Plan

**Target repo:** the personal teamclaude fork rooted at this plan's home folder (`~/Projects/teamclaude`), seeded from upstream `KarpelesLab/teamclaude` tag `v1.1.21`. All paths below are relative to that root.

## Goal Capsule

- **Objective:** Claude Code work routed through teamclaude keeps flowing without 429 retry storms. A conversation pays the full cache-creation cost only when it truly has to change accounts.
- **Means:** A personal fork of upstream teamclaude 1.1.21 that turns on its conversation pinning and adds a per-account stream cap, a per-request log, a log summary command, and calmer 429 handling (KTD1).
- **Product authority:** The founder (sole operator of the proxy and its four accounts). The fork is the only surface in scope. The Vernant repo is not touched.
- **Authority order:** Requirements (R-IDs) win on product behavior. KTDs win on mechanism. Units override neither.
- **Stop conditions:** Stop and ask when a change would move a healthy pin for any reason other than R8, when a test would need to log a token or prompt text, or when the swap (U10) would run against the live proxy without a green trial run.
- **Execution profile:** Test-first for the pure modules (U2, U4, U5). Server-level tests use upstream's fake-upstream pattern. U10 is operational and is run by the founder.
- **Who ships:** The implementing agent lands U1-U9 and U11-U13 in the fork. The founder runs the U10 cutover.
- **Open blockers:** None.

---

## Product Contract

**Product Contract preservation:** changed: R6, R7, R8, AE4 — a queue timeout and a 429 without rate-limit headers now move only that one request, not the conversation (founder-confirmed 2026-09-23). Added R14 (pins survive a restart) and AE8, AE9. The Goal Capsule Means now names 1.1.21 instead of 1.0.8 (founder-approved 2026-09-23).

### Summary

teamclaude will route by conversation instead of by one global "current account". Each Claude Code conversation stays on one account. New conversations go to the account with the most headroom. Each account runs only a bounded number of streams at once, and extra requests wait briefly inside the proxy. A 429 triggers growing backoff or a one-request detour instead of a 2-second retry loop. A structured log records accounts, switches, 429s, and cache tokens.

### Problem Frame

teamclaude 1.0.8 uses one global current account for every request from every session (1.0.8 `src/account-manager.js:76-81`). With several Claude Code sessions and parallel subagents, all in-flight requests land on that one account. A live log from 2026-09-22 shows four to five ~107-second requests running on `charlesabrooker@gmail.com` at the same time, followed by a burst of 429s. Weekly quota use was only 2-10% on all four accounts, so these 429s are short-term throughput limits, not quota exhaustion.

The proxy then makes it worse in two ways. First, after a request has been tried on every account, it marks the account rate-limited for only 2 seconds (1.0.8 `src/server.js:366`, `:383-385`), although the adjacent comment says 60 seconds (`:348`). The log shows up to six "Persistent 429 … throttling 2s" lines per second. Second, it switches the global account for everyone. The log shows gmail → greentreevitality → melissa within one second. It also switches healthy accounts on a 5-hour window reset (1.0.8 `src/account-manager.js:264-291`) and on priority preemption (`:93-99`).

Every switch costs money. Prompt caches are isolated per organization, and each of the four accounts is its own organization, so the next turn after a switch rebuilds its whole prefix at cache-creation price. The proxy never reads `cache_read_input_tokens` or `cache_creation_input_tokens`, so this cost is currently invisible.

Upstream 1.1.21 (published 2026-09-20) already pins conversations and spreads new ones, but three of its paths still move a healthy pin, its in-flight count ends at response headers, and it writes no per-request record (see Sources / Research).

### Key Decisions

- **Approach A: conversation affinity plus load spreading.** Chosen because it is the only option that fixes both throttling and cache loss. (session-settled: user-approved — chosen over B, bug fixes only, and C, moving to one Team/API organization: B leaves all traffic piled on one account and C does not change teamclaude.) Governs R1-R9, R14.
- **Work lives in a personal fork, not the installed npm package.** The installed `src/account-manager.js` and `src/server.js` carry local hand edits dated 2026-07-23/25, and `npm update` would erase them. (session-settled: user-approved — chosen over patching the global install in place: edits would not survive an update.) Governs R13.
- **The fork is based on upstream 1.1.21.** Upstream already ships conversation pinning, least-loaded placement, three-class 429 handling and cache-token parsing, with 204 test files. (session-settled: user-approved — chosen over forking 1.0.8 and over a config-only upgrade to 1.1.21: the 1.0.8 fork rebuilds tested upstream work, and config-only has no per-request log to measure against.) Governs R1-R4, R13.
- **Queue briefly instead of bouncing.** A short wait inside the proxy beats a 429 plus a retry storm. Governs R5, R6.
- **A detour moves the request, not the conversation.** One request's cache miss is cheaper than moving a conversation's whole cache on every burst or blip. (session-settled: user-approved — chosen over moving the conversation on a queue timeout or a headerless 429: that rebuilds the cache on every fork burst.) Governs R6, R7, R8.
- **Move a conversation only when its account stays blocked.** One cache rebuild is cheaper than a stalled conversation, but a switch on every short blip is not. Governs R8.
- **Pins survive a restart.** (session-settled: user-approved — chosen over memory-only pins: every restart would re-place every live conversation.) Governs R14.
- **Logging ships first.** The log creates the baseline that the success criteria measure against. Governs R10, R11.

### Requirements

**Conversation affinity**

- R1. Each Claude Code conversation stays on the account it started on for its whole life, unless R8 moves it.
- R2. A forked subagent (one that inherits its parent's context) uses its parent conversation's account, so it can reuse the parent's cache.
- R3. The proxy never moves a healthy conversation because of a priority change, a 5-hour window reset, or a one-request detour.
- R14. A conversation's account survives a proxy restart for as long as its cache can still be live.

**Load spreading and admission**

- R4. A new conversation starts on the account with the most headroom, judged by its current in-flight streams and its quota use.
- R5. Each account has a cap on concurrent in-flight streams, counted from admission until the stream ends; a request over the cap waits in a queue inside the proxy instead of going upstream.
- R6. A queued request waits no longer than a bounded time; after that, that one request goes to the account with the most headroom, and its conversation stays on its own account.

**429 handling**

- R7. On a 429 that carries rate-limit headers, the proxy backs off the same account with a wait that grows on each repeat, honors any retry-after, and never retries one account more than once per backoff window. On a 429 without rate-limit headers, that one request goes to another account at once, at most once per account, and its conversation stays on its own account.
- R8. A conversation moves to another account only when its own account stays blocked by 429s or quota past a threshold, or reaches the quota switch threshold. Queue timeouts alone never move it. When a move is needed and the account is not hard-blocked, the proxy prefers the moment after the conversation's cache has already expired.
- R9. When every account is blocked, the proxy keeps a bounded hold and then returns a clear error to Claude Code.

**Observability**

- R10. Every request writes one structured log record: time, conversation, account, status, queue wait, retry count, switch reason (if any), and cache-read and cache-creation token counts.
- R11. A command summarizes the log: 429s per account, switches per conversation, and cache-read share of input tokens over a chosen time window.
- R12. On a 429 the proxy reads the error body and records which kind of limit was hit.

**Compatibility**

- R13. Existing behavior keeps working: quota-threshold switching, token refresh, the usage prober, account enable/disable, and the local hand edits that upstream 1.1.21 does not already cover.

### Acceptance Examples

- AE1. **Covers R4.** **Given** two accounts are healthy and idle, **when** two new conversations start, **then** they start on different accounts.
- AE2. **Covers R1, R3.** **Given** a conversation is on account X, and a higher-priority account becomes free, **when** the conversation sends its next turn, **then** it stays on X.
- AE3. **Covers R2.** **Given** a conversation is on account X, **when** it launches a forked subagent, **then** the subagent's requests go to X.
- AE4. **Covers R5, R6.** **Given** account X is at its stream cap, **when** another request for a conversation on X arrives, **then** the request waits in the proxy and goes to X when a slot frees, or goes once to the account with the most headroom when the wait bound passes, and the conversation's next turn still goes to X.
- AE5. **Covers R7.** **Given** account X returns a 429 with rate-limit headers and no retry-after, **when** the proxy retries, **then** the log shows growing gaps between retries on X, never more than one retry on X within one backoff window.
- AE6. **Covers R8.** **Given** account X has stayed blocked past the threshold, **when** the conversation's next turn arrives, **then** it moves to the healthiest other account, and the log records the switch reason.
- AE7. **Covers R8, R13.** **Given** account X reaches the quota switch threshold, **when** the next turn arrives, **then** the conversation moves as it does today.
- AE8. **Covers R7, R3.** **Given** a conversation is on account X and X returns a 429 without rate-limit headers, **when** the proxy handles it, **then** that request is retried once on another account, and the conversation's next turn goes to X.
- AE9. **Covers R14.** **Given** a conversation is on account X and the proxy restarts within an hour, **when** the conversation's next turn arrives, **then** it goes to X.

### Success Criteria

Measured from the R10 log, against a baseline taken while the fork runs with logging on and the new routing off (KTD12):

- No 429 storms: never more than one throttle or quota 429 per account per backoff window, counting only requests sent to that account after its current pause began.
- Zero throttle or quota 429s reach Claude Code while any account has headroom, counting only requests sent after the account's current pause began.
- On a normal working day, most conversations finish on the account they started on.
- The cache-read share of input tokens rises above the baseline.

Headerless (`request_scoped`) 429s, and 429s on requests already in flight when a pause began, cannot be prevented by routing. `log summary` reports them as separate figures, and they do not gate these criteria. (Founder-approved 2026-09-23, from the doc review's proposed fix.)

The baseline is the fork with affinity off (KTD12): upstream 1.1.21 routing plus the request log and the weekly exemption. So these numbers show the gain of the affinity features, not the gain over the 1.0.8 proxy in use today.

### Scope Boundaries

- 529 "overloaded" and other 5xx retry or failover: deferred. The observed problem is 429s.
- Moving to one Team or API organization (approach C): outside this plan. It stays the fallback if the Terms risk below becomes unacceptable.
- The sx residential-proxy feature (different outbound IPs): not used and not extended.
- Upstream adaptive distribution mode: not used and not changed. It spends the account with the least credit first, which is the opposite of R4.

#### Deferred to Follow-Up Work

- Contributing the changes upstream, once the fork proves the result.
- Soft affinity after compaction: a compacted conversation gets a new key and is placed like a new one (see KTD3). Revisit if the log shows many compaction moves.
- Per-conversation fairness inside one account's queue (plain first-in-first-out for now).
- Having `teamclaude run` export `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`, so the log can tell main, subagent and auxiliary requests apart.

### Dependencies / Assumptions

- The 429s are short-term concurrency or throughput limits, not quota. The evidence is 2-10% weekly use during the storm. R12 confirms or refutes this.
- Claude Code sends `X-Claude-Code-Session-Id` on every request. Forks and subagents send their parent's id. The id changes on `/clear` and `--fork-session`. Confirmed from the Claude Code 2.1.280 binary and upstream's conversation-key code (see Sources / Research).
- Terms risk: all four accounts are personal subscription (OAuth) logins, and one belongs to a second person. teamclaude's own notes say Anthropic has not approved automated pooling. Spreading load across subscription accounts to avoid per-account limits can breach Anthropic's Consumer Terms and put the accounts at risk. The operator owns this decision.

### Outstanding Questions

**Resolved during planning**

- Conversation id: upstream's key, the session id plus a hash of the first message (KTD3). A fork shares its parent's first message, so it shares the key (R2). A fresh-context subagent gets its own key and is placed like a new conversation.
- Stream cap and queue-wait bound: starting defaults in KTD11, tuned from the baseline log.
- "Stays blocked" threshold: KTD11.
- The 18:28:16 400: the R10 record carries the error type and error code for every status of 400 or above, which is enough to diagnose the next one.
- Switch-over without dropping in-flight requests: a drain-on-signal change (U9) covers every restart after the first. The one-time swap from 1.0.8 cannot drain, so it happens at an idle moment (U10).
- Whether Claude Code retries a refused connection is unverified; the U10 trial run measures it.

**Deferred to implementation**

- Final values for the cap, queue wait, backoff ladder, and blocked threshold, after one baseline week.

### Sources / Research

- Research dossiers from this planning run: `docs/research/2026-09-22-conversation-affinity/` (`repo-research.md`, `external.md`, `v1121-map.md`, `spec-flow.md`, `routing.md`, and `hand-edits-1.0.8.diff`, the exact diff of the two hand edits against the pristine 1.0.8 tarball).
- 1.0.8 references in the Problem Frame point at the installed package, not the fork.
- 1.1.21 `src/conversation.js:228-260`, `src/server.js:952`, `:1184-1185` — the conversation key.
- 1.1.21 `src/account-manager.js:1057-1120` (`_selectForSession`), `:1111-1115` priority preemption over a pin, `:1095-1105` rollover preemption, `:1284-1307` (`_pickLeastLoadedEven`).
- 1.1.21 `src/server.js:2435` — every attempt re-records the pin, including detours.
- 1.1.21 `src/account-manager.js:656-689` — `admit`/`release`, unbounded wait while paused. `src/server.js:2579-2582` — in-flight released at headers.
- 1.1.21 `src/server.js:2606-2851` — 429 classes. `:2630` — header-bearing 429 body discarded. `:2396-2406` — `holdSeconds` hold.
- 1.1.21 `src/server.js:1264-1282` — request `finally` block. `:3373-3422` — usage parsing. `src/account-manager.js:3559-3586` — `recordTokenUsage` reads cache fields.
- 1.1.21 `src/index.js:91-206` — command switch. `:310-312` — `saveState`. `:734-759` — shutdown closes all connections and exits after 2 s.
- 1.1.21 `src/config.js:9-24` — config and state file paths. `:176-258` — advisory config lock.
- Anthropic prompt-caching docs, "Cache storage and sharing": caches are isolated between organizations. Subscription main-thread requests use a 1-hour TTL; subagents use 5 minutes (`external.md` §5).
- Upstream project: https://github.com/KarpelesLab/teamclaude (its README states the Terms caveat).
- Operator's live proxy log, 2026-09-22 18:27:49-18:30:05, and `~/Library/Logs/teamclaude.log` (2,052 headerless-429 rotations of about 2,900 logged 429s).

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Seed the fork from upstream tag `v1.1.21` in this folder, and keep `docs/`.** The tag is the tested baseline, and git history lets the fork pull later upstream fixes. (session-settled: user-approved — chosen over forking 1.0.8 and over a config-only upgrade: see the matching Product Key Decision; governs R1-R4, R13.)
- KTD2. **Use upstream's even distribution mode (`distributeSessions: true`).** Adaptive mode ranks against R4. The fork's even-mode order is: priority, then the expiry band floor, then active conversations, then stream count, then quota headroom, then upstream's remaining tiebreaks. Upstream's in-flight term is replaced by the stream count.
- KTD3. **Keep upstream's conversation key; add a metadata fallback.** The key stays session id plus first-message hash. When the header is missing, use `session_id` from `metadata.user_id`. With neither, place the request least-loaded, pin nothing, and log a null key. Compaction yields a new key and counts as a new conversation, not a switch.
- KTD4. **Add a fork switch, `affinity.enabled`, that gates every new routing behavior.** Off gives the baseline (KTD12): the stream cap, the fork 429 policy, pin stickiness and pin persistence are all off, while the request log stays on. All new config keys live under one `affinity` object read by `resolveX` helpers in the style of `resolveLogMaxBodyBytes`.
- KTD5. **Count streams separately from upstream's `inFlight`.** A new per-account stream counter goes up at admission and comes down exactly once on stream end, client close, upstream error, abort, or before any retry, backoff sleep or detour. Upstream `inFlight` and its storm ramp stay unchanged, because placement and the adaptive learner read them. (session-settled: user-approved — chosen over reusing upstream's `inFlight`: it is released at response headers, so it cannot limit long streams.) Governs R5.
- KTD6. **A detour never touches the pin; the selector says why it chose.** A queue-timeout spill, a headerless-429 hop, a header-bearing-429 hop, a 5xx hop, an error-status retry and an entitlement retry are per-request. Only a new placement, an R8 move, or a quota switch writes the pin. (session-settled: user-approved — chosen over moving the conversation: see the Product Key Decision "A detour moves the request".) Governs R3, R6, R7.
  - Today every attempt calls `recordSession` at 1.1.21 `src/server.js:2435`. That call does two jobs: it records a visit (count, last-seen, pin age, which placement reads as load and expiry routing reads as first sight) and it writes the pin. Split it into an unconditional visit and a conditional pin write.
  - The server cannot tell a new placement from a fallback after the pinned account was excluded: both reach `_pickLeastLoaded`. So `_selectForSession` reports its reason through the existing `selection` out-parameter (already used for `rolledOff`): pinned, new placement, pin excluded, or rollover. The default is no pin write.
  - A pinned account that can no longer serve at all (disabled, removed, token refresh failed, entitlement denied) is not healthy. The first request after that writes the new pin at once, with that condition as the switch reason, so later turns do not scatter across accounts (R8, R13).
- KTD7. **Healthy pins beat priority and rollover preemption.** When `affinity.enabled` is on, `_selectForSession` returns the pinned account whenever it is available and not excluded. The rollover-preemption branch skips pinned conversations. The 5-hour reset already leaves pins alone in even mode.
- KTD8. **One per-request wait budget and one backoff mechanism.**
  - Queue wait, header-bearing backoff and the all-blocked hold draw on one deadline per client request, `affinity.requestBudgetMs`, default 120 s.
  - The R9 hold reuses upstream's hold loop rather than re-porting hand-edit hunk C. It draws from the same deadline, capped by `holdSeconds` when that is set.
  - The ladder sets the length of upstream's `pauseAccount` pause on a throttle 429, so the account pause is the one backoff; there is no second sleep beside it.
  - Ladder retries use their own counter. Upstream caps all retries at the account count (4 here), which would stop the ladder early.
  - When a retry-after exceeds what is left of the budget and another account has headroom, the request detours. Otherwise it holds until the deadline, then returns the 429 without an invented retry-after.
- KTD9. **Persist pins in the state file.** The existing `teamclaude.state.json` gains a pin table of key, bucket, account UUID and last-seen time. Entries idle longer than one hour are dropped on save and on load. Account UUID, not index, survives account reordering; restore maps UUID back to the in-memory index and keeps the saved last-seen time rather than stamping "now". The table holds raw session ids, so the state file is written with mode 0600. (session-settled: user-approved — chosen over memory-only pins: see the Product Key Decision "Pins survive a restart".) Governs R14.
- KTD10. **Carry over hand edit A (the weekly "allowed" exemption) behind `affinity.weeklyAllowedExemption`, default on.** An account is not benched on 7-day usage while its unified status is still `allowed` or its Sonnet weekly bucket has room. Upstream deliberately takes the higher of family and shared weekly usage; the flag lets the founder return to upstream's rule. Hunks B-E of the diff are covered by 1.1.21's `holdSeconds`, request-scoped 429 class and one-hop failover, plus KTD8 and R7. (session-settled: user-approved — chosen over dropping the edit: the founder relies on it with the usage prober on.) Governs R13.
- KTD11. **Starting numbers, tuned from the baseline.**
  - Stream cap: 3 per account, one below the 4-5 concurrent streams seen just before the 2026-09-22 burst, and 12 streams across the four accounts. The limit may be tokens per minute rather than concurrency, so the record logs the account's stream count and any `anthropic-ratelimit-*-remaining` headers on every 429.
  - Queue wait: 20 s. With three ~107 s streams evenly staggered, a slot frees within 20 s about 46% of the time (1 − (1 − 20/107)³), so about half of queued requests keep their cache. 30 s (about 54%) is the first value to try if detours dominate.
  - Backoff ladder for header-bearing 429s: 2, 4, 8, 16, 32, then 60 s, matching upstream's 60 s absorb cap. It resets on the first success on that account. Steps 1-5 sum to 62 s, so within the 120 s budget (KTD8) the 60 s step never runs for one request.
  - Blocked threshold: at least 3 attempts on the pinned account spread over at least 60 s, all 429s; or the account has stayed paused continuously for more than 60 s since the first pause in its current run of 429s.
  - Headerless 429s: upstream's evidence (1.1.21 `src/server.js:2757-2767`) is that these follow the request, not the account. One counts toward a pin move only when the same request then succeeded on a different account; the pin moves after 3 such counts in 60 s.
  - Move signals. Hard, so the conversation moves now: the blocked threshold, a quota switch, and an account that can no longer serve (KTD6). Soft, so the conversation moves only once idle past its cache TTL: the headerless count, because the account still serves the conversation's other requests.
  - Cache TTL for the soft wait: 1 hour idle for main-thread keys, 5 minutes when `x-claude-code-agent-id` is present.
- KTD12. **Baseline equals the fork with `affinity.enabled: false` and the request log on.** Each record carries the routing mode and fork version, so the summary splits by mode. (session-settled: user-approved — chosen over measuring against the live 1.0.8 proxy: 1.0.8 has no request log to compare with.)
- KTD13. **The request log is a new JSONL file with a fixed field list and a redaction rule.**
  - It is written once per client request, never per hop, through one append stream with mode 0600 and size-based rotation. The request `finally` block writes it, and so do the three paths that skip that block: the blocked-model early return, the body-too-large 413 return, and the outer catch.
  - It is built from the per-request context alone. Today a 429-then-retry attempt writes nothing to the existing log, so nothing can be read back from there.
  - The conversation key is logged as a truncated SHA-256.
  - The record counts the 429s it met across all hops by limit kind, and separately counts those that hit a request sent before that account's current pause began. The Success Criteria read these counts.
  - For a 429 or any status of 400 or above, only the error type, error code and request id are kept; the free-text message is dropped.
  - Tokens, `metadata.user_id`, message text and tool inputs are never written.
  - A write error disables logging with one console warning and never fails a request.
  - Upstream's `logDir` per-request dump and `--activity-log` stay as they are.
- KTD14. **Drain on SIGTERM.** Shutdown stops accepting connections, waits for active requests up to a bound (default 150 s), saves state again, and only then closes the rest and exits. This replaces the immediate `closeAllConnections` plus a 2-second exit. The service files the proxy generates (`src/service.js`) must give the service manager a stop timeout at least as long as the drain bound, or launchd or systemd kills the drain early. (session-settled: user-approved — chosen over a hard stop: the cutover must not drop in-flight streams.)
- KTD15. **Take the stream slot before upstream's `admit`, and release it through one retry helper.** The stream slot is taken after the early return that precedes `admit` (1.1.21 `src/server.js:2483`, `:2552`), and `admit` is then bounded by the request deadline. The reverse order would let a queued request hold `inFlight` and stall the storm ramp for everyone. Retries recurse from inside the attempt (about 12 `return forwardRequest(...)` sites), so a release in `finally` would run only after the recursive call returned; every retry therefore goes through one helper that releases the slot first. Governs R5.

### High-Level Technical Design

Request path in the fork. The new parts are the stream gate, the 429 policy and the request record.

```mermaid
flowchart TB
  A[Client request] --> B[Derive conversation key]
  B --> C{Pinned and account available?}
  C -->|yes| D[Pinned account]
  C -->|no| E[Place on account with most headroom and record pin]
  D --> F{Stream slot free before queue wait ends?}
  E --> F
  F -->|yes| G[Send upstream]
  F -->|no| H[Detour: one request to most headroom, pin unchanged]
  H --> F2{Slot free on detour account before budget ends?}
  F2 -->|yes| G
  F2 -->|no| M[All-blocked hold, then error]
  G --> I{Response}
  I -->|200 stream| J[Stream to client, release slot once]
  I -->|429| K[429 policy]
  K --> F
  J --> L[Write one request record]
  K -->|budget spent or all blocked| M
  M --> L
```

Pin lifecycle. Only a first placement and a move write the pin (KTD6, KTD11).

```mermaid
stateDiagram-v2
  [*] --> Unpinned
  Unpinned --> Pinned: first placement
  Pinned --> Pinned: detour (queue timeout, 429 hop)
  Pinned --> Pinned: proxy restart within 1 h
  Pinned --> Moved: hard signal now, or soft signal after cache TTL idle
  Moved --> Pinned: re-placed on healthiest account
  Pinned --> Expired: idle over 1 h
  Expired --> [*]
```

429 decision table (R7, R8, R12).

| 429 shape | Limit kind logged | Same-account action | Request | Pin |
|---|---|---|---|---|
| `unified-status: rejected` with 5h or 7d claim | `quota_5h` / `quota_7d` | Mark account over quota until reset | Detour now | Moves (quota switch, R8) |
| Rate-limit headers, not rejected | `throttle` | Next ladder step, honoring retry-after | Wait on same account inside the budget, else detour | Stays unless blocked past threshold |
| No rate-limit headers | `request_scoped` | No pause | One hop per account, then return 429 | Soft move after 3 in 60 s that then succeed elsewhere (KTD11) |

### Implementation Constraints

- Node 20 or later, ES modules, zero runtime dependencies, as upstream.
- Match upstream's flat `test/*.test.js` layout. Each test file builds its own fake upstream with `http.createServer`; there is no shared helper module.
- Every new behavior sits behind `affinity.enabled` so upstream tests keep their meaning. Where the fork deliberately inverts an upstream test, update that test and name the KTD in the test title.

---

## Implementation Units

| U-ID | Title | Files touched | Depends on |
|---|---|---|---|
| U1 | Seed the fork and baseline gates | `package.json`, `.gitignore` | none |
| U2 | Per-request JSONL record | `src/request-record.js`, `src/server.js` | U1 |
| U3 | `log summary` command | `src/log-summary.js`, `src/index.js` | U2 |
| U4 | 429 classifier and backoff ladder | `src/rate-limit-policy.js`, `src/server.js` | U2 |
| U5 | Per-account stream cap and queue | `src/stream-gate.js`, `src/account-manager.js`, `src/server.js` | U2 |
| U11 | Selector pin outcome and pin-write rule | `src/account-manager.js`, `src/session-tracker.js`, `src/server.js` | U1, U2 |
| U6 | Pins beat priority; headroom placement | `src/account-manager.js` | U5, U11 |
| U12 | Blocked tracking and the move rule | `src/account-manager.js`, `src/server.js` | U4, U11 |
| U13 | Conversation-key metadata fallback | `src/server.js`, `src/conversation.js` | U1 |
| U7 | Pin persistence | `src/account-manager.js`, `src/index.js` | U11 |
| U8 | Weekly "allowed" exemption | `src/account-manager.js` | U1 |
| U9 | Drain on SIGTERM | `src/index.js`, `src/service.js` | U1 |
| U10 | Baseline config and cutover runbook | `docs/runbook-cutover.md`, `docs/config-examples/` | all others |

### U1. Seed the fork and baseline gates

- **Goal:** This folder becomes a git repo holding upstream `v1.1.21` plus the existing `docs/`, with the upstream test suite green.
- **Requirements:** R13 (baseline for compatibility).
- **Dependencies:** none.
- **Files:** `package.json` (name and version suffix marking the fork, for example `1.1.21-affinity.0`), `.gitignore`.
- **Approach:**
  1. Initialise the repo, add upstream as a remote, and check out tag `v1.1.21` without disturbing `docs/`.
  2. Install dev dependencies and run the upstream gates once to record the starting state.
  3. Note any upstream test that fails on this machine before any fork change, so later units are not blamed for it.
- **Patterns to follow:** upstream `package.json` scripts.
- **Test expectation:** none -- scaffolding only; the upstream suite is the check.
- **Verification:** `npm test`, `npm run lint` and `npm run typecheck` pass, or each pre-existing failure is written down with its test name.

### U2. Per-request JSONL record

- **Goal:** Every client request writes one redacted JSONL record with the R10 fields and the R12 limit kind.
- **Requirements:** R10, R12. KTD4, KTD12, KTD13.
- **Dependencies:** U1.
- **Files:** `src/request-record.js` (new: record builder, redaction, append stream with rotation), `src/server.js` (open the stream beside the `logDir` setup; collect per-request context; write the record per KTD13; read the 429 and 4xx/5xx error body fields; copy usage into the context at the two `recordTokenUsage` call sites), `test/request-record.test.js`, `test/server-request-record.test.js`.
- **Approach:**
  1. Build a per-request context object that later units fill: served account, hop count, queue wait, retry count, backoff step, switch reason, limit kind, 429 counts by limit kind, the count of 429s that hit a request sent before the account's current pause began, routing mode, fork version.
  2. Copy `cache_read_input_tokens` and `cache_creation_input_tokens` into that context from the merged usage object where `server.js` already hands it to `recordTokenUsage` (streamed and buffered paths). `account-manager.js` needs no change for this.
  3. For a status of 400 or above, parse the error body only for `error.type`, the error code and `request_id` (KTD13).
  4. Label count-tokens requests with their own path class so U3 can leave them out of cache and switch counts.
- **Execution note:** Write the redaction test first.
- **Patterns to follow:** `test/server-log.test.js` for a server started with a log setting, `test/streaming-usage-merge.test.js` for usage merging.
- **Test scenarios:**
  - A streamed 200 with cache read 900, cache create 100, input 50 and output 20 produces one record with those four numbers and the served account.
  - A buffered (non-stream) 200 produces the same fields.
  - A request that hops once produces one record with a hop count of 1, not two records.
  - A 429 body `{"type":"error","error":{"type":"rate_limit_error","message":"secret words"}}` produces a record with the error type and no "secret words".
  - Redaction canary: a request with a `Bearer sk-ant-…` authorization header, a `metadata.user_id`, and a sentinel string in the prompt produces a log in which none of the three appears.
  - The conversation key is written as a truncated hash, never the raw key.
  - A count-tokens request is recorded with its own path class.
  - A client abort mid-stream writes a record marked as a client abort with the usage seen so far.
  - A request for a blocked model, a request whose body is too large (413), and a request that throws into the outer catch each still write exactly one record.
  - The log file cannot be written: the request still succeeds, and one warning is printed once.
  - Size rotation: writing past the size limit starts a new file and keeps the configured number of old files.
  - With `affinity.enabled` off, the record still appears and carries the baseline routing mode.
- **Verification:** A local run against a fake upstream leaves one JSONL line per request, and the redaction canary passes.

### U3. `log summary` command

- **Goal:** `teamclaude log summary` prints 429s per account, switches per conversation and the cache-read share for a time window.
- **Requirements:** R11. KTD12.
- **Dependencies:** U2.
- **Files:** `src/log-summary.js` (new: reader and aggregator), `src/index.js` (new `log` case in the command switch), `test/log-summary.test.js`, `test/cli-log-summary.test.js`.
- **Approach:**
  1. Accept `--since` and `--until` as a duration or an ISO time; show local time.
  2. Read across rotated files and skip a truncated last line.
  3. A switch is a change of served account for the same key after its first placement. Report detours separately from pin moves.
  4. Cache-read share is cache read ÷ (cache read + cache create + input), over completed message requests only.
  5. Split every figure by routing mode.
  6. Split 429s into gated (throttle or quota, on a request sent after the account's pause began) and not gated (headerless, or in flight when the pause began), per the Success Criteria.
- **Patterns to follow:** `test/cli-distribute.test.js` for spawning `src/index.js` with a temporary `TEAMCLAUDE_CONFIG`.
- **Test scenarios:**
  - A fixture log with three accounts and five 429s on one reports 5 for that account and 0 for the others.
  - A key served by A, then B, then B reports one switch; a first placement alone reports none.
  - A request that detoured is counted as a detour, not a switch.
  - Cache share for records (read 900, create 100, input 0) and (read 0, create 1000, input 0) is 900 ÷ 2000 = 45%.
  - Count-tokens records are left out of the cache share and switch counts.
  - `--since 1h` excludes a record from two hours ago.
  - A truncated final line is skipped without an error.
  - Records in baseline mode and affinity mode are reported in separate columns.
  - A fixture with 2 throttle 429s sent after a pause, 1 throttle 429 in flight when the pause began, and 4 headerless 429s reports 2 gated and 5 not gated.
  - An empty or missing log prints "no records" and exits 0.
- **Verification:** The CLI test spawns the command against a fixture file and matches the printed figures.

### U4. 429 classifier and backoff ladder

- **Goal:** Each 429 is classified into one limit kind, and header-bearing throttles back off on a growing ladder instead of hopping.
- **Requirements:** R7, R9, R12. KTD8, KTD11.
- **Dependencies:** U2.
- **Files:** `src/rate-limit-policy.js` (new, pure: classify a response into quota, throttle or request-scoped; compute the next ladder wait; track per-account ladder state), `src/server.js` (429 block: use the classifier; replace the header-bearing one-hop with ladder-then-detour when `affinity.enabled` is on; apply the per-request budget), `test/rate-limit-policy.test.js`, `test/server-429-ladder.test.js`, plus updates to `test/server-429.test.js`, `test/request-scoped-429.test.js` and `test/bounded-failover.test.js` where fork behavior is on.
- **Approach:**
  1. Classify by the table in the High-Level Technical Design.
  2. Header-bearing throttle: set the account pause to `max(retry-after, ladder step)` and retry on the same account after it, while the request budget allows, else detour (KTD6, KTD8).
  3. At most one retry per account per ladder window; a second 429 inside the window advances the ladder. Only a 429 on a request sent to the account after its current pause began advances the ladder; 429s on requests already in flight when the pause started are logged but do not advance it. Ladder retries use their own counter, not upstream's account-count retry cap (KTD8).
  4. Reset the account's ladder on its first success.
  5. The headerless path keeps upstream's hop and caps it at one hop per account per request.
  6. Every outcome sets the limit kind, backoff step and retry count on the request context from U2.
- **Execution note:** Implement `rate-limit-policy.js` test-first; it is pure.
- **Patterns to follow:** `test/server-429.test.js` for a fake upstream answering scripted 429 sequences.
- **Test scenarios:**
  - Classifier: `unified-status: rejected` with a `five_hour` claim → quota, 5h; with a `seven_day` claim → quota, 7d.
  - Classifier: `anthropic-ratelimit-*` headers without rejected → throttle.
  - Classifier: no rate-limit headers and no retry-after → request-scoped.
  - Ladder: three throttles in a row produce waits of 2, 4, 8 s; a success resets the next wait to 2 s.
  - Ladder: retry-after 30 with ladder step 4 waits 30 s.
  - Five throttles then a 200 on the same account succeed within the budget, although that is more retries than upstream's account-count cap of 4.
  - During a throttle pause, a second request for the same account waits on the pause; no separate ladder sleep runs beside it.
  - Three requests in flight on X all return throttles at once: the ladder advances by one step, not three.
  - Covers AE5. A fake upstream returning throttle, throttle, 200 shows two retries on the same account with growing gaps and one record.
  - A throttle with retry-after 90 while another account has headroom detours the request at once.
  - A throttle with retry-after 90 and no other account available holds within the 120 s budget, then returns the 429 without an invented retry-after.
  - Covers AE8. A headerless 429 on X retries once on Y and succeeds; the record shows one hop and the request-scoped kind.
  - A headerless 429 on every account hops at most once per account, then returns the 429.
  - With `affinity.enabled` off, upstream's existing 429 tests pass unchanged.
- **Verification:** Scripted sequences produce the expected wait gaps, hop counts and record fields.

### U5. Per-account stream cap and queue

- **Goal:** No account runs more than the configured number of streams at once; extra requests wait up to the queue bound and then detour.
- **Requirements:** R5, R6. KTD5, KTD6, KTD11, KTD15.
- **Dependencies:** U2.
- **Files:** `src/stream-gate.js` (new: per-account FIFO semaphore with deadline, cancel on abort, release-exactly-once handle), `src/account-manager.js` (own one gate per account; bound the existing unbounded `admit` wait by the request deadline; release waiters when an account is disabled, removed or loses its token), `src/server.js` (acquire before `admit`; one retry helper that releases first; on timeout, detour once), `test/stream-gate.test.js`, `test/server-stream-cap.test.js`.
- **Approach:**
  1. Acquire a stream slot after account choice, after the early return that precedes `admit`, and before `admit` itself (KTD15). Release it through a handle that ignores a second release.
  2. Route every retry, backoff and detour through one helper that releases the slot before recursing, and re-acquire on the next attempt (KTD15).
  3. A detoured request re-enters the stream gate on the account with the most headroom and waits there within what is left of the request budget. It never bypasses the cap. When the budget runs out it falls through to the all-blocked hold and error (R9).
  4. Count-tokens requests skip the gate but stay on the conversation's account.
  5. Waiters on an account that becomes unavailable are released at once and re-routed, not left to time out.
  6. The queue wait is recorded on the request context.
- **Execution note:** Implement `stream-gate.js` test-first; the zero-after-every-path invariant is the core test.
- **Patterns to follow:** `src/admission-gate.js` and `test/admission-gate.test.js` (FIFO, cancel and deadline semantics), `test/storm-control.test.js`.
- **Test scenarios:**
  - Gate: with cap 2, three acquires grant two and queue the third; one release grants the third.
  - Gate: a waiter past its deadline gets a timeout result, and the queue drops it.
  - Gate: a waiter whose client aborts is removed and never granted.
  - Gate: calling release twice on one handle frees one slot only.
  - Invariant: the stream count returns to 0 after each of these: a normal stream, a client abort mid-stream, an upstream reset mid-stream, a 429 then a retry, a queue timeout, and an abort while queued.
  - With cap 1, a throttle 429 then a 200 on the same account shows no queue wait on the retry: the request did not wait on its own slot.
  - A request waiting for a stream slot does not hold upstream's `inFlight`, so the storm ramp sees no extra load from it.
  - Covers AE4. With cap 1 and a slow stream running on X, a second request for the same conversation waits and then goes to X when the first ends.
  - Covers AE4. With cap 1 and a stream longer than the queue wait, the second request detours to Y after the wait, and the conversation's next turn still goes to X.
  - Disabling X while a request waits on it re-routes that request at once.
  - Every account at its cap: a request queues on X, detours after the queue wait, waits on the detour account for the rest of the budget, then returns the all-blocked error; no account ever exceeds its cap.
  - Count-tokens requests pass while X is at its cap.
  - With `affinity.enabled` off, no cap applies and upstream storm-control tests pass.
- **Verification:** A fake upstream with slow streams shows never more than the cap in flight per account, and the invariant tests pass.

### U11. Selector pin outcome and pin-write rule

- **Goal:** Only a new placement, an R8 move or a quota switch writes a pin; every detour and retry leaves it alone.
- **Requirements:** R1, R3, R6, R7. KTD6.
- **Dependencies:** U1, U2.
- **Files:** `src/account-manager.js` (`_selectForSession` reports its reason through the `selection` out-parameter), `src/session-tracker.js` (split the visit bookkeeping from the pin write), `src/server.js` (the attempt site writes the pin only for the allowed reasons; set the switch reason on the request context), `test/pin-write-rule.test.js`.
- **Approach:**
  1. Split `recordSession` into an unconditional visit (count, last-seen, pin age) and a conditional pin write (KTD6).
  2. Report the selection reason: pinned, new placement, pin excluded, or rollover.
  3. Write the pin on a new placement. On pin excluded, write when the pinned account can no longer serve (KTD6), or when the caller marks the attempt as an R8 move or a quota switch (U12). All other paths default to no write.
  4. Leave the visit bookkeeping unchanged, so placement load and expiry routing's first-sight check read what they read today.
- **Patterns to follow:** `test/session-distribution.test.js`, `test/hop-keeps-cursor.test.js`, `test/session-tracker.test.js`.
- **Test scenarios:**
  - A new conversation's first request writes a pin to the chosen account.
  - A detour after a queue timeout records a visit on Y but leaves the pin on X.
  - A header-bearing 429 hop, a headerless 429 hop, a 5xx hop, an error-status retry and an entitlement retry each leave the pin on X.
  - After a quota 429 excludes X, the fallback choice reports "pin excluded", not "new placement", and writes no pin unless the attempt is marked as a move.
  - Visit count and last-seen rise on every attempt. After a detour to Y, the conversation's pin load stays on X, and Y's stream count includes the detoured stream.
  - X is disabled: the next turn lands on a new account and writes the pin there with an account-unavailable reason, and the turn after that goes to the same new account.
  - With `affinity.enabled` off, every attempt writes the pin as upstream does.
- **Verification:** The pin-write tests pass, and upstream's session tests pass with affinity off.

### U6. Pins beat priority; headroom placement

- **Goal:** A healthy pin wins over priority and rollover preemption, and new conversations go to the account with the most headroom.
- **Requirements:** R1, R2, R3, R4. KTD2, KTD7.
- **Dependencies:** U5, U11.
- **Files:** `src/account-manager.js` (`_selectForSession`: pins beat priority when affinity is on; rollover preemption skips pins; `_pickLeastLoadedEven`: rank by stream count, then quota headroom), `test/pin-stability.test.js`, update `test/session-distribution.test.js` (the "priority still wins" case inverts under affinity), additions to `test/conversation-distribution.test.js`.
- **Approach:**
  1. In `_selectForSession`, return the pinned account whenever it is available and not excluded (KTD7).
  2. Skip rollover preemption for pinned conversations.
  3. Apply the even-mode order in KTD2: the stream count from U5 replaces the in-flight term, and quota headroom follows it. Priority and the expiry band floor still rank first, so the headroom rule holds among accounts of equal priority; the live config has every priority unset.
- **Patterns to follow:** `test/session-distribution.test.js` (AccountManager-level pin tests), `test/conversation-distribution.test.js` (server-level `post({session, first, rest})`).
- **Test scenarios:**
  - Covers AE1. Two new conversations on two idle accounts of equal priority start on different accounts.
  - Among accounts with equal active-conversation counts, placement prefers the account with fewer streams; on a tie, the one with more quota headroom.
  - Covers AE2. A conversation on X stays on X when a higher-priority account becomes free.
  - Covers AE3. A request with the parent's session id and first message (a fork) goes to the parent's account.
  - A request with the same session id and a different first message is placed as a new conversation.
  - Rollover preemption is on and X is healthy: the pin stays.
  - With `affinity.enabled` off, upstream pin behavior (including priority winning) is unchanged.
- **Verification:** The pin-stability suite passes.

### U12. Blocked tracking and the move rule

- **Goal:** A conversation moves only when its account stays blocked or reaches the quota threshold, and each move is logged with its reason.
- **Requirements:** R8, R13. KTD11.
- **Dependencies:** U4, U11.
- **Files:** `src/account-manager.js` (per-account blocked state beside `pausedUntil`: recent attempt outcomes and first-blocked time; the move decision), `src/server.js` (mark the attempt as a move so U11 writes the pin; set `blocked_threshold` or `quota_threshold` as the switch reason), `test/move-rule.test.js`.
- **Approach:**
  1. Track recent attempt outcomes per account and apply the KTD11 blocked and headerless thresholds.
  2. Classify each move signal as hard or soft per KTD11. A hard signal moves now; the soft signal moves only once the conversation has been idle past its cache TTL.
  3. Keep upstream's quota switch (R13) as a hard move with the reason `quota_threshold`.
- **Patterns to follow:** `test/bounded-failover.test.js`, `test/exhaustion-retry-after.test.js`.
- **Test scenarios:**
  - Covers AE6. Three throttled attempts on X spread over 60 s move the conversation to the healthiest other account with the blocked-threshold reason.
  - One throttled attempt on X does not count as blocked.
  - X paused continuously for 61 s since the first pause in its current run of 429s counts as blocked.
  - Three headerless 429s on X, each followed by success on another account within 60 s, mark the pin for a soft move; three that fail everywhere do not.
  - Covers AE7. X reaching the switch threshold moves the conversation at once with the quota reason.
  - A soft move marked on a main-thread conversation last seen 10 minutes ago does not move it; its next turn after 61 minutes idle does.
- **Verification:** The move-rule tests pass, and a scripted mixed run shows pin moves only with the allowed reasons in the records.

### U13. Conversation-key metadata fallback

- **Goal:** Requests without the session header still get a stable conversation key when `metadata.user_id` carries a session id.
- **Requirements:** R1. KTD3.
- **Dependencies:** U1.
- **Files:** `src/server.js` (the key derivation before `conversationKey`), `src/conversation.js` (only if the key helper lives there), `test/conversation-key-fallback.test.js`.
- **Approach:**
  1. When `x-claude-code-session-id` is absent, parse `metadata.user_id` as JSON and use its `session_id`.
  2. With neither, place the request least-loaded, write no pin, and set a null key on the request context.
- **Patterns to follow:** `test/conversation-distribution.test.js`.
- **Test scenarios:**
  - No header, `metadata.user_id` with a session id: two requests with the same first message get the same key.
  - No header and no metadata: the request is served, no pin is written, and the record's key is null.
  - `metadata.user_id` that is not valid JSON is treated as absent, with no error.
  - A request with the header ignores the metadata value.
- **Verification:** The fallback tests pass, and upstream's conversation tests pass unchanged.

### U7. Pin persistence

- **Goal:** Live pins survive a proxy restart for up to one hour idle.
- **Requirements:** R14, R1. KTD9.
- **Dependencies:** U11.
- **Files:** `src/account-manager.js` (export and restore the pin table beside the quota state), `src/index.js` (include pins in `saveState` and restore at start), `test/pin-persistence.test.js`.
- **Approach:**
  1. Save key, bucket, account UUID and last-seen time; drop entries idle over one hour on save and on load.
  2. Restore by account UUID, map it to the current index, keep the saved last-seen time, and drop entries whose account no longer exists or is disabled (KTD9).
  3. Save on the existing state-save schedule and on shutdown.
  4. Skip save and restore entirely when `affinity.enabled` is off.
- **Patterns to follow:** `exportQuotaState`/`restoreQuotaState` in `src/account-manager.js`, the existing state-file tests.
- **Test scenarios:**
  - Covers AE9. Save with a pin on X, create a new manager, restore: the conversation's next request goes to X.
  - A pin idle for 61 minutes is not restored.
  - A pin whose account was removed from the config is dropped on restore.
  - Accounts reordered in the config: the pin still resolves to the same account by UUID.
  - A state file without a pin table (written by plain 1.1.21) loads with no error and no pins.
  - A corrupt pin table is ignored with one warning, and quota state still loads.
  - A pin saved 50 minutes ago and restored is dropped 10 minutes later, not an hour later.
  - The state file is written with mode 0600.
- **Verification:** A restart test shows the same served account before and after, and the state file stays readable by an unmodified 1.1.21.

### U8. Weekly "allowed" exemption

- **Goal:** Hand edit A keeps working in the fork, behind a flag.
- **Requirements:** R13. KTD10.
- **Dependencies:** U1.
- **Files:** `src/account-manager.js` (the weekly usage check inside the near-quota logic), `test/weekly-allowed-exemption.test.js`.
- **Approach:**
  1. Port the behavior of hunk A in `docs/research/2026-09-22-conversation-affinity/hand-edits-1.0.8.diff` onto 1.1.21's weekly check.
  2. Gate it by `affinity.weeklyAllowedExemption`, default on, independent of `affinity.enabled`, so the baseline keeps the founder's current quota behavior.
- **Patterns to follow:** existing near-quota tests in upstream `test/`.
- **Test scenarios:**
  - 7-day usage above the threshold with unified status `allowed`: the account stays available.
  - 7-day usage above the threshold with the Sonnet weekly bucket under the threshold: the account stays available.
  - 7-day usage above the threshold with unified status `rejected`: the account is benched.
  - Flag off: upstream's rule applies, and the first case benches the account.
- **Verification:** The exemption tests pass, and upstream's quota tests pass with the flag off.

### U9. Drain on SIGTERM

- **Goal:** Stopping the proxy lets open streams finish before it exits.
- **Requirements:** R13 (no dropped requests). KTD14.
- **Dependencies:** U1.
- **Files:** `src/index.js` (shutdown handler), `src/service.js` (stop timeout in the generated launchd and systemd files), `test/server-drain.test.js`, `test/service-stop-timeout.test.js`.
- **Approach:**
  1. On the first signal, stop accepting new connections and persist state.
  2. Wait until active requests reach zero or the drain bound passes, then save state again, but only if the state file is unchanged since this process's own save at signal time, so a successor that already started is not overwritten. Then close the remaining connections and exit.
  3. A second signal during the drain exits at once.
  4. Generated service files set a stop timeout at least as long as the drain bound (KTD14).
- **Patterns to follow:** `test/server-reload.test.js` for a spawned server lifecycle.
- **Test scenarios:**
  - A slow stream in flight when SIGTERM arrives completes, then the process exits 0.
  - A new connection after SIGTERM is refused.
  - A stream longer than the drain bound is cut at the bound, and the process exits.
  - A second SIGTERM during the drain exits at once.
  - Pin last-seen times written after the drain match the last request, not the moment the signal arrived.
  - The generated launchd file and systemd unit each carry a stop timeout of at least the drain bound.
- **Verification:** The spawned-server test shows the in-flight stream's full body reached the client before exit.

### U10. Baseline config and cutover runbook

- **Goal:** The founder can run a baseline, a trial run on a second port, the one-time swap from 1.0.8 to the fork on port 13456, and a rollback. Restarts from one fork build to the next drain without dropping requests.
- **Requirements:** Success Criteria, R13. KTD4, KTD12, KTD14.
- **Dependencies:** U1-U9, U11-U13.
- **Files:** `docs/runbook-cutover.md`, `docs/config-examples/baseline.json`, `docs/config-examples/affinity.json` (redacted examples with no tokens).
- **Approach:**
  1. Back up the live config and state files; confirm that 1.0.8 still starts against the backups.
  2. Trial run. First disable the trial account or accounts in the live 1.0.8 config, apply that with `POST /teamclaude/reload`, and confirm 1.0.8 no longer serves them; live capacity drops by those accounts for the trial. Then start the fork on a second port with its own `TEAMCLAUDE_CONFIG` holding only those accounts, so two processes never refresh one token, and point one new Claude Code session at it. During the trial, stop and restart the fork while that session is mid-turn to learn whether Claude Code retries a refused connection. Afterwards, move the accounts back the same way.
  3. The swap from 1.0.8. 1.0.8 cannot drain, so stopping it cuts any open streams. Do it at a moment with no active sessions, and start the fork as soon as 1.0.8 has released the port. Then run the baseline week on 13456 with `affinity.enabled: false` and the request log on, and take the `log summary` figures.
  4. Switch `affinity.enabled` on. Every live conversation pays one cache rebuild at this point.
  5. Fork restarts after the swap: send SIGTERM, and start the successor as soon as the old process closes its listener, so there is no refusal gap while the old process drains.
  6. Rollback: stop the fork and wait for its drain to finish, because 1.0.8 has no config lock. Restore the backup's non-token settings but keep the account token fields (access token, refresh token, expiry) from the fork's current config, because the fork may have rotated them. Start 1.0.8 and confirm it serves one request per account.
  7. Record that sessions started before the cutover keep using 13456 through `ANTHROPIC_BASE_URL`, and that new sessions can set `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`.
- **Execution note:** Operational; verify by a dry run of each step on the second port.
- **Test expectation:** none -- documentation and config examples; the trial run is the check.
- **Verification:** The founder completes the trial run and the rollback dry run from the runbook alone, and the rollback dry run shows 1.0.8 serving one request per account.

---

## Verification Contract

| Gate | Command (fork root) | Applies to |
|---|---|---|
| Unit and server tests | `npm test` | U1-U9, U11-U13 |
| Lint | `npm run lint` | U1-U9, U11-U13 |
| Type check | `npm run typecheck` | U1-U9, U11-U13 |
| Redaction canary | the redaction test in `test/server-request-record.test.js`, inside `npm test` | U2 onward |
| Stream-count invariant | the zero-after-every-path tests in `test/stream-gate.test.js` and `test/server-stream-cap.test.js` | U5 onward |
| Upstream parity | upstream tests pass with `affinity.enabled` off, except the tests each unit inverts and names | U4-U7, U11-U13 |
| Trial run | runbook step 2 on a second port with a disjoint config | U10 |
| Outcome | `teamclaude log summary` over one affinity week versus the baseline week meets the Success Criteria | After U10 |

---

## Definition of Done

- U1-U9 and U11-U13 are merged in the fork, each with its tests passing under the gates above.
- Every upstream test that a unit inverts names its KTD in the test title; no other upstream test is changed or skipped.
- No log record, test fixture or config example contains a token, a raw conversation key, or prompt text.
- `affinity.enabled: false` reproduces 1.1.21 routing plus the request log.
- `docs/runbook-cutover.md` covers trial run, baseline, switch-on and rollback, and the founder has done the trial run.
- Abandoned attempts and debug code are removed from the diff.
- Per unit: its Verification line holds and its scenarios exist as tests.

---

## Appendix

### System-Wide Impact

- **Live sessions:** every Claude Code session on this machine routes through port 13456. A bad fork build stalls all of them. The trial run on a second port (U10) and the drain (U9) contain this.
- **Token refresh:** two processes sharing one config race on refresh tokens. The trial run uses a disjoint config for this reason.
- **Second account holder:** one account belongs to a second person. Spreading load onto it raises its usage; the Terms risk in Dependencies applies.

### Risks

| Risk | Mitigation |
|---|---|
| Stream cap too low, so detours become common and cache share falls | Baseline week plus the detour count in `log summary`; tune KTD11 |
| A missed release path leaks a slot and slowly starves an account | Release-exactly-once handle and the invariant tests (U5) |
| Upstream moves on and the fork drifts | Fork kept as git history on upstream tags; rebase when needed |
| The headerless 429 cause is request shape, so every hop fails | One hop per account, then return the 429 (U4) |
| Pin persistence restores a pin to an account that is now over quota | Restore checks availability; the quota switch moves it (U12, U7) |
