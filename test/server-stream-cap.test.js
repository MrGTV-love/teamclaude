import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, resolveStreamCap, resolveQueueWaitMs } from '../src/server.js';

// U5 with `affinity.enabled` on (KTD4): a per-account stream cap counted from
// admission until the stream ends (R5, KTD5), a bounded queue wait and then a
// one-request detour that never touches the pin (R6, KTD6), and one retry
// helper that frees the slot before the next attempt (KTD15). Caps and waits
// are small here; the production defaults (KTD11) are asserted in
// test/stream-gate.test.js and by the resolvers below.

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const HOUR = 3600_000;
const account = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });
const tokenOf = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');

const THROTTLE = { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-tokens-remaining': '0' };
const throttle = (res) => {
  res.writeHead(429, THROTTLE);
  res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Rate limited' } }));
};
const json = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1}'); };

/**
 * An upstream stream that stays open for `ms`, counted per account token so a
 * test can read the most that were ever open at once.
 */
function makeStreams() {
  /** @type {Map<string, number>} */ const open = new Map();
  /** @type {Map<string, number>} */ const max = new Map();
  return {
    open, max,
    /** @param {any} res @param {string} token @param {number} ms @param {{reset?: boolean}} [opts] */
    serve(res, token, ms, { reset = false } = {}) {
      const n = (open.get(token) || 0) + 1;
      open.set(token, n);
      max.set(token, Math.max(max.get(token) || 0, n));
      let done = false;
      const finish = () => { if (!done) { done = true; open.set(token, (open.get(token) || 1) - 1); } };
      res.on('close', finish);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: ping\ndata: {"type":"ping"}\n\n');
      setTimeout(() => {
        if (reset) { res.socket?.destroy(); finish(); return; }
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        finish();
      }, ms).unref();
    },
  };
}

