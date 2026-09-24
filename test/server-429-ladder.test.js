import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, resolveBackoffTimeScale, resolveRequestBudgetMs } from '../src/server.js';

// U4 with `affinity.enabled` on (KTD4): header-bearing throttles back off the
// same account on the ladder (R7, KTD11), inside one per-request budget (KTD8);
// headerless 429s hop once per account (R7); every outcome lands on the record
// (R12). Upstream's own 429 tests run with the flag off and are unchanged.
//
// Time is scaled so the suite stays fast: `affinity.backoffTimeScale` (a
// test-only key) multiplies the ladder steps and retry-after waits, and the
// budget is set in ms. At 0.01 the ladder is 20, 40, 80, 160, 320, 600 ms, a
// retry-after of 90 is 900 ms, and a 1200 ms budget stands for 120 s.

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const HOUR = 3600_000;
const account = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });
const tokenOf = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');

const SCALE = 0.01;
const BUDGET_MS = 1200;

// A throttle as Anthropic sends it: rate-limit headers, not rejected.
const THROTTLE = { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-tokens-remaining': '0' };
const throttle = (res, extra = {}) => {
  res.writeHead(429, { ...THROTTLE, ...extra });
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Rate limited' } }));
};
const headerless = (res) => {
  res.writeHead(429, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Error' } }));
};
const ok = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); };

/**
 * @param {string[]} names
 * @param {(req: any, res: any, hit: {n: number, token: string, at: number, model: string}) => void} handler
 * @param {(s: {am: AccountManager, port: number, seen: any[], records: () => Promise<any[]>}) => Promise<void>} fn
 * @param {object} [affinity]
 * @param {typeof createProxyServer} [createProxy] a freshly imported server's, to read env at load
 */
