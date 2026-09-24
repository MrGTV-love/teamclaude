// The 429 policy (U4; R7, R9, R12; KTD8, KTD11). Pure: no I/O, no timers.
//
// Three questions, answered here and acted on by server.js:
//   1. What kind of limit is this 429? (classify429 — the plan's 429 table)
//   2. How long should a header-bearing throttle keep the account paused?
//      (the per-account BackoffLadder, and throttleWaitMs)
//   3. Given the request's remaining budget, does the request wait on that
//      pause, detour to another account, or hold to its deadline and fail?
//      (decideThrottle)
//
// The ladder sets the LENGTH of upstream's pauseAccount pause (KTD8): the pause
// is the one backoff, and a retry waits on it in admit() like every other
// request for that account. Nothing here sleeps.

/** Backoff ladder for header-bearing 429s, in ms (KTD11): 2, 4, 8, 16, 32, 60 s. */
export const LADDER_STEPS_MS = Object.freeze([2000, 4000, 8000, 16000, 32000, 60000]);

/** One deadline per client request, shared by every wait it makes (KTD8). */
export const DEFAULT_REQUEST_BUDGET_MS = 120_000;

/** @typedef {'quota'|'throttle'|'request_scoped'} Limit429Class */
/** @typedef {import('./request-record.js').LimitKind} LimitKind */

// The claims upstream names on a rejected unified status that mean a shared,
// account-wide window is spent. A family cap (Fable's 7d_oi) says `rejected`
// too, but its account still serves other models, so it is not this.
const QUOTA_CLAIM_WINDOWS = Object.freeze({ five_hour: '5h', seven_day: '7d' });

/**
 * Classify a 429 by the plan's decision table (R12).
 *
 * @param {Record<string, string>|null|undefined} rateLimitHeaders the
 *   `anthropic-ratelimit-*` / `x-codex-*` headers of the 429
 * @param {object} [opts]
 * @param {boolean} [opts.retryAfterPresent] the 429 carried a retry-after header
 * @param {string[]} [opts.spentCodexWindows] labels from codexSpentWindows
 * @returns {{kind: Limit429Class, window: '5h'|'7d'|null, limitKind: LimitKind}}
 */
export function classify429(rateLimitHeaders, { retryAfterPresent = false, spentCodexWindows = [] } = {}) {
  const rl = rateLimitHeaders || {};
  const claim = rl['anthropic-ratelimit-unified-status'] === 'rejected'
    ? QUOTA_CLAIM_WINDOWS[/** @type {keyof typeof QUOTA_CLAIM_WINDOWS} */ (rl['anthropic-ratelimit-unified-representative-claim'])] ?? null
    : null;
  // The 5-hour window first: with both spent it is the one that binds now.
  if (claim === '5h' || rl['anthropic-ratelimit-unified-5h-status'] === 'rejected' || spentCodexWindows.includes('5h')) {
    return { kind: 'quota', window: '5h', limitKind: 'quota_5h' };
  }
  if (claim === '7d'
    || rl['anthropic-ratelimit-unified-7d-status'] === 'rejected'
    || rl['anthropic-ratelimit-unified-7d_oi-status'] === 'rejected'
    || spentCodexWindows.some(w => w === 'weekly' || w.endsWith(' weekly'))) {
    return { kind: 'quota', window: '7d', limitKind: 'quota_7d' };
  }
  // Upstream's own test for a request-scoped refusal: no retry-after and no
  // rate-limit header at all. A throttle always carries the headers.
  if (!retryAfterPresent && Object.keys(rl).length === 0) {
    return { kind: 'request_scoped', window: null, limitKind: 'request_scoped' };
  }
  return { kind: 'throttle', window: null, limitKind: 'throttle' };
}

/**
 * Read a retry-after header as whole seconds. Null when it is missing or does
 * not parse: there is deliberately no default here, because upstream's 60 s
 * fallback would stand in for, and so mask, the ladder step.
 * @param {string|null|undefined} header
 * @returns {number|null}
 */
