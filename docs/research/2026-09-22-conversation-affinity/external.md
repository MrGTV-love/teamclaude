# External research: session identity, subagents, 429 semantics, prompt caching

Research for the planned teamclaude fork (pin each conversation to one account, cap concurrency per account, back off on 429).
Date: 2026-09-23. Claude Code version checked on this machine: **2.1.280**. The binary is `/Users/charlesabrooker/.local/bin/claude`, which links to `~/.local/share/claude/versions/2.1.280`. It is a 217 MB Bun-compiled executable. The installed teamclaude package is version 1.0.8.

How the bundle was checked: `strings -n 6` on the binary went to `_cc_strings.txt` in this folder. Python scripts (`_ctx*.py`) pulled bounded context around each match, and their output is in `_hdr_ctx.txt` and `_ctx2.txt` through `_ctx5.txt`. Excerpts from the docs mirror are in `_docs.txt`, `_docs2.txt` and `_docs3.txt`. All of these files are in this folder.

Confidence labels:
- **[SRC]**: verified in the Claude Code 2.1.280 bundle or the teamclaude source.
- **[DOCS]**: from the local docs mirror (`ai_docs/Claude_docs/*.json`) or the platform.claude.com docs.
- **[INF]**: inferred.

---

## 1. What identifies one conversation

### `X-Claude-Code-Session-Id` header: use this as the pin key
- **[SRC]** The client builder puts it on every request: `{"x-app":"cli","User-Agent":…, [ent]:K(), …}` with `var ent="X-Claude-Code-Session-Id"`. `K()` is `g()?.sessionId ?? n().id`, which is the current session id. The value is a UUID.
- **[DOCS]** `[ai_docs/Claude_docs/llm-gateway-protocol.json]` says `x-claude-code-session-id` is "A unique identifier for the current Claude Code session. Use it to aggregate all requests from one session without parsing request bodies".
- **[DOCS]** `[ai_docs/Claude_docs/changelog.json]`: the header was added in 2.1.86 (March 27, 2026) "so proxies can aggregate requests by session without parsing the body".
- **[SRC]** It is in the protected-header set `PD = new Set(["x-app", ent, "x-claude-code-agent-id", "x-claude-code-parent-agent-id", request-class, agent-type, …])`. User-supplied custom headers cannot override these. That makes the value reliable.
- Design note: teamclaude streams request bodies rather than parsing them (see `account-uuid-rewrite.js` and `mitm.js:198`). Keying on a header avoids buffering the body. Read it case-insensitively, because Node lowercases header names.

### `metadata.user_id` in the body: a fallback key only
- **[SRC]** It is built by `nA()`. The value is a **JSON string**, the result of `b(M)` (a stringify):
  ```
  { ...CLAUDE_CODE_EXTRA_METADATA fields,
    device_id: <64-hex>, account_uuid: <uuid or "">, session_id: K(),
    parent_session_id?: EE(), tk?: <remote-only turn key>, ti?: … }
  ```
  - `session_id` is the same `K()` value as the header.
  - `parent_session_id` comes from `EE()`: the team-context or CLI parent session id. It is not the subagent parent.
  - If extra metadata pushes the string past the size cap `vSe`, the extra fields are dropped.
  - teamclaude already rewrites `account_uuid` inside this string (`src/server.js:307`, `src/account-uuid-rewrite.js`).
- Recommendation: key on the header, and fall back to parsing `session_id` out of `metadata.user_id` only when the header is missing (older Claude Code or other clients). **[INF]**

### Stability of the session id

| Event | Same session id? | Evidence |
|---|---|---|
| Whole interactive conversation | Yes | `K()` is session-scoped **[SRC]** |
| `--resume` / `--continue` | **Yes**, it reuses the original id | CLI reference: `--fork-session` means "When resuming, create a new session ID instead of reusing the original" `[ai_docs/Claude_docs/cli-reference.json]` **[DOCS]** |
| `--resume --fork-session` | No, a new id | same source **[DOCS]** |
| `/clear` | **No, a new id** | **[SRC]** The clear handler `Rkr()` calls `Tse()` (new id) and `t.update({id:s, ...setCurrentAsParent && {parentId:o}})`, then emits `"clear"`. The SessionStart hook reports source `clear` `[ai_docs/Claude_docs/hooks.json]` |
| Compaction (auto or `/compact`) | Yes, same id | No id regeneration on the compact path. The request carries `x-claude-code-compaction` / `x-claude-code-context-compacted` when hint headers are on **[SRC]** |

- Design implication **[INF]**: `/clear` and compaction both throw away the cached prefix anyway. The next request pays a full cache write whichever account serves it. These are free moments to rebalance a session onto another account.
- Design implication **[INF]**: a `--resume` of a long-idle session keeps its id, but its cache has expired (5m or 1h TTL). Re-pinning an expired session costs nothing, so the pin table can expire entries after about 1h of idleness.

