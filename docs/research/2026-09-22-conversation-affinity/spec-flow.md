# Spec-flow analysis: conversation-affinity rotation (fork of teamclaude 1.1.21)

Scope: read-only analysis for ce-plan. Product Contract: `/Users/charlesabrooker/Projects/teamclaude/docs/plans/2026-09-22-1906-feat-conversation-affinity-rotation-plan.md`. Base is upstream **1.1.21**, not 1.0.8. R7 as revised by the founder: a 429 **with** rate-limit headers gets growing backoff on the same account and honors retry-after. A 429 **without** headers rotates to another account at once.

Grounding (1.1.21 source at `ce-plan-research/latest/package/src/`, plus `repo-research.md`, `routing.md` and `external.md`):
- **Per-account concurrency.** `account-manager.js:656-688` `admit()`/`release()` hold a per-account `inFlight` slot **only until response headers arrive**. The release is at `server.js:2579-2582`, in a `finally` after `upstreamFetch`. The slot is released at headers because streaming bodies must not tie up concurrency. The same `inFlight` feeds placement (`account-manager.js:1187`, `:1288-1303`) and the adaptive AIMD learner (`release()` → `noteSuccess(load)`).
- **Per-origin gate.** `upstream-fetch.js:31-50,236-262`: the `AdmissionGate` has 256 sockets per origin, a queue of 64 and a 5 s wait. When it refuses, it throws `TEAMCLAUDE_UPSTREAM_OVERLOADED`. It releases on end/close/error of the response, so for this gate the slot **is** held for the whole stream.
- **Pins.** `session-tracker.js:38-39`: known TTL is 1 h, active TTL is 2 min. Pins are per weekly bucket (`:147-175`). They are held in memory only: `exportQuotaState` (`account-manager.js:4036+`) persists quota, profile and learners, not pins. A restart therefore loses every pin.
- **Priority over pins.** `account-manager.js:1114` and `:1985`: a pin gives way to an available account with a higher priority. In the live config every `priority` is null, so this has no practical effect today.
- **count_tokens.** It arrives under the same session id and with a completion-shaped body. Upstream already excludes it from starvation streaks (`server.js:1363-1371`).

---

## User flows

**F1. New conversation.** The first request carries a session id and a first message. The key is `session/digest`. No pin exists, so the request is placed on the least-loaded eligible account and pinned per bucket. It then passes the per-account cap: either it is admitted, or it queues (see F6). It streams, the slot is released, and a JSONL record is written.

**F2. Continuing turn.** Same key, so the pin is found. If the pinned account is available, its cap is checked. Otherwise the R8 move logic runs (F8).

**F3. Lifecycle events.**
- `--resume`: same session id and same first message, so the same key. The pin survives if the idle time is under 1 h and the proxy has not restarted.
- `/clear`: new session id, so a new key and a fresh placement. The cache was lost anyway, so this move is free.
- Compaction: the compaction call keeps the old key. The turns after it start with a summary, so they get a **new digest** and are placed fresh. See G6.
- `--fork-session`: new session id with the same opening, so a new key. Its cached prefix lives on the original's account. See G7.
- Proxy restart: every live conversation is re-placed. See G3.

**F4. Subagent fan-out.**
- Fresh-context subagents each have their own digest, so they spread across accounts.
- A forked subagent has the same opening as its parent, so it uses the parent's key and account. N forks therefore concentrate on one account and hit its cap. See G1.

**F5. Side requests.**
- Title and summary helpers: each has its own digest, so it is its own conversation. It inflates the active counts for 2 min.
- count_tokens: same key as the completion it sizes.

**F6. Queue.** The account is at its cap, so the request waits in FIFO order. Three outcomes:
- a slot frees and the request is admitted;
- the wait bound passes, so the account is "blocked" (R6) and F8 runs;
- the client disconnects, so the waiter leaves and no slot is consumed.

**F7. 429 classes.**
- (a) Headered throttle: rate-limit headers present, status not `rejected`. Growing backoff on the same account, honoring retry-after.
- (b) Quota rejection: `unified-status: rejected`. The account is unavailable until `unified-reset`, and the conversation moves.
- (c) Headerless: no `retry-after` and no `anthropic-ratelimit-*`. Rotate immediately.

**F8. Move decision.** The move logic runs when any of these holds:
- the account has been blocked longer than the threshold;
- the account is near quota;
- the account was disabled;
- a token refresh failed.