async function withStack(names, handler, fn, affinity = {}, amOpts = {}, extraConfig = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-u5-'));
  const logPath = join(dir, 'requests.jsonl');
  /** @type {any[]} */
  const seen = [];
  const streams = makeStreams();
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const hit = { n: seen.length, token: tokenOf(req), at: Date.now(), path: req.url };
      seen.push(hit);
      handler(req, res, hit, streams);
    });
  });
  const upPort = await listen(upstream);
  const am = new AccountManager(names.map(account), 0.98, { refreshFn: async () => { throw new Error('no refresh'); }, ...amOpts });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upPort}`,
    affinity: { enabled: true, requestBudgetMs: 4000, backoffTimeScale: 0.01, streamCap: 1, queueWaitMs: 2000, requestLog: { path: logPath }, ...affinity },
    ...extraConfig,
  });
  const port = await listen(proxy);
  const records = async (n = 1) => {
    const until = Date.now() + 3000;
    const read = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
    while (Date.now() < until && read().length < n) await delay(20);
    await delay(60);
    return read();
  };
  try { await fn({ am, port, seen, streams, records }); } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {number} port
 * @param {{ session?: string, path?: string, signal?: AbortSignal }} [opts]
 */
async function post(port, { session = 'sess-1', path = '/v1/messages', signal } = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-code-session-id': session },
      body: JSON.stringify({ model: 'claude-x', messages: [] }),
      signal,
    });
    const body = await res.text();
    return { status: res.status, body, ms: Date.now() - t0, end: Date.now() };
  } catch (err) {
    return { status: 0, body: String(err?.name || err), ms: Date.now() - t0, end: Date.now() };
  }
}

const active = (am, i) => am.streamStatus(i)?.active ?? 0;
const queued = (am, i) => am.streamStatus(i)?.queued ?? 0;
async function until(pred, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await delay(10); }
  return pred();
}
async function allZero(am) {
  await until(() => am.accounts.every((_a, i) => active(am, i) === 0));
  for (let i = 0; i < am.accounts.length; i++) {
    assert.equal(active(am, i), 0, `account ${am.accounts[i].name} holds no stream slot`);
    assert.equal(queued(am, i), 0, `account ${am.accounts[i].name} has nobody queued`);
  }
}

test('config: stream cap and queue wait read through resolvers, with KTD11 defaults', () => {
  assert.equal(resolveStreamCap({}), 3);
  assert.equal(resolveStreamCap({ affinity: { streamCap: '2' } }), 2);
  assert.equal(resolveStreamCap({ affinity: { streamCap: 0 } }), 3);
  assert.equal(resolveQueueWaitMs({}), 20_000);
  assert.equal(resolveQueueWaitMs({ affinity: { queueWaitMs: '500' } }), 500);
  assert.equal(resolveQueueWaitMs({ affinity: { queueWaitMs: -1 } }), 20_000);
});

// ---- the zero-after-every-path invariant (KTD5) ----

test('invariant: a normal stream leaves the stream count at 0', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 50), async ({ am, port }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    await allZero(am);
  });
});

test('invariant: a client abort mid-stream leaves the stream count at 0', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 3000), async ({ am, port }) => {
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 's' },
      body: '{"model":"claude-x","messages":[]}', signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    await reader.read();
    assert.equal(active(am, 0), 1, 'the running stream holds its slot');
    ac.abort();
    await allZero(am);
  });
});

test('invariant: an upstream reset mid-stream leaves the stream count at 0', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 50, { reset: true }), async ({ am, port }) => {
    await post(port);
    await allZero(am);
  });
});

test('invariant: a 429 then a retry leaves the stream count at 0', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => (hit.n === 0 ? throttle(res) : s.serve(res, hit.token, 30)), async ({ am, port, seen }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.equal(seen.length, 2);
    await allZero(am);
  });
});

test('invariant: a queue timeout (and its detour) leaves the stream count at 0', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit, s) => s.serve(res, hit.token, hit.n === 0 ? 500 : 30), async ({ am, port, seen }) => {
    const first = post(port, { session: 's1' });
    await until(() => active(am, 0) === 1);
    const second = await post(port, { session: 's2' });
    assert.equal(second.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-b'], 'the second request detoured after its queue wait');
    await first;
    await allZero(am);
  }, { queueWaitMs: 100 });
});

test('invariant: an abort while queued leaves the stream count at 0 and is never granted', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 400), async ({ am, port, seen }) => {
    const first = post(port, { session: 's1' });
    await until(() => active(am, 0) === 1);
    const ac = new AbortController();
    const second = post(port, { session: 's2', signal: ac.signal });
    assert.ok(await until(() => queued(am, 0) === 1), 'the second request queued');
    ac.abort();
    await second;
    assert.ok(await until(() => queued(am, 0) === 0), 'the aborted waiter left the queue');
    await first;
    await allZero(am);
    assert.equal(seen.length, 1, 'the aborted request never went upstream');
  });
});

// ---- KTD15: the slot is released before the retry, and admit comes after ----

test('with cap 1, a throttle 429 then a 200 on the same account does not wait on its own slot', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => (hit.n === 0 ? throttle(res) : s.serve(res, hit.token, 20)), async ({ am, port, seen, records }) => {
    const r = await post(port);
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-a']);
    assert.ok(r.ms < 1500, `the retry did not sit out the 2 s queue wait behind itself (${r.ms} ms)`);
    const [rec] = await records(1);
    assert.ok(rec.queueWaitMs < 1000, `queue wait ${rec.queueWaitMs} ms`);
    await allZero(am);
  });
});

test('a request waiting for a stream slot does not hold upstream inFlight', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 400), async ({ am, port }) => {
    const first = post(port, { session: 's1' });
    await until(() => active(am, 0) === 1);
    const second = post(port, { session: 's2' });
    assert.ok(await until(() => queued(am, 0) === 1));
    // The first stream's inFlight is released at its headers; the waiter has
    // not reached admit(), so once those headers are out inFlight reads 0 while
    // the waiter is still queued. A waiter that held inFlight would keep it at 1.
    // (Polled: under load the first stream's headers can land after the queue.)
    assert.ok(await until(() => am.accounts[0].inFlight === 0), `inFlight ${am.accounts[0].inFlight} with a waiter queued`);
    assert.equal(queued(am, 0), 1, 'the second request is still waiting');
    await Promise.all([first, second]);
    await allZero(am);
  });
});

// ---- AE4 both ways ----

test('AE4: with cap 1, a second turn of the same conversation waits and goes to X when the first ends', { timeout: 10000 }, async () => {
  await withStack(['x', 'y'], (_req, res, hit, s) => s.serve(res, hit.token, hit.n === 0 ? 300 : 20), async ({ am, port, seen, streams, records }) => {
    const first = post(port, { session: 'conv' });
    await until(() => seen.length === 1);
    const X = seen[0].token;
    const second = await post(port, { session: 'conv' });
    const firstDone = await first;
    assert.equal(second.status, 200);
    assert.deepEqual(seen.map(h => h.token), [X, X], 'the waiting turn stayed on X');
    assert.ok(seen[1].at >= firstDone.end - 50, 'it went upstream only after the first stream ended');
    assert.equal(streams.max.get(X), 1, 'never more than the cap in flight on X');
    const recs = await records(2);
    const waited = recs.map(r => r.queueWaitMs).sort((p, q) => q - p)[0];
    assert.ok(waited >= 150, `the queue wait is on the record (${waited} ms)`);
    await allZero(am);
  }, {}, { distributeSessions: true });
});

test('AE4: with cap 1 and a stream longer than the queue wait, the turn detours to Y and the next turn still goes to X', { timeout: 10000 }, async () => {
  await withStack(['x', 'y'], (_req, res, hit, s) => s.serve(res, hit.token, hit.n === 0 ? 600 : 20), async ({ am, port, seen }) => {
    const first = post(port, { session: 'conv' });
    await until(() => seen.length === 1);
    const X = seen[0].token;
    const second = await post(port, { session: 'conv' });
    assert.equal(second.status, 200);
    assert.notEqual(seen[1].token, X, 'the queued turn detoured');
    await first;
    const third = await post(port, { session: 'conv' });
    assert.equal(third.status, 200);
    assert.equal(seen[2].token, X, 'the detour did not move the conversation (KTD6)');
    await allZero(am);
  }, { queueWaitMs: 150 }, { distributeSessions: true });
});

// ---- unavailability, all-at-cap, pins, count_tokens ----

test('disabling X while a request waits on it re-routes that request at once', { timeout: 10000 }, async () => {
  await withStack(['x', 'y'], (_req, res, hit, s) => s.serve(res, hit.token, hit.n === 0 ? 1500 : 20), async ({ am, port, seen }) => {
    const first = post(port, { session: 's1' });
    await until(() => active(am, 0) === 1);
    const t0 = Date.now();
    const second = post(port, { session: 's2' });
    assert.ok(await until(() => queued(am, 0) === 1));
    am.setDisabled(0, true);
    const r = await second;
    assert.equal(r.status, 200);
    assert.equal(seen[1].token, 't-y');
    assert.ok(Date.now() - t0 < 1200, `re-routed at once, not after the 5 s queue wait (${Date.now() - t0} ms)`);
    await first;
    await allZero(am);
  }, { queueWaitMs: 5000, requestBudgetMs: 8000 });
});

test('every account at its cap: queue, detour, wait out the budget, then the all-blocked error; no account over its cap', { timeout: 15000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit, s) => s.serve(res, hit.token, 2000), async ({ am, port, seen, streams }) => {
    const r1 = post(port, { session: 's1' });
    await until(() => active(am, 0) === 1);
    const r2 = post(port, { session: 's2' });
    assert.ok(await until(() => active(am, 1) === 1, 3000), 'the second request detoured to b');
    const r3 = await post(port, { session: 's3' });
    assert.equal(r3.status, 429);
    assert.match(r3.body, /stream/i);
    assert.ok(r3.ms >= 500, `it used the budget (${r3.ms} ms)`);
    assert.ok(r3.ms < 1900, `and no more (${r3.ms} ms)`);
    assert.equal(seen.length, 2, 'the third request never went upstream');
    await Promise.all([r1, r2]);
    assert.equal(streams.max.get('t-a'), 1);
    assert.equal(streams.max.get('t-b'), 1);
    await allZero(am);
  }, { queueWaitMs: 150, requestBudgetMs: 700 });
});

test('a /tc-acct pinned request at its cap waits on its own account for the budget, then fails; no detour', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit, s) => s.serve(res, hit.token, 1500), async ({ am, port, seen }) => {
    const first = post(port, { path: '/tc-acct/a/v1/messages' });
    await until(() => active(am, 0) === 1);
    const r = await post(port, { path: '/tc-acct/a/v1/messages' });
    assert.equal(r.status, 429);
    assert.ok(r.ms >= 450, `waited past the queue wait, to the budget (${r.ms} ms)`);
    assert.deepEqual(seen.map(h => h.token), ['t-a']);
    await first;
    await allZero(am);
  }, { queueWaitMs: 100, requestBudgetMs: 500 });
});

test('count-tokens requests pass while X is at its cap, and go to the conversation\'s account', { timeout: 10000 }, async () => {
  await withStack(['x', 'y'], (req, res, hit, s) => (req.url.includes('count_tokens') ? json(res) : s.serve(res, hit.token, 800)), async ({ am, port, seen }) => {
    const first = post(port, { session: 'conv' });
    await until(() => seen.length === 1);
    const X = seen[0].token;
    const r = await post(port, { session: 'conv', path: '/v1/messages/count_tokens' });
    assert.equal(r.status, 200);
    assert.ok(r.ms < 500, `not queued behind the stream (${r.ms} ms)`);
    assert.equal(seen[1].token, X);
    await first;
    await allZero(am);
  }, {}, { distributeSessions: true });
});

// ---- the U4 deferrals: admit and the all-blocked hold draw on the deadline ----

test('admit()\'s pause wait stops at the request deadline', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 20), async ({ am, port, seen }) => {
    am.pauseAccount(0, 60);
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.ok(r.ms < 2500, `returned at the 500 ms budget, not the 60 s pause (${r.ms} ms)`);
    assert.equal(seen.length, 0);
    await allZero(am);
  }, { requestBudgetMs: 500 });
});

test('the all-blocked hold draws on the request deadline with affinity on', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 20), async ({ am, port, seen }) => {
    am.markRateLimited(0, 3600);
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.ok(r.ms >= 550, `held to the 600 ms deadline (${r.ms} ms)`);
    assert.ok(r.ms < 3000, `and no further (${r.ms} ms)`);
    assert.equal(seen.length, 0);
  }, { requestBudgetMs: 600 }, { throttleProbeFloorMs: HOUR });
});

test('the all-blocked hold is capped by holdSeconds when that is set', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 20), async ({ am, port }) => {
    am.markRateLimited(0, 3600);
    const r = await post(port);
    assert.equal(r.status, 429);
    assert.ok(r.ms >= 150, `held for holdSeconds (${r.ms} ms)`);
    assert.ok(r.ms < 1500, `not to the 5 s deadline (${r.ms} ms)`);
  }, { requestBudgetMs: 5000 }, { throttleProbeFloorMs: HOUR }, { holdSeconds: 0.2 });
});

// ---- flag off ----

test('with affinity.enabled off no cap applies: three streams run at once on one account', { timeout: 10000 }, async () => {
  await withStack(['a'], (_req, res, hit, s) => s.serve(res, hit.token, 300), async ({ am, port, streams }) => {
    const rs = await Promise.all([post(port, { session: 's1' }), post(port, { session: 's2' }), post(port, { session: 's3' })]);
    assert.deepEqual(rs.map(r => r.status), [200, 200, 200]);
    assert.equal(streams.max.get('t-a'), 3);
    assert.equal(am.streamStatus(0), null, 'no gate was ever made');
  }, { enabled: false });
});

test('a request never queues on an account that became unusable before it reached the gate', async () => {
  const { acquireStreamSlot } = await import('../src/server.js');
  const origLog = console.log;
  console.log = () => {};
  try {
    for (const spoil of [
      (a) => { a.disabled = true; },
      (a) => { a.status = 'error'; },
      (a) => { a.entitlementDeniedUntil = Date.now() + 60_000; },
    ]) {
      const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600e3 }], 0.98);
      const account = am.accounts[0];
      spoil(account);
      const ctx = { affinity: { streamCap: 1, queueWaitMs: 5000 }, deadlineAt: Date.now() + 5000, signal: new AbortController().signal, tried: new Set() };
      const t0 = Date.now();
      const got = await acquireStreamSlot(am, account, ctx);
      assert.equal(got.kind, 'unavailable');
      assert.ok(Date.now() - t0 < 1000, 'answered at once, not after the queue wait');
    }
  } finally {
    console.log = origLog;
  }
});

test('a pinned request queued on an account that is removed is refused; it never reaches the account that took its index', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit, s) => s.serve(res, hit.token, 800), async ({ am, port, seen }) => {
    const first = post(port, { path: '/tc-acct/a/v1/messages' });
    await until(() => active(am, 0) === 1);
    const second = post(port, { path: '/tc-acct/a/v1/messages' });
    assert.ok(await until(() => am.streamStatus(0)?.queued === 1), 'the second request is queued before the removal');
    am.removeAccount(0);
    const r = await second;
    assert.equal(r.status, 429);
    assert.match(r.body, /pinned/i);
    assert.deepEqual(seen.map(h => h.token), ['t-a'], 'b never received the pinned request');
    await first;
  }, { queueWaitMs: 2000, requestBudgetMs: 4000 });
});

test('a pinned request to a disabled account still reaches it, as upstream pins do', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit, s) => s.serve(res, hit.token, 20), async ({ am, port, seen }) => {
    am.setDisabled(0, true);
    const r = await post(port, { path: '/tc-acct/a/v1/messages' });
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a']);
    await allZero(am);
  });
});

test('a pinned request queued on an account that is then disabled keeps waiting and is served there', { timeout: 10000 }, async () => {
  await withStack(['a', 'b'], (_req, res, hit, s) => s.serve(res, hit.token, 400), async ({ am, port, seen }) => {
    const first = post(port, { path: '/tc-acct/a/v1/messages' });
    await until(() => active(am, 0) === 1);
    const second = post(port, { path: '/tc-acct/a/v1/messages' });
    assert.ok(await until(() => am.streamStatus(0)?.queued === 1), 'the second request is queued before the disable');
    am.setDisabled(0, true);
    const r = await second;
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map(h => h.token), ['t-a', 't-a']);
    await first;
    await allZero(am);
  }, { queueWaitMs: 2000, requestBudgetMs: 4000 });
});
