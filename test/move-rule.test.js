import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { SessionTracker } from '../src/session-tracker.js';
import { createProxyServer } from '../src/server.js';

// U12 (R8, R13, KTD11): a conversation moves only on a move signal about its
// OWN pinned account. Hard signals move it on its next turn — the blocked
// threshold (>= 3 throttled attempts spread over >= 60 s, all 429s, or a pause
// standing > 60 s since the first pause in the current run of 429s) and the
// quota switch threshold. The soft signal — 3 headerless 429s in 60 s that each
// then succeeded on another account — moves it only once it has been idle past
// its cache TTL (1 h main thread, 5 min with `x-claude-code-agent-id`). Each
// move writes the pin with its reason (U11).

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const HOUR = 3600_000;
const MIN = 60_000;
const MODEL = 'claude-x';
const KEY = 'move-rule-session';
const account = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });
const tokenOf = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
const noRefresh = async () => { throw new Error('no refresh'); };

const ok = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); };
const THROTTLE = { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-tokens-remaining': '0' };
const refuse = (res, status, headers = { 'content-type': 'application/json' }) => {
  res.writeHead(status, headers);
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Error' } }));
};

/** @param {string[]} names @param {object} [opts] */
const manager = (names, opts = {}) => new AccountManager(names.map(account), 0.98,
  { refreshFn: noRefresh, distributeSessions: true, affinity: { enabled: true }, ...opts });
const pinOf = (am, key = KEY) => am.sessionTracker.pinnedAccount(key, am._weeklyBucketFor(MODEL));
/** @param {AccountManager} am @param {object} [input] */
const select = (am, input = {}) => {
  /** @type {any} */
  const sel = { ...input };
  const acc = am.getActiveAccount(null, MODEL, null, KEY, undefined, sel);
  return { index: acc?.index, sel };
};

// ── Hard signal: the blocked threshold ──────────────────────────────────────

test('AE6: three throttled attempts on X spread over 60 s move the conversation to the healthiest other account (blocked_threshold)', () => {
  const am = manager(['a', 'b', 'c']);
  am.recordSession(KEY, 0, MODEL);
  // b is inside its own pause: not the healthiest other account.
  am.pauseAccount(1, 30);
  const now = Date.now();
  am.noteThrottle(0, now - 61_000);
  am.noteThrottle(0, now - 30_000);
  am.noteThrottle(0, now);
  assert.equal(am.isBlocked(0), true);
  const { index, sel } = select(am);
  assert.equal(index, 2, 'moves to the healthiest other account');
  assert.equal(sel.reason, 'pin_move');
  assert.equal(sel.moveReason, 'blocked_threshold');
});

test('one throttled attempt on X does not count as blocked; nor do three inside 60 s', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  am.noteThrottle(0);
  assert.equal(am.isBlocked(0), false);
  let { index, sel } = select(am);
  assert.equal(index, 0);
  assert.equal(sel.reason, 'pinned');
  const now = Date.now();
  am.noteThrottle(0, now - 20_000);
  am.noteThrottle(0, now - 10_000);
  assert.equal(am.isBlocked(0), false, 'three attempts spread over 20 s only');
  ({ index, sel } = select(am));
  assert.equal(index, 0);
  assert.equal(sel.reason, 'pinned');
});

test('a success on X ends its run of 429s: the blocked threshold starts again', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteThrottle(0, now - 61_000);
  am.noteThrottle(0, now - 30_000);
  am.noteServed(0);
  am.noteThrottle(0, now);
  assert.equal(am.isBlocked(0), false);
  assert.equal(select(am).index, 0);
});

test('X paused continuously for 61 s since the first pause in its current run of 429s counts as blocked', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  // The pause began with the run's first 429 and has stood ever since.
  am.accounts[0].pausedSince = now - 61_000;
  am.noteThrottle(0, now - 61_000);
  am.accounts[0].pausedUntil = now + 30_000;
  assert.equal(am.isBlocked(0), true);
  const { index, sel } = select(am);
  assert.equal(index, 1);
  assert.equal(sel.moveReason, 'blocked_threshold');
});

test('KTD11: a pause that began after the run\'s first 429 is not a continuous pause, so it is not blocked', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteThrottle(0, now - 61_000);
  am.noteThrottle(0, now - 20_000);
  // A short ladder pause taken now: the account was not paused all along.
  am.pauseAccount(0, 4);
  assert.equal(am.isBlocked(0), false);
  assert.equal(select(am).index, 0);
});