The target is the healthiest other account. The log records the switch reason. If every account is blocked, R9 applies: a bounded hold, then a clear error.

**F9. Operations.** Baseline run with logging on and routing off. Canary on a second port. Cutover of 13456 while the running `claude` processes still have `ANTHROPIC_BASE_URL=http://localhost:13456` fixed in their environment. Running `log summary` over a window.

---

## Gaps (by severity)

### Critical: settle at planning

**G1 (R5, R6, R8, R2). Queue timeout versus pin move under fork fan-out.** A parent with 6 forks sits on one account whose cap is 3. Forks stream for about 107 s, so the queue wait bound (seconds) expires routinely. As written, R6 then marks the account "blocked" and R8 moves the conversation. That moves the parent and every fork together, and the whole cached prefix is lost. The cause is congestion we created ourselves, not a throttle.
- **Proposed resolution:** split two outcomes.
  - (i) When a queue times out, **only that request spills** to the least-loaded available account. The pin stays where it is. Log `switch_reason=overflow_spill` and mark the request `pin_moved=false`.
  - (ii) Only 429 or quota blocking can move the pin, and only after it lasts past the R8 threshold.
- **Question:** is a spilled fork's cache miss acceptable? Default: yes, one request's cache write is cheaper than a stall.

**G2 (R5). What does a slot mean: until headers, or until the stream ends?** Upstream `inFlight` is released at headers (`server.js:2579-2582`). The observed failure was 4-5 **concurrent ~107 s streams** followed by 429s. A cap that releases at headers would not limit that.
- **Proposed resolution:** add a separate per-account `streamsInFlight` counter.
  - It is incremented at admit.
  - It is released exactly once, idempotently, on stream end, client close, upstream error, abort, or before a retry, backoff sleep or rotation re-dispatch.
  - Keep upstream `inFlight` and storm-ramp semantics unchanged, so the adaptive learner and placement are not re-based by accident.
- **Planning must choose** whether placement (R4) scores on the new counter. Default: yes for the fork's even mode. Adaptive mode is untouched.
- **Invariant tests:** the counter returns to zero after each of these: a normal stream, a client abort mid-stream, an upstream reset mid-stream, a 429 followed by a retry, a queue timeout, and an abort while queued.

**G3 (R1, R13). Pins are lost on restart, and at cutover.** Pins live in memory only. Every restart re-places every live conversation. Main-thread caches are 1 h for subscribers, so this is up to a fleet-wide rebuild each time. Cutover from 1.0.8 has no pins at all: every live session currently sits on the single global account.
- **Proposed resolution:** persist a pin table in the state file: `{key, bucket, accountUuid, lastSeen}`. Keyed by accountUuid, not by index. Pruned at the 1 h known TTL. Restored at start.
- **At cutover:** treat unknown keys whose request has more than one message as continuations. Pin them to the account that 1.0.8 had as current, which the operator passes as a flag. If no flag is given, accept one rebuild per live conversation.
- **Question for the founder:** accept a one-time cache rebuild at cutover? Default: accept, and persist pins from then on.

**G4 (R7, R8). Headerless 429: does "rotate immediately" move the pin, and how far can it walk?**
- Hand edit D/E evidence: a request-shape headerless 429 repeats identically on **every** account (the 2026-07-25 root cause).
- Upstream measured transient headerless 429s that the client's own retry absorbs.

If rotation re-pins, one transient blip costs a full cache rebuild. If rotation walks without a bound, a request-shape 429 pays a cache write on all 4 accounts.
- **Proposed resolution:**
  - The rotation is a per-request hop. The pin stays.
  - At most one hop per account per request. Stop after `accounts-1` hops, then return a 429 to the client without a fabricated retry-after.
  - The pin moves only after K headerless 429s on the pinned account within a window. Default K=3 in 60 s, to be tuned from the log.
  - An account that just returned a headerless 429 is not paused (the 429 is scoped to the request).
- **Question:** confirm that "rotate" means the request, not the pin.