export function parseRetryAfterSeconds(header) {
  if (header == null) return null;
  const s = String(header).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * How long a throttled account stays paused: the longer of the retry-after and
 * the ladder step (R7: the ladder grows, and a retry-after is always honored).
 * @param {number|null} retryAfterSeconds
 * @param {number} stepMs the ladder step, already scaled
 * @param {number} [timeScale] test-only multiplier on the retry-after
 * @returns {number} ms
 */
export function throttleWaitMs(retryAfterSeconds, stepMs, timeScale = 1) {
  const fromHeader = retryAfterSeconds == null ? 0 : retryAfterSeconds * 1000 * timeScale;
  return Math.max(fromHeader, stepMs);
}

/** Upstream's ceiling on a throttle's retry-after (its 1..300 s clamp). */
export const THROTTLE_PAUSE_MAX_SECONDS = 300;

/**
 * How long the account itself is paused for a throttle wait. Clamped the way
 * upstream clamps its retry-after, so a retry-after of an hour cannot bench an
 * account that selection keeps choosing. The request's own decision reads the
 * unclamped wait, so it still detours or holds rather than retrying early.
 * @param {number} waitMs from throttleWaitMs
 * @param {number} [timeScale] test-only multiplier, as for throttleWaitMs
 * @returns {number} ms
 */
export function throttlePauseMs(waitMs, timeScale = 1) {
  return Math.min(waitMs, THROTTLE_PAUSE_MAX_SECONDS * 1000 * timeScale);
}

/**
 * What a request does after a header-bearing throttle (KTD8).
 *  - `retry_same`: wait on the account's pause and retry it. Chosen when the
 *    wait fits both the request's remaining budget and the absorb cap
 *    (upstream's, 60 s by default and so the top ladder step — KTD11
 *    "matching upstream's 60 s absorb cap").
 *  - `detour`: another account has headroom, and this wait is longer than the
 *    budget allows or longer than the proxy absorbs inline.
 *  - With no other account, the request waits whenever the pause ends inside
 *    its budget (`retry_same`), and otherwise holds to its deadline and returns
 *    the 429 (`hold_then_fail`).
 * @param {{waitMs: number, remainingMs: number, absorbCapMs: number, altAvailable: boolean}} p
 * @returns {'retry_same'|'detour'|'hold_then_fail'}
 */
export function decideThrottle({ waitMs, remainingMs, absorbCapMs, altAvailable }) {
  const fitsBudget = remainingMs > 0 && waitMs <= remainingMs;
  if (fitsBudget && waitMs <= absorbCapMs) return 'retry_same';
  if (altAvailable) return 'detour';
  return fitsBudget ? 'retry_same' : 'hold_then_fail';
}

/**
 * Per-account ladder state. Keyed by the account object, so a reload that
 * builds new account objects starts their ladders fresh.
 */
export class BackoffLadder {
  /** @param {readonly number[]} [stepsMs] */
  constructor(stepsMs = LADDER_STEPS_MS) {
    /** @type {readonly number[]} */
    this.stepsMs = stepsMs.length ? stepsMs : LADDER_STEPS_MS;
    /** @type {WeakMap<object, number>} */
    this._step = new WeakMap();
    /** @type {WeakMap<object, number>} when each account's ladder last moved */
    this._advancedAt = new WeakMap();
  }

  /**
   * Note a header-bearing throttle on `account` and return the step to pause
   * for. Only a 429 on a request sent after the account's current pause began
   * advances the ladder; a 429 on a request already in flight when the pause
   * started reuses the current step, so a burst of concurrent throttles moves
   * the ladder once. Two signals say "already in flight": the caller's
   * `advance: false` (the account's hold, read at arrival, began after the send)
   * and a `sentAt` earlier than the ladder's own last move — the second still
   * holds once a short pause has lapsed before a slow 429 arrives. An account
   * with no step yet always takes the first.
   * @param {object} account
   * @param {{advance: boolean, sentAt?: number, now?: number}} opts
   * @returns {{step: number, stepMs: number}} step is 1-based
   */
  onThrottle(account, { advance, sentAt, now = Date.now() }) {
    const current = this._step.get(account) || 0;
    const movedAt = this._advancedAt.get(account);
    // Inclusive: clocks tick in whole ms, and a request sent in the same ms as
    // the move is not proven to have been sent after it.
    const sentBeforeLastMove = sentAt != null && movedAt != null && sentAt <= movedAt;
    const moves = current === 0 || (advance && !sentBeforeLastMove);
    const step = moves ? Math.min(current + 1, this.stepsMs.length) : current;
    this._step.set(account, step);
    if (moves) this._advancedAt.set(account, now);
    return { step, stepMs: this.stepsMs[step - 1] };
  }

  /** The account served a request: its next throttle starts at the first step.
   * @param {object} account */
  reset(account) {
    this._step.delete(account);
    this._advancedAt.delete(account);
  }

  /** 0 when the account has no throttle since its last success.
   * @param {object} account */
  stepOf(account) {
    return this._step.get(account) || 0;
  }
}