test('KTD11: two 429s an hour apart and a 4 s pause now are not blocked; the old 429 is history', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteThrottle(0, now - HOUR);
  am.pauseAccount(0, 4);
  am.noteThrottle(0, now);
  assert.equal(am.isBlocked(0), false);
  assert.equal(am.blockedRun(0)?.count, 1, 'the 429 an hour ago started a run that has ended');
  assert.equal(select(am).index, 0);
});

test('KTD11: three 429s spread over hours do not count toward the blocked threshold', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteThrottle(0, now - 3 * HOUR);
  am.noteThrottle(0, now - 2 * HOUR);
  // The throttle path pauses on every 429, the last one included.
  am.pauseAccount(0, 4);
  am.noteThrottle(0, now);
  assert.equal(am.isBlocked(0), false);
  assert.equal(select(am).index, 0);
});

test('a success on X sent before its run\'s first 429 does not end the run; one sent after does', () => {
  const am = manager(['a', 'b']);
  const now = Date.now();
  am.noteThrottle(0, now - 10_000);
  am.noteServed(0, now - 20_000);
  assert.equal(am.blockedRun(0)?.count, 1, 'a burst sent before the 429 says nothing about the run');
  am.noteServed(0, now);
  assert.equal(am.blockedRun(0), null);
});

test('a pause standing only 30 s since the first pause of the run is not blocked', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteThrottle(0, now - 30_000);
  am.accounts[0].pausedUntil = now + 30_000;
  assert.equal(am.isBlocked(0), false);
  assert.equal(select(am).index, 0);
});

test('KTD6: a blocked account that is not the conversation\'s pin moves nothing', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteThrottle(1, now - 61_000);
  am.noteThrottle(1, now - 30_000);
  am.noteThrottle(1, now);
  const { index, sel } = select(am);
  assert.equal(index, 0);
  assert.equal(sel.reason, 'pinned');
});

test('affinity off (KTD4): the blocked threshold moves nothing', () => {
  const am = manager(['a', 'b'], { affinity: { enabled: false } });
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteThrottle(0, now - 61_000);
  am.noteThrottle(0, now - 30_000);
  am.noteThrottle(0, now);
  const { index, sel } = select(am);
  assert.equal(index, 0);
  assert.notEqual(sel.reason, 'pin_move');
});

// ── Hard signal: the quota switch threshold (R13) ───────────────────────────

test('AE7: X reaching the switch threshold moves the conversation at once with the quota reason', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  am.accounts[0].quota.unified5h = 0.99;
  am.accounts[0].quota.unified5hReset = Date.now() + HOUR;
  assert.equal(am.unavailableReason(am.accounts[0], MODEL), 'quota');
  const { index, sel } = select(am);
  assert.equal(index, 1);
  assert.equal(sel.reason, 'pin_move');
  assert.equal(sel.moveReason, 'quota_threshold');
});

test('R13: a quota hold on X (markRateLimited) moves the conversation with the quota reason', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  am.markRateLimited(0, 600);
  const { index, sel } = select(am);
  assert.equal(index, 1);
  assert.equal(sel.moveReason, 'quota_threshold');
});

test('R13: a quota move goes to a healthy account, not one inside its own pause or blocked', () => {
  const am = manager(['a', 'b', 'c', 'd']);
  am.recordSession(KEY, 0, MODEL);
  am.markRateLimited(0, 600);
  am.pauseAccount(1, 30);
  const now = Date.now();
  am.noteThrottle(2, now - 61_000);
  am.noteThrottle(2, now - 30_000);
  am.noteThrottle(2, now);
  assert.equal(am.isBlocked(2), true);
  const { index, sel } = select(am);
  assert.equal(index, 3);
  assert.equal(sel.moveReason, 'quota_threshold');
});

test('KTD6: a quota hold on another account moves nothing', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  am.markRateLimited(1, 600);
  const { index, sel } = select(am);
  assert.equal(index, 0);
  assert.equal(sel.reason, 'pinned');
});

test('a blocked pin with nowhere healthy to go stays put', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  for (const i of [0, 1]) {
    am.noteThrottle(i, now - 61_000);
    am.noteThrottle(i, now - 30_000);
    am.noteThrottle(i, now);
  }
  const { index, sel } = select(am);
  assert.equal(index, 0);
  assert.equal(sel.reason, 'pinned');
});