**G5 (R7, R9, success criterion 2). Total wait budget per request.** Several waits can stack: queue wait (R6), headered backoff ladder (R7), all-blocked hold (R9: hand edit C at 120 s × 2, or upstream `holdSeconds`), and storm-ramp admit.
- Claude Code gives up at once on a client-visible `retry-after` above 60 (external.md §4).
- "Zero 429s reach Claude Code while any account has headroom" also means a long retry-after on the pinned account must spill rather than surface.
- **Proposed resolution:**
  - One per-request deadline shared by all waits.
  - Choose **one** R9 mechanism: upstream `holdSeconds` from config, plus a hold-cycle bound matching hand edit C.
  - If a headered retry-after exceeds the in-proxy absorb cap and another account has headroom, spill (per G1). Otherwise hold, up to the deadline.
- **Planning must set:** the absorb cap, the ladder (base, factor, max) and the reset rule (reset on the first success on that account).

**G6 (R1, R11). Compaction changes the digest, so a conversation "moves" silently.** After compaction the opening message is the summary, so the key changes and the least-loaded placement may pick a different account. The tools and system prefix, cached on the old account, is lost. The summary would also count this as a new conversation, not a switch, so the switch metric misses it.
- **Proposed resolution:** soft session affinity. A **new** key whose session id already holds a live pin prefers that account when it is under cap. It falls back to least-loaded when that account is not under cap.
- **Trade-off:** this partially re-concentrates fresh-context fan-out, which upstream #438 removed on purpose. Planning must choose. Default: apply soft affinity only when the request is a compaction follow-on. Detect that from `x-claude-code-context-compacted` when hint headers are on. Without hint headers, do not apply it.

**G7 (R12, R10). The log must never hold tokens or prompt text.**
- Upstream `--log-to` writes full bodies (repo-research §3.6), and the 1.1.21 activity log is text.
- **Record fields:** ts, request id, key hash, account uuid or short name, model, path class (`messages` or `count_tokens`), status, limit kind, retry-after, backoff step, queue wait ms, hop count, switch reason, cache read, cache create, input and output tokens, and routing mode and version.
- **Never log:** the authorization header, `x-api-key`, refresh tokens, `metadata.user_id` contents, message text, or tool inputs.
- **The 429 body:** log only `error.type`, `error.details.error_code` and `request_id`. Never the free-text `message`.
- **Conversation id:** log `sha256(key)` truncated. Short first messages can be guessed back from a raw digest.
- **Test:** a canary test greps the log for `Bearer`, `sk-ant` and a sentinel prompt string, and fails if any appears.

### Important: settle at planning, or pin a default the plan states

**G8 (R8). "Blocked threshold" and "near quota" need numbers and a sampling rule.**
- **Default:** the pinned account counts as blocked when every attempt on it in the last T=60 s was a 429 or a queue timeout, or it has an active pause longer than T.
- **Near quota:** keep upstream `switchThreshold` (0.98), plus the hand-edit-A Sonnet/`allowed` exemption.
- **Cache-expiry preference:** applies only to *proactive* moves, such as reaching a soft threshold like 0.9 (to be chosen). The move happens on the first turn after an idle time of at least the TTL. Use 1 h for main-thread keys and 5 min when `x-claude-code-agent-id` is present. For a hard block, move now.
- **Question:** does a soft pre-threshold exist, or is only the hard threshold used? Default: hard threshold only, with the preference applied when the idle gap happens to exceed the TTL.

**G9 (R3, R13). Removing priority preemption for healthy pins** (`account-manager.js:1114`, `:1985`) has no effect with today's all-null priorities.
- **Resolution:** implement it and test it. Also make sure the 5 h reset and expiry-routing `preempt` never move a healthy pin. Keep `expiryRouting.preempt` off in the fork config, or exempt pins from it explicitly.

**G10 (Baseline and success criteria). "Routing off" is ambiguous on 1.1.21.**
- Upstream 1.1.21 with `distributeSessions` off still behaves differently from the live 1.0.8 plus hand edits: it has the three 429 classes, one-hop failover and storm ramp. So the baseline measures the *1.1.21 default*, not what the founder runs today.
- **Resolution:**
  - Define the baseline as the fork with `distributeSessions:false`, the per-account cap off, the fork 429 policy off and logging on. Record that config in each record.
  - Note in the success criteria that the improvement over 1.0.8 is not measured.
  - The summary splits by the recorded mode.