async function withStack(names, handler, fn, affinity = {}, createProxy = createProxyServer, amOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-u4-'));
  const logPath = join(dir, 'requests.jsonl');
  /** @type {any[]} */
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let model = '';
      try { model = JSON.parse(raw || '{}').model || ''; } catch { model = ''; }
      const hit = { n: seen.length, token: tokenOf(req), at: Date.now(), model };
      seen.push(hit);
      handler(req, res, hit);
    });
  });
  const upPort = await listen(upstream);
  const am = new AccountManager(names.map(account), 0.98, { refreshFn: async () => { throw new Error('no refresh'); }, ...amOpts });
  const proxy = createProxy(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upPort}`,
    affinity: { enabled: true, requestBudgetMs: BUDGET_MS, backoffTimeScale: SCALE, requestLog: { path: logPath }, ...affinity },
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

async function post(port, model = 'claude-x', path = '/v1/messages') {
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [] }),
  });
  const body = await res.text();
  return { status: res.status, body, retryAfter: res.headers.get('retry-after'), ms: Date.now() - t0 };
}

test('config: the budget and time scale read through resolvers, with KTD8 defaults', () => {
  assert.equal(resolveRequestBudgetMs({}), 120_000);
  assert.equal(resolveRequestBudgetMs({ affinity: { requestBudgetMs: '5000' } }), 5000);
  assert.equal(resolveRequestBudgetMs({ affinity: { requestBudgetMs: -1 } }), 120_000);
  assert.equal(resolveBackoffTimeScale({}), 1);
  assert.equal(resolveBackoffTimeScale({ affinity: { backoffTimeScale: 0.01 } }), 0.01);
  assert.equal(resolveBackoffTimeScale({ affinity: { backoffTimeScale: 0 } }), 1);
});

test('AE5: throttle, throttle, 200 retries the same account twice with growing gaps, one record', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit) => (hit.n < 2 ? throttle(res) : ok(res)), async ({ port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-a', 't-a']);
    // Scale 0.1 here, so the gaps (200 ms, 400 ms) stand well clear of noise.
    const gap1 = seen[1].at - seen[0].at;
    const gap2 = seen[2].at - seen[1].at;
    assert.ok(gap1 >= 190, `first wait is the 2 s step (200 ms scaled), got ${gap1}`);
    assert.ok(gap2 >= 390, `second wait is the 4 s step (400 ms scaled), got ${gap2}`);
    assert.ok(gap2 > gap1, `gaps grow: ${gap1} then ${gap2}`);
    const recs = await records(1);
    assert.equal(recs.length, 1, 'one record per client request, never per retry');
    assert.equal(recs[0].limitKind, 'throttle');
    assert.equal(recs[0].backoffStep, 2);
    assert.equal(recs[0].retryCount, 2);
    assert.equal(recs[0].hopCount, 0);
    assert.equal(recs[0].count429ByKind.throttle, 2);
    assert.equal(recs[0].status, 200);
  }, { backoffTimeScale: 0.1, requestBudgetMs: 12_000 });
});

test('a success resets the account ladder: the next throttle starts at the first step again', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit) => ([0, 1, 3].includes(hit.n) ? throttle(res) : ok(res)), async ({ port, seen, records }) => {
    assert.equal((await post(port)).status, 200);
    assert.equal((await post(port)).status, 200);
    assert.equal(seen.length, 5);
    const recs = await records(2);
    assert.deepEqual(recs.map(r => r.backoffStep), [2, 1]);
  });
});

test('five throttles then a 200 succeed within the budget, past upstream\'s account-count retry cap (KTD8)', { timeout: 10000 }, async () => {
  await withStack(['a', 'b', 'c', 'd'], (_req, res, hit) => (hit.n < 5 ? throttle(res) : ok(res)), async ({ port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.equal(seen.length, 6, 'five ladder retries: more than upstream\'s cap of 4 accounts');
    assert.equal(new Set(seen.map(h => h.token)).size, 1, 'every retry stayed on the same account');
    const [rec] = await records(1);
    assert.equal(rec.backoffStep, 5);
    assert.equal(rec.retryCount, 5);
    assert.equal(rec.hopCount, 0);
  });
});

test('during a throttle pause a second request waits on the pause; no ladder sleep runs beside it', { timeout: 10000 }, async () => {
  // Scale 0.1: the first step is 200 ms, long enough to measure against.
  let pausedAt = 0;
  await withStack(['a'], (_req, res, hit) => {
    if (hit.n === 0) { pausedAt = Date.now(); throttle(res); return; }
    ok(res);
  }, async ({ port, seen }) => {
    const first = post(port, 'm1');
    while (!pausedAt) await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 50));
    const second = post(port, 'm2');
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(seen.length, 3);
    const retry1 = seen.find(h => h.n > 0 && h.model === 'm1');
    const send2 = seen.find(h => h.model === 'm2');
    assert.ok(send2.at - pausedAt >= 180, `the second request waited on the pause (${send2.at - pausedAt} ms)`);
    assert.ok(retry1.at - pausedAt >= 180, `the retry waited out the pause (${retry1.at - pausedAt} ms)`);
    assert.ok(retry1.at - pausedAt < 380, `one wait, not the pause plus a second sleep (${retry1.at - pausedAt} ms)`);
  }, { backoffTimeScale: 0.1, requestBudgetMs: 12_000 });
});

test('three requests in flight on one account all throttled at once advance the ladder one step, not three', { timeout: 10000 }, async () => {
  /** @type {any[]} */
  const parked = [];
  await withStack(['a'], (_req, res, hit) => {
    if (hit.n < 3) {
      parked.push(res);
      // A few ms after the last send, so every send is strictly before the
      // pause the first 429 starts (clocks tick in whole ms).
      if (parked.length === 3) setTimeout(() => { for (const p of parked) throttle(p); }, 5);
      return;
    }
    ok(res);
  }, async ({ port, records }) => {
    const rs = await Promise.all([post(port, 'm1'), post(port, 'm2'), post(port, 'm3')]);
    assert.deepEqual(rs.map(r => r.status), [200, 200, 200]);
    const recs = await records(3);
    assert.equal(recs.length, 3);
    assert.deepEqual(recs.map(r => r.backoffStep), [1, 1, 1]);
    assert.equal(recs.reduce((s, r) => s + r.count429InflightAtPause, 0), 2,
      'the two 429s on requests already in flight when the pause began are counted apart');
  // Scale 0.1: a 200 ms first pause outlives the skew between the three 429s
  // being handled, which at 0.01 (20 ms) a loaded machine can exceed.
  }, { backoffTimeScale: 0.1, requestBudgetMs: 12_000 });
});

test('a throttle with retry-after 90 while another account has headroom detours at once', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? throttle(res, { 'retry-after': '90' }) : ok(res)), async ({ port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-b']);
    assert.ok(r.ms < 600, `detoured at once, not after the 90 s (900 ms scaled) wait: ${r.ms} ms`);
    const [rec] = await records(1);
    assert.equal(rec.hopCount, 1);
    assert.equal(rec.limitKind, 'throttle');
    assert.equal(rec.backoffStep, 1);
    assert.equal(rec.retryCount, 1);
  });
});

test('a throttle with retry-after 90 and no other account holds within the budget, then returns the 429', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res) => throttle(res, { 'retry-after': '90' }), async ({ port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.ok(r.ms >= BUDGET_MS - 50, `held to the deadline: ${r.ms} ms`);
    assert.ok(r.ms < BUDGET_MS + 500, `never past the budget: ${r.ms} ms`);
    assert.equal(r.retryAfter, '90', 'upstream\'s own retry-after, nothing invented');
    assert.equal(seen.length, 2, 'the one 90 s wait that fit the budget, then the hold');
    const [rec] = await records(1);
    assert.equal(rec.status, 429);
    assert.equal(rec.limitKind, 'throttle');
    assert.equal(rec.backoffStep, 2);
  });
});

test('a throttle with no retry-after and no other account returns the 429 without an invented retry-after', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res) => throttle(res), async ({ port, seen }) => {
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.equal(r.retryAfter, null, 'no retry-after: upstream sent none');
    // 20+40+80+160+320 ms fit the 1200 ms budget; the 600 ms step does not.
    assert.equal(seen.length, 6);
    assert.ok(r.ms < BUDGET_MS + 500, `bounded by the budget: ${r.ms} ms`);
  });
});

test('AE8: a headerless 429 on X retries once on Y and succeeds; one hop, request-scoped kind', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? headerless(res) : ok(res)), async ({ am, port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-b']);
    assert.equal(am.isPaused(0), false, 'a headerless 429 pauses nothing');
    const [rec] = await records(1);
    assert.equal(rec.hopCount, 1);
    assert.equal(rec.limitKind, 'request_scoped');
    assert.equal(rec.backoffStep, 0);
    assert.equal(rec.retryCount, 1);
  });
});

test('a headerless 429 on every account hops at most once per account, then returns the 429', { timeout: 10000 }, async () => {
  await withStack(['a', 'b', 'c'], (_req, res) => headerless(res), async ({ port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.equal(r.retryAfter, null);
    assert.equal(seen.length, 3);
    assert.equal(new Set(seen.map(h => h.token)).size, 3, 'each account tried once');
    const [rec] = await records(1);
    assert.equal(rec.hopCount, 2);
    assert.equal(rec.limitKind, 'request_scoped');
    assert.equal(rec.count429ByKind.request_scoped, 3);
  });
});

test('a rejected unified status with a five_hour claim is a quota switch: rotates, recorded as quota_5h', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => {
    if (hit.token === 't-a') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3000',
        'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour' });
      res.end('{"type":"error","error":{"type":"rate_limit_error"}}');
      return;
    }
    ok(res);
  }, async ({ am, port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-b']);
    assert.equal(am.accounts[0].status, 'throttled', 'the spent account is held until its reset');
    const [rec] = await records(1);
    assert.equal(rec.limitKind, 'quota_5h');
    assert.equal(rec.backoffStep, 0);
  });
});

test('a throttle with retry-after 3600 pauses the account no longer than upstream\'s 300 s clamp, and detours', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? throttle(res, { 'retry-after': '3600' }) : ok(res)), async ({ am, port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-b'], 'the uncapped wait still sends the request elsewhere');
    const pauseLeft = (am.accounts[0].pausedUntil ?? 0) - Date.now();
    // 300 s scaled by 0.01 is 3000 ms; the uncapped 3600 s would be 36000 ms.
    assert.ok(pauseLeft <= 300_000 * SCALE, `account pause clamped: ${pauseLeft} ms left`);
    const [rec] = await records(1);
    assert.equal(rec.hopCount, 1);
  });
});

test('a throttle with retry-after 3600 and no other account holds then fails, relaying upstream\'s retry-after clamped to 300 s as upstream does', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res) => throttle(res, { 'retry-after': '3600' }), async ({ port, seen }) => {
    const r = await post(port);
    assert.equal(r.status, 429);
    const secs = Number(r.retryAfter);
    // Clamped to upstream's 300 s ceiling, less the time already held.
    assert.ok(secs >= 290 && secs <= 300, `retry-after ${r.retryAfter}`);
    assert.equal(seen.length, 1, 'the uncapped wait does not fit the budget: no same-account retry');
  });
});

test('the absorb cap honors TEAMCLAUDE_RATE_LIMIT_ABSORB_MAX_SECONDS: a step past it detours', { timeout: 10000 }, async () => {
  const prev = process.env.TEAMCLAUDE_RATE_LIMIT_ABSORB_MAX_SECONDS;
  process.env.TEAMCLAUDE_RATE_LIMIT_ABSORB_MAX_SECONDS = '1';
  /** @type {any} */
  let fresh;
  try {
    // A fresh module instance, so the constant is read with the env set.
    fresh = await import(`../src/server.js?absorb=${Date.now()}`);
  } finally {
    if (prev == null) delete process.env.TEAMCLAUDE_RATE_LIMIT_ABSORB_MAX_SECONDS;
    else process.env.TEAMCLAUDE_RATE_LIMIT_ABSORB_MAX_SECONDS = prev;
  }
  // Cap 1 s scaled by 0.01 is 10 ms; the first step (2 s) is 20 ms, past it.
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? throttle(res) : ok(res)), async ({ port, seen }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-b']);
  }, {}, fresh.createProxyServer);
});

test('a /tc-acct pinned request never leaves its account: a headerless 429 goes back, no hop', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? headerless(res) : ok(res)), async ({ port, seen }) => {
    const r = await post(port, 'claude-x', '/tc-acct/a/v1/messages');
    assert.equal(r.status, 429);
    assert.deepEqual(seen.map(h => h.token), ['t-a']);
  });
});

test('a /tc-acct pinned request never leaves its account: a throttle waits or holds, no detour', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? throttle(res, { 'retry-after': '90' }) : ok(res)), async ({ port, seen }) => {
    const r = await post(port, 'claude-x', '/tc-acct/a/v1/messages');
    assert.equal(r.status, 429);
    assert.ok(seen.length >= 1);
    assert.ok(seen.every(h => h.token === 't-a'), `stayed on the pin: ${seen.map(h => h.token).join(',')}`);
  });
});

test('the record keeps the highest ladder step: a throttle then a headerless 429 on the detour target', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit) => (hit.token === 't-a' ? throttle(res, { 'retry-after': '90' }) : headerless(res)), async ({ port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-b']);
    const [rec] = await records(1);
    assert.equal(rec.backoffStep, 1, 'the headerless hop does not erase the step the request reached');
  });
});

// The decision table's quota row: the account is held until its reset, as
// upstream holds a general rejection (up to 3600 s), and with nowhere to rotate
// the client is told that real hold, not the 300 s throttle clamp.
test('a quota 429 with no other account holds the account until its reset and tells the client so', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3000',
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour' });
    res.end('{"type":"error","error":{"type":"rate_limit_error"}}');
  }, async ({ am, port }) => {
    const r = await post(port);
    assert.equal(r.status, 429);
    const secs = Number(r.retryAfter);
    assert.ok(secs >= 2990 && secs <= 3000, `retry-after ${r.retryAfter}`);
    assert.equal(am.accounts[0].status, 'throttled');
  });
});

// Reached when the request's retries are already spent (here a 401 re-auth
// took the only one): the quota row still holds the account until its reset,
// so the next request does not pay another refusal, and the client is told so.
test('a quota 429 after the retries are spent still holds the account until its reset', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit) => {
    if (hit.n === 0) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); return; }
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3000',
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour' });
    res.end('{"type":"error","error":{"type":"rate_limit_error"}}');
  }, async ({ am, port, seen }) => {
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.equal(seen.length, 2, 'the 401 re-auth, then the quota 429');
    assert.equal(am.accounts[0].status, 'throttled', 'held until its reset');
    const secs = Number(r.retryAfter);
    assert.ok(secs >= 2990 && secs <= 3000, `retry-after ${r.retryAfter}`);
  }, {}, createProxyServer, {
    refreshFn: async () => ({ accessToken: 't-a', refreshToken: 'r', expiresAt: Date.now() + HOUR }),
  });
});
