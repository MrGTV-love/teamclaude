import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BackoffLadder, DEFAULT_REQUEST_BUDGET_MS, LADDER_STEPS_MS,
  THROTTLE_PAUSE_MAX_SECONDS,
  classify429, decideThrottle, parseRetryAfterSeconds, throttlePauseMs, throttleWaitMs,
} from '../src/rate-limit-policy.js';

// U4: the pure half of the 429 policy — the classifier (R12, the plan's 429
// decision table), the backoff ladder (R7, KTD11) and the per-request budget
// decision (KTD8). The server wiring is covered by server-429-ladder.test.js.

test('the shipped numbers are KTD11 and KTD8 exactly', () => {
  assert.deepEqual(LADDER_STEPS_MS, [2000, 4000, 8000, 16000, 32000, 60000]);
  assert.equal(DEFAULT_REQUEST_BUDGET_MS, 120_000);
  // Steps 1-5 sum to 62 s, so inside the 120 s budget the 60 s step never runs
  // for one request (KTD11).
  assert.equal(LADDER_STEPS_MS.slice(0, 5).reduce((a, b) => a + b, 0), 62_000);
});

test('classifier: unified-status rejected with a five_hour claim is quota, 5h', () => {
  const c = classify429({
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  }, { retryAfterPresent: true });
  assert.deepEqual(c, { kind: 'quota', window: '5h', limitKind: 'quota_5h' });
});

test('classifier: unified-status rejected with a seven_day claim is quota, 7d', () => {
  const c = classify429({
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-representative-claim': 'seven_day',
  }, { retryAfterPresent: true });
  assert.deepEqual(c, { kind: 'quota', window: '7d', limitKind: 'quota_7d' });
});

test('classifier: the per-window rejected statuses upstream already reads stay quota', () => {
  assert.equal(classify429({ 'anthropic-ratelimit-unified-5h-status': 'rejected' }).limitKind, 'quota_5h');
  assert.equal(classify429({ 'anthropic-ratelimit-unified-7d-status': 'rejected' }).limitKind, 'quota_7d');
  assert.equal(classify429({}, { spentCodexWindows: ['5h'] }).limitKind, 'quota_5h');
});

test('classifier: anthropic-ratelimit-* headers without rejected are a throttle', () => {
  const c = classify429({
    'anthropic-ratelimit-unified-status': 'allowed',
    'anthropic-ratelimit-tokens-remaining': '0',
  }, { retryAfterPresent: false });
  assert.deepEqual(c, { kind: 'throttle', window: null, limitKind: 'throttle' });
  // A retry-after alone is a throttle too: it speaks about the account.
  assert.equal(classify429({}, { retryAfterPresent: true }).kind, 'throttle');
});

test('classifier: no rate-limit headers and no retry-after is request-scoped', () => {
  assert.deepEqual(classify429({}, { retryAfterPresent: false }),
    { kind: 'request_scoped', window: null, limitKind: 'request_scoped' });
  assert.equal(classify429(undefined).kind, 'request_scoped');
});

test('classifier: a rejected unified status with an unknown claim is not read as a shared quota', () => {
  // A family cap (Fable's 7d_oi) also says `rejected`; only the shared windows
  // named by the claim are the account-wide quota the table means.
  const c = classify429({
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-representative-claim': 'seven_day_opus',
  }, { retryAfterPresent: true });
  assert.equal(c.kind, 'throttle');
});

test('retry-after: parsed from the raw header only, never a default', () => {
  assert.equal(parseRetryAfterSeconds('30'), 30);
  assert.equal(parseRetryAfterSeconds(' 7 '), 7);
  assert.equal(parseRetryAfterSeconds(null), null);
  assert.equal(parseRetryAfterSeconds(undefined), null);
  assert.equal(parseRetryAfterSeconds(''), null);
  assert.equal(parseRetryAfterSeconds('soon'), null);
  assert.equal(parseRetryAfterSeconds('-1'), null, 'a negative wait is no wait, not a default');
  assert.equal(parseRetryAfterSeconds('0'), 0);
});

test('ladder: three throttles in a row wait 2, 4, 8 s; a success resets the next wait to 2 s', () => {
  const ladder = new BackoffLadder();
  const x = {};
  const waits = [1, 2, 3].map(() => ladder.onThrottle(x, { advance: true }).stepMs);
  assert.deepEqual(waits, [2000, 4000, 8000]);
  assert.equal(ladder.stepOf(x), 3);
  ladder.reset(x);
  assert.equal(ladder.stepOf(x), 0);
  assert.equal(ladder.onThrottle(x, { advance: true }).stepMs, 2000);
});

test('ladder: tops out at 60 s and stays there', () => {
  const ladder = new BackoffLadder();
  const x = {};
  let last = null;
  for (let i = 0; i < 9; i++) last = ladder.onThrottle(x, { advance: true });
  assert.deepEqual(last, { step: 6, stepMs: 60_000 });
});

