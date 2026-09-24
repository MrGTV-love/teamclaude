import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { SessionTracker } from '../src/session-tracker.js';
import { createProxyServer } from '../src/server.js';

// U11 (KTD6): a detour never touches the pin, and the selector says why it
// chose. Only a new placement, a move the caller marks (a quota switch here;
// U12's R8 moves later) or a pin whose account can no longer serve writes the
// conversation's pin. Every attempt still records a visit: count, last-seen and
// the pin's age, which placement load and expiry routing read. With
// `affinity.enabled` off every attempt writes the pin, as upstream does.

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const HOUR = 3600_000;
const MODEL = 'claude-x';
const KEY = 'pin-write-session';
const account = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });
const tokenOf = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
const noRefresh = async () => { throw new Error('no refresh'); };

const ok = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); };
const THROTTLE = { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-tokens-remaining': '0' };
const QUOTA = { 'content-type': 'application/json', 'retry-after': '3000', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected' };
const refuse = (res, status, headers = { 'content-type': 'application/json' }, error = { type: 'rate_limit_error', message: 'Error' }) => {
  res.writeHead(status, headers);
  res.end(JSON.stringify({ type: 'error', error }));
};

const pinOf = (am, key = KEY) => am.sessionTracker.pinnedAccount(key, am._weeklyBucketFor(MODEL));
const visitsOf = (am, key = KEY) => am.sessionTracker.sessions.get(key)?.count ?? 0;

/**
 * @param {string[]} names
 * @param {(req: any, res: any, hit: {n: number, token: string}) => void} handler
 * @param {(s: {am: AccountManager, port: number, seen: string[], records: (n?: number) => Promise<any[]>}) => Promise<void>} fn
 * @param {object} [affinity]
 */
async function withStack(names, handler, fn, affinity = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-u11-'));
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
  const am = new AccountManager(names.map(account), 0.98, { refreshFn: noRefresh, distributeSessions: true });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upPort}`,
    affinity: { enabled: true, requestBudgetMs: 1200, backoffTimeScale: 0.01, requestLog: { path: logPath }, ...affinity },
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

async function post(port, key = KEY) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': key },
    body: JSON.stringify({ model: MODEL, messages: [] }),
  });
  await res.text();
  return res.status;
}

test('session tracker: a visit counts and ages the pin but never moves it; writePin moves it', () => {
  let now = 1000;
  const t = new SessionTracker({ now: () => now });
  t.touch('s', 0, 'b');
  assert.equal(t.sessions.get('s').count, 1);
  now = 2000;
  t.visit('s', 'b');
  const s = t.sessions.get('s');
  assert.equal(s.count, 2, 'the visit counts');
  assert.equal(s.lastSeen, 2000, 'the visit refreshes last-seen');
  assert.deepEqual(s.pins.get('b'), { idx: 0, at: 2000 }, 'the visit ages the pin in place, on its own account');
  t.visit('s', 'other');
  assert.equal(s.pins.has('other'), false, 'a visit never creates a pin');
  now = 3000;
  t.writePin('s', 1, 'b');
  assert.deepEqual(s.pins.get('b'), { idx: 1, at: 3000 });
  assert.equal(s.count, 3, 'writePin is not a visit');
  // Upstream's touch is visit plus write, unchanged.
  t.touch('s', 2, 'b');
  assert.equal(s.count, 4);
  assert.equal(s.pins.get('b').idx, 2);
});

test('KTD6: the selector reports new placement, pinned, and pin excluded through `selection`', () => {
  const am = new AccountManager(['a', 'b', 'c'].map(account), 0.98, { refreshFn: noRefresh, distributeSessions: true });
  /** @type {any} */
  let sel = {};
  const first = am.getActiveAccount(null, MODEL, null, KEY, undefined, sel);
  assert.equal(sel.reason, 'new_placement');
  am.recordSession(KEY, first.index, MODEL);

  sel = {};
  assert.equal(am.getActiveAccount(null, MODEL, null, KEY, undefined, sel).index, first.index);
  assert.equal(sel.reason, 'pinned');

  // This request already tried X (a quota 429 on it): the fallback is a pin
  // exclusion, not a new placement, and X can still serve other requests.
  sel = {};
  const fallback = am.getActiveAccount(new Set([first.index]), MODEL, null, KEY, undefined, sel);
  assert.notEqual(fallback.index, first.index);
  assert.equal(sel.reason, 'pin_excluded');
  assert.equal(sel.pinUnavailable, false);

  // X held for its quota reset: excluded, but not an account that cannot serve.
  am.markRateLimited(first.index, 60);
  sel = {};
  am.getActiveAccount(null, MODEL, null, KEY, undefined, sel);
  assert.equal(sel.reason, 'pin_excluded');
  assert.equal(sel.pinUnavailable, false);
  am.accounts[first.index].rateLimitedUntil = null;
  am.accounts[first.index].status = 'active';

  // X disabled: the pinned account can no longer serve.
  am.setDisabled(first.index, true);
  sel = {};
  am.getActiveAccount(null, MODEL, null, KEY, undefined, sel);
  assert.equal(sel.reason, 'pin_excluded');
  assert.equal(sel.pinUnavailable, true);
});

test('a new conversation\'s first request writes a pin to the chosen account, with no switch reason', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res) => ok(res), async ({ am, port, seen, records }) => {
    assert.equal(pinOf(am), null);
    assert.equal(await post(port), 200);
    assert.equal(pinOf(am), ['t-a', 't-b'].indexOf(seen[0]));
    const [rec] = await records(1);
    assert.equal(rec.switchReason, null);
  });
});

// Each per-request move: X refuses the first attempt, Y serves it, and the
// pin stays on X with the detour's reason on the record.
const DETOURS = [
  ['a header-bearing 429 hop', 'detour_throttle', (res) => refuse(res, 429, { ...THROTTLE, 'retry-after': '90' })],
  ['a headerless 429 hop', 'detour_headerless', (res) => refuse(res, 429)],
  ['a 5xx hop', 'detour_5xx', (res) => refuse(res, 529, { 'content-type': 'application/json' }, { type: 'overloaded_error', message: 'Overloaded' })],
  ['an error-status retry', 'detour_error_status', (res) => refuse(res, 403, { 'content-type': 'application/json' }, { type: 'permission_error', message: 'Request not allowed' })],
  ['an entitlement retry', 'detour_entitlement', (res) => refuse(res, 403, { 'content-type': 'application/json' },
    { type: 'permission_error', message: 'denied', details: { error_code: 'oauth_not_allowed_for_organization' } })],
];

for (const [what, reason, refusal] of DETOURS) {
  test(`KTD6: ${what} serves the request elsewhere and leaves the pin on X (${reason})`, { timeout: 10000 }, async () => {
    await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' && hit.n === 0 ? refusal(res) : ok(res)), async ({ am, port, seen, records }) => {
      am.recordSession(KEY, 0, MODEL);
      const visits = visitsOf(am);
      assert.equal(await post(port), 200);
      assert.deepEqual(seen, ['t-a', 't-b']);
      assert.equal(pinOf(am), 0, 'the pin stays on X');
      assert.equal(visitsOf(am), visits + 2, 'both attempts are visits');
      const [rec] = await records(1);
      assert.equal(rec.switchReason, reason);
    });
  });
}

test('KTD6: an account in error at send is an error-status retry: the pin stays on X', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res) => ok(res), async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    // Selection admits X, then the token check before the send fails it: its
    // refresh token was already rejected, so ensureTokenFresh marks it errored.
    am.accounts[0]._deadRefreshToken = am.accounts[0].refreshToken;
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-b']);
    assert.equal(pinOf(am), 0);
    const [rec] = await records(1);
    assert.equal(rec.switchReason, 'detour_error_status');
  });
});

test('KTD6: a queue-timeout detour records a visit on Y, counts its stream there, and leaves the pin and its load on X', { timeout: 15000 }, async () => {
  /** @type {any} */
  let atDetour = null;
  let amRef = /** @type {AccountManager|null} */ (null);
  await withStack(['a', 'b'], (_req, res, hit) => {
    if (hit.token === 't-a') { setTimeout(() => ok(res), 700); return; }
    const am = /** @type {AccountManager} */ (amRef);
    atDetour = {
      streamsOnY: am.streamStatus(1)?.active,
      loadOnX: am.sessionTracker.activeCountFor(0),
      loadOnY: am.sessionTracker.activeCountFor(1),
      pin: pinOf(am),
    };
    ok(res);
  }, async ({ am, port, seen, records }) => {
    amRef = am;
    am.recordSession(KEY, 0, MODEL);
    const before = visitsOf(am);
    const first = post(port);
    await new Promise(r => setTimeout(r, 100));
    const second = post(port);
    assert.deepEqual(await Promise.all([first, second]), [200, 200]);
    assert.deepEqual(seen, ['t-a', 't-b']);
    assert.equal(atDetour.streamsOnY, 1, 'Y\'s stream count includes the detoured stream');
    assert.equal(atDetour.loadOnX, 1, 'the conversation\'s pin load stays on X');
    assert.equal(atDetour.loadOnY, 0, 'and adds none to Y');
    assert.equal(atDetour.pin, 0);
    assert.equal(pinOf(am), 0, 'the pin stays on X');
    assert.equal(visitsOf(am), before + 3, 'every attempt is a visit: X, X queued, Y');
    const recs = await records(2);
    assert.deepEqual(recs.map(r => r.switchReason).sort(), ['detour_queue_timeout', null].sort());
  }, { streamCap: 1, queueWaitMs: 150, requestBudgetMs: 4000 });
});

test('a quota 429 on X is a quota switch: the next attempt is marked a move and writes the pin (quota_threshold)', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? refuse(res, 429, QUOTA) : ok(res)), async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-a', 't-b']);
    assert.equal(pinOf(am), 1, 'the conversation follows the quota switch');
    const [rec] = await records(1);
    assert.equal(rec.switchReason, 'quota_threshold');
  });
});

test('X disabled: the next turn writes the pin on a new account (account_unavailable), and the turn after follows it', { timeout: 10000 }, async () => {
  await withStack(['a', 'b', 'c'], (_req, res) => ok(res), async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    am.setDisabled(0, true);
    assert.equal(await post(port), 200);
    const moved = ['t-a', 't-b', 't-c'].indexOf(seen[0]);
    assert.notEqual(moved, 0);
    assert.equal(pinOf(am), moved, 'the pin is written on the new account');
    // X comes back: the conversation stays where it moved.
    am.setDisabled(0, false);
    assert.equal(await post(port), 200);
    assert.equal(seen[1], seen[0], 'the turn after goes to the same new account');
    assert.equal(pinOf(am), moved);
    const recs = await records(2);
    assert.deepEqual(recs.map(r => r.switchReason), ['account_unavailable', null]);
  });
});

test('affinity off (KTD4): every attempt writes the pin as upstream does', { timeout: 10000 }, async () => {
  // A 5xx hop: upstream re-pins the conversation to the account that served it.
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' && hit.n === 0
    ? refuse(res, 529, { 'content-type': 'application/json' }, { type: 'overloaded_error', message: 'Overloaded' }) : ok(res)),
  async ({ am, port, seen }) => {
    am.recordSession(KEY, 0, MODEL);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-a', 't-b']);
    assert.equal(pinOf(am), 1);
  }, { enabled: false });
  // A 403 failover likewise.
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' && hit.n === 0
    ? refuse(res, 403, { 'content-type': 'application/json' }, { type: 'permission_error', message: 'Request not allowed' }) : ok(res)),
  async ({ am, port, seen }) => {
    am.recordSession(KEY, 0, MODEL);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-a', 't-b']);
    assert.equal(pinOf(am), 1);
  }, { enabled: false });
});

// KTD6 / R8: a quota switch moves the conversation only when the account that
// ran out is the conversation's OWN pinned account. A detour target running out
// is that one request's problem.
test('KTD6: a 5xx hop whose target hits quota leaves the pin on X', { timeout: 10000 }, async () => {
  await withStack(['a', 'b', 'c'], (_req, res, hit) => {
    if (hit.token === 't-a') return refuse(res, 529, { 'content-type': 'application/json' }, { type: 'overloaded_error', message: 'Overloaded' });
    if (hit.token === 't-b') return refuse(res, 429, QUOTA);
    return ok(res);
  }, async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-a', 't-b', 't-c']);
    assert.equal(pinOf(am), 0, 'the pin stays on healthy X');
    const [rec] = await records(1);
    assert.match(String(rec.switchReason), /^detour_/);
  });
});

test('KTD6: a headerless hop whose target hits quota leaves the pin on X', { timeout: 10000 }, async () => {
  await withStack(['a', 'b', 'c'], (_req, res, hit) => {
    if (hit.token === 't-a') return refuse(res, 429);
    if (hit.token === 't-b') return refuse(res, 429, QUOTA);
    return ok(res);
  }, async ({ am, port, seen, records }) => {
    am.recordSession(KEY, 0, MODEL);
    assert.equal(await post(port), 200);
    assert.deepEqual(seen, ['t-a', 't-b', 't-c']);
    assert.equal(pinOf(am), 0, 'the pin stays on healthy X');
    const [rec] = await records(1);
    assert.match(String(rec.switchReason), /^detour_/);
  });
});