---

## 2. Subagents and side requests

### Headers per request kind

`x-claude-code-agent-id` and `x-claude-code-parent-agent-id`:
- **[SRC]** Set only when `agentContext.agentType !== "main"`: `...M?.agentId && {"x-claude-code-agent-id": …}` and `...M?.parentAgentId && {"x-claude-code-parent-agent-id": …}`.
- **[DOCS]** Present "only on requests from an agent Claude Code spawned inside the session. Use it with the session ID to attribute cost to parallel agents". The parent id is sent "only for nested agents". "Subagent IDs are generated fresh each time Claude Code spawns a subagent" `[ai_docs/Claude_docs/llm-gateway-protocol.json]`.

`x-claude-code-request-class` and `x-claude-code-agent-type`:
- **[SRC]** These are gated by `Fqt()`. It returns true when `CLAUDE_CODE_GATEWAY_HINT_HEADERS` is set, or in the `ja()` mode, or for firstParty behind the GrowthBook flag `tengu_splendid_sutton`.
- **[DOCS]** The changelog says to opt in with `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`.
- request-class = `Js(querySource)`, with two overrides:
  - `"main"` for `repl_main_thread*` or `sdk`
  - `"subagent"` for `agent:*` or `hook_agent`
  - `"compaction"` for `compact`
  - `"workflow"` for workflow subagents
  - `"auxiliary"` for everything else
- agent-type is taken from the querySource. `agent:builtin:<X>` gives `<X>` (for example `fork`, `Explore`); `agent:custom*` gives `custom`; a teammate gives `teammate`.

`X-Claude-Code-Session-Id` and `metadata.user_id.session_id`: the same `K()` value on every kind of request.

| Request kind | Session-id header | agent-id header | request-class (hints on) |
|---|---|---|---|
| Main thread | the session id | absent (`ql()` gives `{agentType:"main"}`) | `main` |
| Task/Agent subagent with fresh context | **same session id as the parent** | a new id per spawn; parent-agent-id only when nested | `subagent`; agent-type is the subagent type |
| **Forked subagent** (`subagent_type: "fork"`, querySource `agent:builtin:fork`) | **same session id** | a new agent id (agentType `"subagent"`) | `subagent`; agent-type **`fork`** |
| Title generation (`generate_session_title`), side question (`side_question`), agent summary (`agent_summary`), other helpers | same session id | absent (`agentContext: ql()`, which is main) | `auxiliary` |
| Compaction | same session id | absent | `compaction`, plus `x-claude-code-compaction` |
| count_tokens | n/a | n/a | Separate URL: `POST /v1/messages/count_tokens` (`?beta=true`) with `anthropic-beta: token-counting-2024-11-01` **[SRC]** |

Evidence behind the table:
- **[SRC]** `agentContext` objects are built with `{agentId, parentAgentId, parentSessionId: EE(), agentType: "subagent", subagentName, …}` at several spawn sites (`_ctx5.txt`).
- **[SRC]** The strings `agent:builtin:fork` and `kB = "fork"` are in the Agent tool module.
- **[SRC]** Session forks share the root `id` (the `e.kind==="fork" ? e.root.id : e.id` construct).

Conclusions:
- **You cannot tell a fork from its parent by session id.** They share it, so pinning by session id automatically puts forks on the parent's account. That is what you want, because a fork reuses the parent's cached prefix. **[SRC] + [INF]**
- With hint headers on, a fork *can* be told apart: it has `x-claude-code-agent-id` and `x-claude-code-agent-type: fork`. Without hint headers it looks like any other subagent: agent-id present, no type. **[SRC]**
- Without hint headers, side requests (title, haiku helpers) cannot be told from main-thread turns by header alone. Both have the session id and no agent id. The body `model` (often a Haiku model) and a small or absent `tools` list are heuristics. **[INF]** For a clean signal, the fork should document setting `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` in the environment it launches Claude Code with. Then use `x-claude-code-request-class`.
- Agent-team teammates (in-process) may run under their own `sessionId` context: `K()` checks an async-local `g()?.sessionId` first. **[INF]**, medium confidence.

---

## 3. What the local Claude Code sends

This covers 2.1.280, found by counting header strings in the bundle. **[SRC]**