test('ladder: a 429 on a request in flight when the pause began does not advance it', () => {
  const ladder = new BackoffLadder();
  const x = {};
  assert.deepEqual(ladder.onThrottle(x, { advance: true }), { step: 1, stepMs: 2000 });
  assert.deepEqual(ladder.onThrottle(x, { advance: false }), { step: 1, stepMs: 2000 });
  assert.deepEqual(ladder.onThrottle(x, { advance: false }), { step: 1, stepMs: 2000 });
  assert.equal(ladder.stepOf(x), 1, 'three concurrent throttles advance one step, not three');
});

test('ladder: a 429 on a request sent before the last move does not advance it, even after the pause lapsed', () => {
  const ladder = new BackoffLadder();
  const x = {};
  ladder.onThrottle(x, { advance: true, sentAt: 100, now: 150 });
  // Sent at 120, before the move at 150; its pause is over, so the hold check
  // reads "not in flight" (advance: true), but the send time still says it was.
  assert.deepEqual(ladder.onThrottle(x, { advance: true, sentAt: 120, now: 400 }), { step: 1, stepMs: 2000 });
  // Sent in the same ms as the move: not proven after it, so no advance.
  assert.deepEqual(ladder.onThrottle(x, { advance: true, sentAt: 150, now: 420 }), { step: 1, stepMs: 2000 });
  // Sent after the move: a real repeat, which advances.
  assert.deepEqual(ladder.onThrottle(x, { advance: true, sentAt: 200, now: 450 }), { step: 2, stepMs: 4000 });
});

test('ladder: an account with no step yet always takes the first one', () => {
  const ladder = new BackoffLadder();
  assert.deepEqual(ladder.onThrottle({}, { advance: false }), { step: 1, stepMs: 2000 });
});

test('ladder: state is per account', () => {
  const ladder = new BackoffLadder();
  const x = {}; const y = {};
  ladder.onThrottle(x, { advance: true });
  ladder.onThrottle(x, { advance: true });
  assert.equal(ladder.onThrottle(y, { advance: true }).stepMs, 2000);
  assert.equal(ladder.stepOf(x), 2);
});

test('ladder: steps can be scaled for tests without changing the shipped values', () => {
  const ladder = new BackoffLadder(LADDER_STEPS_MS.map(ms => ms / 1000));
  assert.equal(ladder.onThrottle({}, { advance: true }).stepMs, 2);
  assert.equal(new BackoffLadder().onThrottle({}, { advance: true }).stepMs, 2000);
});

test('wait: retry-after 30 with ladder step 4 waits 30 s', () => {
  assert.equal(throttleWaitMs(30, 4000), 30_000);
});

test('wait: the ladder step wins over a shorter retry-after, and stands in for a missing one', () => {
  assert.equal(throttleWaitMs(1, 8000), 8000);
  assert.equal(throttleWaitMs(null, 4000), 4000);
  assert.equal(throttleWaitMs(30, 4, 0.001), 30, 'a test time scale applies to retry-after as well');
});

test('pause: the account pause is clamped to upstream\'s 300 s retry-after ceiling; the wait itself is not', () => {
  assert.equal(THROTTLE_PAUSE_MAX_SECONDS, 300);
  assert.equal(throttleWaitMs(3600, 2000), 3_600_000, 'the decision still sees the whole retry-after');
  assert.equal(throttlePauseMs(3_600_000), 300_000);
  assert.equal(throttlePauseMs(30_000), 30_000);
  assert.equal(throttlePauseMs(36_000, 0.01), 3000, 'the clamp scales with the test time scale');
});

test('decision: a wait inside the budget and the absorb cap stays on the account', () => {
  assert.equal(decideThrottle({ waitMs: 4000, remainingMs: 100_000, absorbCapMs: 60_000, altAvailable: true }), 'retry_same');
});

test('decision: retry-after 90 with another account free detours at once', () => {
  assert.equal(decideThrottle({ waitMs: 90_000, remainingMs: 120_000, absorbCapMs: 60_000, altAvailable: true }), 'detour');
  assert.equal(decideThrottle({ waitMs: 30_000, remainingMs: 20_000, absorbCapMs: 60_000, altAvailable: true }), 'detour');
});

test('decision: with no other account, a wait that ends inside the budget is still waited on', () => {
  assert.equal(decideThrottle({ waitMs: 90_000, remainingMs: 120_000, absorbCapMs: 60_000, altAvailable: false }), 'retry_same');
});

test('decision: with no other account and no budget left for the wait, hold to the deadline then fail', () => {
  assert.equal(decideThrottle({ waitMs: 90_000, remainingMs: 30_000, absorbCapMs: 60_000, altAvailable: false }), 'hold_then_fail');
  assert.equal(decideThrottle({ waitMs: 1000, remainingMs: 0, absorbCapMs: 60_000, altAvailable: false }), 'hold_then_fail');
});
