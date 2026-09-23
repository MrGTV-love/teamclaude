# Document review — conversation-affinity plan (2026-09-23)

Reviewed document: `docs/plans/2026-09-22-1906-feat-conversation-affinity-rotation-plan.md` (unified-plan, `product_contract_source: ce-brainstorm`), after the deepening pass.
Mode: non-interactive. Edit grant from the caller: corrections to implementation and verification sections needed to satisfy the Product Contract, preserving the contract and session-settled decisions.

## Coverage

| Reviewer | Status | Findings |
|---|---|---|
| coherence-reviewer | Completed. Its JSON file was not written, although the agent said it was; its text report was used. | 1 |
| feasibility-reviewer | Completed | 8 |
| security-lens-reviewer | Completed | 2 |
| scope-guardian-reviewer | Completed | 1 |
| adversarial-document-reviewer | Completed | 6 (plus 1 residual risk, 1 deferred question) |
| cross-model security-lens (codex, requested gpt-6-luna xhigh) | timeout: no output for 240 s idle window | 0 |
| cross-model adversarial (codex, requested gpt-6-luna xhigh) | timeout: no output for 240 s idle window | 0 |
| cross-model whole-doc sweep (codex, requested gpt-6-luna xhigh) | timeout: no output for 240 s idle window | 0 |

No finding was promoted by agreement: no cross-model result exists.
Restated: 2 (the adversarial residual on queue-wait math duplicates KTD11's stated rationale; the deferred question on refused-connection retry is now a U10 trial step).

## Applied (14 of 18 reviewer findings, plus 1 lead correction)

| Finding | Reviewer | Disposition and reason | Plan change |
|---|---|---|---|
| Success Criteria baseline sentence contradicts KTD12 | coherence | Applied. Verified: the sentence said "plain 1.1.21", KTD12 says fork with affinity off plus log. | Baseline sentence now matches KTD12 |
| U11 dependency omits U2 | scope-guardian | Applied. U11 writes the switch reason onto U2's request context. | U11 depends on U1, U2 (table and unit) |
| Pinned account unavailable for non-quota reasons never re-pins | feasibility | Applied. Without it, every turn after a disable detours and scatters across accounts, defeating R1 and R13. | KTD6 bullet, U11 approach step 3, U11 test |
| First swap off 1.0.8 cannot be no-drop | adversarial | Applied. Verified: 1.0.8 shutdown closes all connections. | U10 goal, step 3; Outstanding Questions |
| Rollback restores stale refresh tokens | adversarial | Applied. The fork refreshes tokens; restoring the backup's tokens would break 1.0.8. | U10 step 6 |
| Trial run cannot be disjoint while 1.0.8 holds all accounts | adversarial | Applied. Verified: 1.0.8 accepts `POST /teamclaude/reload` (1.0.8 `src/index.js:185-253`). | U10 step 2 |
| Soft vs hard move signals undefined | adversarial | Applied. R8's cache-expiry preference had no signal it applied to. | KTD11 move-signal bullets; U12 step 2 and tests; state diagram; 429 table row |
| Detour target at its own cap unspecified | adversarial | Applied. R5 requires the cap to hold for every request. | U5 step 3 and test; flowchart |
| Drain cutover: refusal gap or two processes | feasibility | Applied. | U9 step 2 (conditional second save); U10 steps 5-6 |
| Concurrent 429s over-advance the ladder | feasibility | Applied to U4 only; the Success Criteria part is a proposed fix below. | U4 step 3 and test |
| Placement order conflicts between KTD2, U6, R4 | feasibility | Applied. | KTD2 order; U6 step 3 and test |
| Request record misses the 413 path | feasibility | Applied. Verified at 1.1.21 `src/server.js:528-530`. | KTD13; U2 test |
| U11 test claims load unchanged although load reads pins | feasibility | Applied. | U11 test wording |
| "Active pause longer than 60 s" unreachable | feasibility (FYI anchor) | Applied as part of the soft/hard rewrite, which needed a sound definition. | KTD11 blocked threshold; U12 test |
| Pin-lifecycle caption said three events | lead, while applying the above | Applied. | Caption |

## Proposed fix — founder-approved 2026-09-23, applied

Applied to: Success Criteria (both 429 criteria scoped, plus a not-gated note), KTD13 (per-request 429 counts by kind and in-flight count), U2 approach step 1 (context fields), U3 approach step 6 and one U3 test.

Success Criteria scope (adversarial P2 and feasibility P2, merged). The criteria "No 429 storms" and "Zero 429s reach Claude Code while any account has headroom" also count 429s that no routing can prevent: headerless 429s that follow the request shape (about 2,050 of about 2,900 logged 429s), and 429s on requests already in flight when an account's pause began. Proposed change: scope both criteria to the throttle and quota classes and to requests sent after a pause began, and report the headerless count as a separate `log summary` figure that is not gated. This changes Product Contract wording, so it is outside the edit grant.

## FYI observations (3)

- Missing retry-after defaults to 60 s in upstream, which would mask the ladder; compute the pause from the raw header (feasibility, P3).
- Cutover copies of live OAuth tokens have no placement rule; keep backups and the trial config outside the fork tree with mode 0600, and list them in `.gitignore` (security-lens, P2).
- The redaction canary seeds a `Bearer` header the proxy never receives; seed the client `x-api-key` and the fake account's OAuth tokens instead (security-lens, P3).