**G11 (R5, R6). Accounts disabled, removed, re-authenticated or in token error mid-flight.**
- Waiters queued on an account that becomes unavailable must be released and re-routed at once, not left to time out.
- An in-flight stream on a disabled account runs to completion.
- Log `switch_reason` as `account_disabled`, `token_refresh_failed` (after the upstream 401 re-auth-and-failover) or `entitlement_denied`.
- During a canary that shares the config, two processes refreshing one refresh token is a race. 1.1.21 has a config lock (#360) but the running 1.0.8 does not. **The canary must use a separate `TEAMCLAUDE_CONFIG` with a disjoint account set.**

**G12 (R10, R11). count_tokens and side requests.**
- count_tokens bypasses the per-account stream cap (it is short). It is still pinned to the conversation's account and is logged with `path_class=count_tokens`.
- count_tokens is excluded from cache-share denominators and from "switch" counts. Title and summary helpers are logged but flagged as auxiliary when hint headers identify them.
- Recommend that `teamclaude run` exports `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` to get request-class and agent-type. Sessions that are already running will not have it.

**G13 (Cutover of 13456).**
- `server.close()` waits for in-flight streams, but a new process cannot bind 13456 until the old one releases it. Requests in that gap get ECONNREFUSED. Claude Code retrying that is **unverified**.
- **Proposed runbook:**
  1. Canary on another port and config.
  2. Stop new work.
  3. `SIGTERM` the old process and wait for the drain.
  4. Start the fork on 13456 with the pin seed from G3.
- **Rollback:** 1.0.8 must still read the config and state files after 1.1.21 has written them. Back both files up before cutover and verify that 1.0.8 starts against the written files in a dry run.

### Minor: defer to implementation with a stated default

**G14 (R10). Log writing.**
- One writer, append-only, size-based rotation (for example 50 MB × 5 files).
- On a write error (ENOSPC, EACCES), disable logging with one console warning. Never fail a request.
- Write the record in `requestHandler`'s `finally`, once per client request, never per hop.
- For an aborted stream, write partial usage with `outcome=client_abort`.

**G15 (R11). Summary windows.**
- Accept `--since/--until` as a duration or ISO time. Use local time on display.
- Read across rotated files. Skip truncated last lines.
- A "switch" means the served account differs from the previous served account for the same key. The first placement does not count. Report hops and spills separately from pin moves.
- Show the cache-read share as `read/(read+create+input)` over completions only.

**G16 (R5). Fairness.** A FIFO per account lets one fork burst starve other conversations on that account. Default: plain FIFO. Revisit if the log shows it.

**G17 (R1). Missing session header** (non-Claude-Code clients, older CLI). Fall back to `metadata.user_id.session_id`. Otherwise the request has no key: place it least-loaded and log `key=null`.

**G18 (R12). The 18:28:16 400.** The record carries `error.type` and `error_code` for every status 400 and above, which is enough to diagnose it next time.

---

## Questions (priority order)

1. **G1/G4.** On a queue timeout or a headerless 429, does only the request spill or hop, with the pin kept, unless blocking persists? *Stakes:* cache rebuilds on every fan-out and on every transient blip. *Default:* spill or hop the request, keep the pin.
2. **G2.** Does the per-account cap count streams until the stream ends (a new counter)? *Stakes:* a cap that releases at headers does not prevent the observed storm. *Default:* yes, a new counter.
3. **G3.** Persist pins in the state file? Accept one rebuild at cutover? *Default:* persist; accept.
4. **G5.** Which R9 hold, and what single per-request wait deadline? *Default:* `holdSeconds` plus a deadline of 120 s or less; spill when retry-after exceeds the absorb cap and headroom exists elsewhere.
5. **G6.** Soft session affinity after compaction? *Default:* only when hint headers identify compaction.
6. **G10.** Baseline defined as the 1.1.21 default with fork features off? *Default:* yes, with mode recorded per record.
7. **G8.** Numbers for the blocked threshold T, the backoff ladder and the headerless K/window. *Default:* T=60 s; ladder 2, 4, 8, … up to 60 s; K=3 in 60 s. Tune from the baseline.

## Recommended next steps

- Put decisions Q1-Q4 into the plan's Key Decisions before writing units. They change the data model (the stream counter, persisted pins) and the R6/R8 contract.
- Write units so that pure modules come first: the stream-slot semaphore with its release-exactly-once invariant; the 429 classifier returning `headered | rejected | headerless` plus the body `error_code`; the backoff ladder; the JSONL record builder with a redaction test; and the summarizer. Integration tests use upstream's fake-upstream pattern (`test/server-429.test.js`).
- Write the cutover runbook (G13) with explicit backup and rollback steps as its own unit, gated on a canary that uses a disjoint config.