// ── Soft signal: headerless 429s ───────────────────────────────────────────

test('three headerless 429s on X, each then served elsewhere within 60 s, mark the pin for a soft move', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteHeaderlessRecovered(0, KEY, MODEL, now - 40_000);
  am.noteHeaderlessRecovered(0, KEY, MODEL, now - 20_000);
  assert.equal(am.hasSoftMove(KEY, MODEL), false, 'two is not three');
  am.noteHeaderlessRecovered(0, KEY, MODEL, now);
  assert.equal(am.hasSoftMove(KEY, MODEL), true);
});

test('three headerless 429s spread over more than 60 s do not mark the pin', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  const now = Date.now();
  am.noteHeaderlessRecovered(0, KEY, MODEL, now - 90_000);
  am.noteHeaderlessRecovered(0, KEY, MODEL, now - 30_000);
  am.noteHeaderlessRecovered(0, KEY, MODEL, now);
  assert.equal(am.hasSoftMove(KEY, MODEL), false);
});

test('KTD6: headerless 429s on a detour target do not mark the conversation', () => {
  const am = manager(['a', 'b', 'c']);
  am.recordSession(KEY, 0, MODEL);
  for (let i = 0; i < 3; i++) am.noteHeaderlessRecovered(1, KEY, MODEL);
  assert.equal(am.hasSoftMove(KEY, MODEL), false);
});

test('a soft move on a main-thread conversation seen 10 minutes ago does not move it; its next turn after 61 minutes idle does', () => {
  let now = Date.now();
  const tracker = new SessionTracker({ now: () => now });
  const am = manager(['a', 'b'], { sessionTracker: tracker });
  am.recordSession(KEY, 0, MODEL);
  for (let i = 0; i < 3; i++) am.noteHeaderlessRecovered(0, KEY, MODEL, Date.now());
  assert.equal(am.hasSoftMove(KEY, MODEL), true);

  now += 10 * MIN;
  am.beginSession(KEY);
  let { index, sel } = select(am);
  assert.equal(index, 0, 'inside the cache TTL: stays');
  assert.equal(sel.reason, 'pinned');
  am.recordSession(KEY, index, MODEL, { writePin: false });
  am.endSession(KEY);
  assert.equal(am.hasSoftMove(KEY, MODEL), true, 'the mark stands');

  now += 61 * MIN;
  am.beginSession(KEY);
  ({ index, sel } = select(am));
  assert.equal(index, 1, 'idle past the cache TTL: moves');
  assert.equal(sel.reason, 'pin_move');
  assert.equal(sel.moveReason, 'soft_headerless');
  am.recordSession(KEY, index, MODEL);
  am.endSession(KEY);
  assert.equal(am.hasSoftMove(KEY, MODEL), false, 'the move consumes the mark');
});

test('a soft mark outlives the tracker forgetting the idle conversation: its next turn is the soft move, off X', () => {
  let now = Date.now();
  const tracker = new SessionTracker({ now: () => now });
  const am = manager(['a', 'b'], { sessionTracker: tracker });
  am.recordSession(KEY, 0, MODEL);
  for (let i = 0; i < 3; i++) am.noteHeaderlessRecovered(0, KEY, MODEL, Date.now());
  now += 61 * MIN;
  // Another conversation's request (or a stats read) sweeps first: the idle
  // conversation is forgotten, its pin with it.
  am.beginSession('another-session');
  tracker.sweep(now);
  assert.equal(pinOf(am), null);
  am.beginSession(KEY);
  const { index, sel } = select(am);
  assert.equal(index, 1, 'not back onto the account the mark is about');
  assert.equal(sel.reason, 'pin_move');
  assert.equal(sel.moveReason, 'soft_headerless');
  assert.equal(am.hasSoftMove(KEY, MODEL), false, 'the move consumes the mark');
});

test('a soft move on an agent thread waits 5 minutes idle, not an hour', () => {
  let now = Date.now();
  const tracker = new SessionTracker({ now: () => now });
  const am = manager(['a', 'b'], { sessionTracker: tracker });
  am.recordSession(KEY, 0, MODEL);
  for (let i = 0; i < 3; i++) am.noteHeaderlessRecovered(0, KEY, MODEL, Date.now());
  now += 4 * MIN;
  assert.equal(select(am, { agentThread: true }).index, 0);
  now += 2 * MIN;
  const { index, sel } = select(am, { agentThread: true });
  assert.equal(index, 1);
  assert.equal(sel.moveReason, 'soft_headerless');
});