- Custom headers: `x-claude-code-session-id`, `x-claude-code-agent-id`, `x-claude-code-parent-agent-id`, `x-claude-code-request-class`, `x-claude-code-agent-type`, `x-claude-code-compaction`, `x-claude-code-context-compacted`, `x-claude-code-prev-tool-durations`, `x-claude-code-ide-authorization` (MCP/IDE only), `x-claude-code-signature` (cert/attestation, not API).
- Other headers: `x-app: cli` (or `cli-bg`), `User-Agent`, `X-Stainless-Retry-Count`, `x-client-request-id` (a per-request UUID, printed on errors), optional `traceparent`, `x-claude-remote-session-id` / `x-claude-remote-container-id` (remote only), and `x-client-app`.

---

## 4. 429 semantics for subscription (OAuth) traffic

### Error body shape **[DOCS]** (platform errors page)
```json
{"type":"error","error":{"type":"rate_limit_error","message":"…"},"request_id":"req_…"}
```
- A spend-cap 429 adds `error.details.error_code: "enforced_spend_limit_reached"` and has **no** `retry-after` (rate-limits page).

### Unified headers
Claude Code reads a family of `anthropic-ratelimit-unified-*` headers **[SRC]**, with bundle string counts:
- `-status`: seen values are `allowed`, `allowed_warning` and `rejected` (from the bundle's mock scenarios).
- `-reset`: epoch seconds. The mock sets `retry-after = reset - now` when rejected.
- `-representative-claim`: the limit that bit. Values are `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`.
- `-5h-utilization`, `-5h-reset`, `-5h-surpassed-threshold`
- `-7d-utilization`, `-7d-reset`, `-7d-surpassed-threshold`
- `-overage-status`, `-overage-reset`, `-overage-utilization`, `-overage-disabled-reason`, `-overage-scope`, `-overage-in-use`, `-overage-period*`
- `-fallback`, `-grace-status`, `-grace-5h-utilization`, `-grace-7d-utilization`
- `-slow-status`, `-slow-retry-after`, `-slow-max-wait`, `-slow-budget-*`, `-slow-offer`: semantics not documented **[INF]**
- `-upgrade-paths`

Quota 429 versus short-term throttle:
- **[DOCS]** `[ai_docs/Claude_docs/errors.json]`, "Server is temporarily limiting requests": "a short-lived throttle that is unrelated to your plan quota… Claude Code tells these apart from your plan limit by **the absence of the unified quota headers** a real limit response carries". Since 2.1.199 Claude Code retries these with backoff.
- **[DOCS]** `[ai_docs/Claude_docs/llm-gateway-protocol.json]`: Claude Code reads `anthropic-ratelimit-unified-*` "on a `429` to tell a plan limit or spend cap from a temporary throttle".
- **[DOCS]** On `retry-after`, the same doc says: return integer seconds. Claude Code waits at least that long, and "a value above 60 stops the retries and shows the error at once" unless `CLAUDE_CODE_RETRY_WATCHDOG` is set.

How to classify a 429 in the fork:
- **Quota (5h or weekly) 429:** `unified-status: rejected`, with `representative-claim` of `five_hour` or `seven_day*` and `unified-reset` as the resume time. Mark the account unavailable until the reset. Do **not** sleep on it; move the session to another account. That move costs a cache rebuild, which cannot be avoided here.
- **Short-term throttle 429:** no unified headers, often no `retry-after` either. Back off briefly on the same account (keeps the cache) and lower that account's concurrency cap.
- **Acceleration-limit 429:** from sharp usage ramps (platform docs). **[DOCS]**
- **Warnings:** `allowed_warning` together with 5h/7d utilization near 1.0 is the signal to steer *new* sessions away from that account ahead of time.

Standard API-key headers:
- **[DOCS]** `anthropic-ratelimit-requests-*`, `-tokens-*`, `-input-tokens-*` and `-output-tokens-*` (limit / remaining / reset in RFC 3339) describe the per-minute token-bucket limits (RPM/ITPM/OTPM).
- **[INF]** On OAuth subscription traffic these appear sparsely or not at all. The unified family is what carries plan state. Treat the per-minute headers as optional.

### What teamclaude already reads **[SRC]**
- `src/server.js:32-34`: constant and comment ("edge 429s carry NO retry-after").
- `src/server.js:337-343`: collects every `anthropic-ratelimit-*` header and calls `accountManager.updateQuota`.
- `src/server.js:345-401`: 429 handling.
  - Parses `retry-after` at :352.
  - The header-less edge-429 branch is at :354-365.
  - `markRateLimited` at :385 and :401.
  - The per-retry hold cap message is at :398-399.
  - `sx?.noteRateLimited` at :376.
- `src/server.js:262`: synthesizes a `retry-after` on its own 429 to the client.
- `src/mitm.js:356-365`: the same logic for the MITM path.
- `src/account-manager.js:433-460`, in `updateQuota`, reads:
  - `unified-5h-utilization`, `unified-7d-utilization`, `unified-5h-reset`, `unified-7d-reset` and `unified-status` (:451)
  - `tokens-limit/remaining/reset` and `requests-limit/remaining/reset` (:455-460)
- `src/account-manager.js:544-548`: `markRateLimited`, which sets `rateLimitedUntil`.
- `src/account-manager.js:118-119` and `:181-184`: throttled-account exclusion.
- `src/sx.js:154-158`: `noteRateLimited` is clamped to 1-300 s.
- **Not read today:** `unified-representative-claim`, `unified-reset`, the overage/fallback/slow families, and any `x-claude-code-*` request header. No per-session affinity or per-account concurrency exists. No `529`/`overloaded` handling was found (grep over `src` excluding `h2/`).

---

## 5. Prompt caching

- **Isolation [DOCS]** `[ai_docs/Claude_docs/prompt-caching.json]`: "Caches are isolated between organizations. Different organizations never share caches, even if they use identical prompts." On the Claude API caches are also isolated per workspace. Two subscription accounts are two organizations, so switching accounts always means a full cache write.
- **TTL [DOCS]** Default 5 minutes, "refreshed for no additional cost each time the cached content is used". Lifetime is measured from the *start* of the request. There is an extended 1-hour option. Write prices: 5m writes are 1.25x base input; 1h writes are 2x; reads are 0.1x (0.025x on Fable/Mythos 5.1).
- **Claude Code on a subscription uses 1h on the main thread:**
  - **[DOCS]** `[ai_docs/Claude_docs/env-vars.json]`: "Subscription users within included usage receive the 1-hour TTL automatically on the main conversation". Subagents and background work default to 5 minutes. The TTL drops to 5 minutes once the account is drawing on usage credits (overage).
  - **[SRC]** `URt()` returns `{ttl:"1h", reason:"subscriber"}` when the account is a subscriber, is not using overage, and the querySource matches the allowlist. The allowlist comes from GrowthBook `tengu_prompt_cache_1h_config` and defaults to `ICe = ["repl_main_thread*","sdk","auto_mode","memdir_relevance"]`.
  - **[SRC]** Overrides: `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`, the settings `promptCacheTtl` / `subagentPromptCacheTtl`, agent frontmatter `experimental.cacheTtl`, and `ENABLE_PROMPT_CACHING_1H`.
  - Implication **[INF]**: keep session-to-account pins for at least 1h of idleness. An account that enters overage silently drops its sessions to 5m.
- **Usage fields [DOCS]** `[ai_docs/Claude_docs/prompt-caching.json]`: `cache_creation_input_tokens`, `cache_read_input_tokens` and `input_tokens` sit in `usage`, "or `message_start` event if streaming". There is a `cache_creation: {ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}` breakdown. Total input = read + creation + input.
- `message_delta.usage` carries the cumulative `output_tokens` at the end of the stream. **[DOCS, from memory of the streaming docs; not re-fetched; medium confidence]**
- To measure cache-rebuild cost per switch, read `message_start.message.usage` from the SSE stream. **[INF]**
- **Rate limits [DOCS]** (rate-limits page): cache reads do *not* count toward ITPM on most models. Cache creation does count, so cache rebuilds also burn throughput headroom.

---

## 6. 529 versus 429
- **[DOCS]** **529 `overloaded_error`** means Anthropic's API is overloaded for everyone, not for your account. Retry with backoff on the *same* account; switching accounts does not help and loses the cache.
- **[DOCS]** **429 `rate_limit_error`** means *your organization or account* hit a limit: a rate limit, an acceleration limit, a spend cap, or a subscription quota (per the unified headers).
- **[DOCS]** Claude Code itself retries both; `CLAUDE_CODE_RETRY_WATCHDOG=1` retries them indefinitely (`[ai_docs/Claude_docs/errors.json]`).

---

## Sources
- Claude Code 2.1.280 binary strings. Extracts are in this folder: `_hdr_ctx.txt` and `_ctx2.txt` through `_ctx5.txt`.
- The teamclaude 1.0.8 `src` folder (file:line references in §4).
- Docs mirror files: `[ai_docs/Claude_docs/llm-gateway-protocol.json]`, `[ai_docs/Claude_docs/changelog.json]`, `[ai_docs/Claude_docs/cli-reference.json]`, `[ai_docs/Claude_docs/hooks.json]`, `[ai_docs/Claude_docs/errors.json]`, `[ai_docs/Claude_docs/env-vars.json]`, `[ai_docs/Claude_docs/prompt-caching.json]`, `[ai_docs/Claude_docs/agent-sdk-cost-tracking.json]`, `[ai_docs/Claude_docs/sub-agents.json]`.
- Web pages:
  - [Rate limits](https://platform.claude.com/docs/en/api/rate-limits)
  - [Errors](https://platform.claude.com/docs/en/api/errors)