test('the soft wait keeps production defaults (KTD11)', () => {
  const am = manager(['a']);
  assert.deepEqual(am.moveRule, {
    blockedAttempts: 3, blockedSpreadMs: 60_000, blockedPauseMs: 60_000,
    headerlessCount: 3, headerlessWindowMs: 60_000,
    mainCacheTtlMs: HOUR, agentCacheTtlMs: 5 * MIN,
  });
});

// ── Server: signals are recorded and a move writes the pin with its reason ──

/**
 * @param {string[]} names
 * @param {(req: any, res: any, hit: {n: number, token: string}) => void} handler
 * @param {(s: {am: AccountManager, port: number, seen: string[], records: (n?: number) => Promise<any[]>}) => Promise<void>} fn
 */
async function withStack(names, handler, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-u12-'));
  const logPath = join(dir, 'requests.jsonl');
  /** @type {string[]} */
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const hit = { n: seen.length, token: tokenOf(req) };
      seen.push(hit.token);
      handler(req, res, hit);
    });
  });
  const upPort = await listen(upstream);
  const am = manager(names);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upPort}`,
    affinity: { enabled: true, requestBudgetMs: 1200, backoffTimeScale: 0.01, requestLog: { path: logPath } },
  });
  const port = await listen(proxy);
  const records = async (n = 1) => {
    const until = Date.now() + 3000;
    const read = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
    while (Date.now() < until && read().length < n) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 60));
    return read();
  };
  try { await fn({ am, port, seen, records }); } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
}

async function post(port, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': KEY, ...headers },
    body: JSON.stringify({ model: MODEL, messages: [] }),
  });
  await res.text();
  return res.status;
}

test('server: a blocked pinned account moves the next turn and writes the pin (blocked_threshold)', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res) => ok(res), async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    const now = Date.now();
    am.noteThrottle(0, now - 61_000);
    am.noteThrottle(0, now - 30_000);
    am.noteThrottle(0, now);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-b']);
    assert.equal(pinOf(am), 1, 'the pin is written on the new account');
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-b', 't-b'], 'the turn after follows it');
    const recs = await records(2);
    assert.deepEqual(recs.map(r => r.switchReason), ['blocked_threshold', null]);
  });
});

test('server: a header-bearing 429 on X counts toward its blocked run; a success on X ends the run', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' && hit.n === 0
    ? refuse(res, 429, { ...THROTTLE, 'retry-after': '90' }) : ok(res)), async ({ am, port, seen }) => {
    am.recordSession(KEY, 0, MODEL);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-a', 't-b']);
    assert.equal(am.blockedRun(0)?.count, 1, 'the throttle is recorded against X');
    assert.equal(pinOf(am), 0, 'one throttle is a detour, not a move');
    am.accounts[0].pausedUntil = 0;
    assert.equal(await post(port), 200);
    assert.equal(seen[2], 't-a');
    assert.equal(am.blockedRun(0), null, 'the success on X ended its run');
  });
});

test('server: X at the switch threshold after a turn moves the next turn (quota_threshold)', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => {
    if (hit.token === 't-a') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-5h-utilization': '0.99',
        'anthropic-ratelimit-unified-5h-reset': String(Math.floor((Date.now() + HOUR) / 1000)),
      });
      res.end('{"ok":true}');
      return;
    }
    ok(res);
  }, async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    assert.equal(await post(port), 200);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-a', 't-b']);
    assert.equal(pinOf(am), 1);
    const recs = await records(2);
    assert.deepEqual(recs.map(r => r.switchReason), [null, 'quota_threshold']);
  });
});

test('server: a quota switch sends the retry to a healthy account, not a paused one, and the pin follows (quota_threshold)', { timeout: 10000 }, async () => {
  const QUOTA = { 'content-type': 'application/json', 'retry-after': '3000', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected' };
  await withStack(['a', 'b', 'c'], (_req, res, hit) => (hit.token === 't-a' ? refuse(res, 429, QUOTA) : ok(res)),
    async ({ am, port, seen, records }) => {
      am.recordSession(KEY, 0, MODEL);
      am.pauseAccount(1, 30);
      assert.equal(await post(port), 200);
      assert.deepEqual(seen, ['t-a', 't-c']);
      assert.equal(pinOf(am), 2);
      const [rec] = await records(1);
      assert.equal(rec.switchReason, 'quota_threshold');
    });
});

test('server: a soft-marked conversation the tracker has since forgotten moves on its next turn (soft_headerless)', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res) => ok(res), async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    for (let i = 0; i < 3; i++) am.noteHeaderlessRecovered(0, KEY, MODEL);
    // What a sweep does to a conversation idle past the tracker's TTL.
    am.sessionTracker.sessions.delete(KEY);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-b']);
    assert.equal(pinOf(am), 1);
    const [rec] = await records(1);
    assert.equal(rec.switchReason, 'soft_headerless');
  });
});

test('server: three headerless 429s on X each served by another account mark a soft move; the pin stays on X', { timeout: 15000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? refuse(res, 429) : ok(res)), async ({ am, port }) => {
    am.recordSession(KEY, 0, MODEL);
    for (let i = 0; i < 3; i++) assert.equal(await post(port), 200);
    assert.equal(pinOf(am), 0, 'a soft signal never moves a busy conversation');
    assert.equal(am.hasSoftMove(KEY, MODEL), true);
  });
});

test('server: three headerless 429s that fail everywhere do not mark a soft move', { timeout: 15000 }, async () => {
  await withStack(['a', 'b'], (_req, res) => refuse(res, 429), async ({ am, port }) => {
    am.recordSession(KEY, 0, MODEL);
    for (let i = 0; i < 3; i++) assert.equal(await post(port), 429);
    assert.equal(am.hasSoftMove(KEY, MODEL), false);
    assert.equal(pinOf(am), 0);
  });
});

test('server: a scripted mixed run moves the pin only with the allowed reasons', { timeout: 20000 }, async () => {
  const QUOTA = { 'content-type': 'application/json', 'retry-after': '3000', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected' };
  let turn = 0;
  let quotaOn = '';
  await withStack(['a', 'b', 'c'], (_req, res, hit) => {
    if (turn === 1 && hit.token === 't-a') return refuse(res, 429);
    if (turn === 2 && hit.token === 't-a') return refuse(res, 429, { ...THROTTLE, 'retry-after': '90' });
    if (turn === 4 && hit.token === quotaOn) return refuse(res, 429, QUOTA);
    return ok(res);
  }, async ({ am, port, records }) => {
    am.recordSession(KEY, 0, MODEL);
    /** @type {number[]} */
    const pins = [];
    for (turn = 1; turn <= 5; turn++) {
      if (turn === 3) {
        // X has stayed blocked past the threshold by now.
        am.accounts[0].pausedUntil = 0;
        const now = Date.now();
        am.noteThrottle(0, now - 61_000);
        am.noteThrottle(0, now - 30_000);
      }
      // The conversation's own account runs out of quota.
      if (turn === 4) quotaOn = `t-${'abc'[pinOf(am)]}`;
      assert.equal(await post(port), 200);
      pins.push(pinOf(am));
    }
    const recs = await records(5);
    const reasons = recs.map(r => r.switchReason);
    const MOVES = new Set(['blocked_threshold', 'quota_threshold', 'account_unavailable', 'soft_headerless']);
    for (const r of reasons) assert.ok(r == null || /^detour_/.test(r) || MOVES.has(r), `unexpected reason ${r}`);
    // The pin changed exactly on the turns whose record names a move.
    let prev = 0;
    pins.forEach((pin, i) => {
      assert.equal(pin !== prev, MOVES.has(reasons[i]), `turn ${i + 1}: pin ${prev}->${pin}, reason ${reasons[i]}`);
      prev = pin;
    });
    assert.deepEqual(reasons.slice(0, 3), ['detour_headerless', 'detour_throttle', 'blocked_threshold']);
    assert.equal(reasons[3], 'quota_threshold');
  });
});

test('server: a soft-marked agent-thread conversation idle past 5 minutes moves (soft_headerless)', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res) => ok(res), async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    for (let i = 0; i < 3; i++) am.noteHeaderlessRecovered(0, KEY, MODEL);
    // Age the pin as if the conversation's last turn ended six minutes ago.
    const s = am.sessionTracker.sessions.get(KEY);
    s.pins.get(am._weeklyBucketFor(MODEL)).at -= 6 * MIN;
    assert.equal(await post(port, { 'x-claude-code-agent-id': 'agent-1' }), 200);
    assert.deepEqual(seen, ['t-b']);
    assert.equal(pinOf(am), 1);
    const [rec] = await records(1);
    assert.equal(rec.switchReason, 'soft_headerless');
  });
});
