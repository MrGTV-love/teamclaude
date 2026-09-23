import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyRequestListener, inflightAtPauseFor, createProxyServer, resolveAffinityEnabled, resolveRequestLog } from '../src/server.js';
import { createRequestLogWriter } from '../src/request-record.js';
import { getConfigPath } from '../src/config.js';

// The headerless-429 retry would add a real delay to the request-scoped tests.
process.env.TEAMCLAUDE_HEADERLESS_429_RETRY_DELAY_MS = '0';

const TOKEN_A = 'sk-ant-oat-CANARYACCOUNTTOKENA-0123456789';
const TOKEN_B = 'sk-ant-oat-CANARYACCOUNTTOKENB-0123456789';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function account(name, token) {
  return { name, type: 'oauth', accessToken: token, refreshToken: 'r', expiresAt: Date.now() + 3600_000, accountUuid: `uuid-${name}` };
}

/**
 * A proxy in front of a fake upstream, logging records to a temp file.
 * @param {(req: any, res: any) => any} upstreamHandler
 * @param {{accounts?: any[], config?: object, hooks?: object, logPath?: string}} [opts]
 */
async function makeStack(upstreamHandler, { accounts = [account('a', TOKEN_A)], config = {}, hooks = {}, logPath } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-srv-'));
  const path = logPath ?? join(dir, 'requests.jsonl');
  const upstream = http.createServer(upstreamHandler);
  const upPort = await listen(upstream);
  const am = new AccountManager(accounts, 0.98);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upPort}`,
    ...config,
    affinity: { requestLog: { path }, ...(/** @type {any} */ (config).affinity || {}) },
  }, hooks);
  const port = await listen(proxy);
  return {
    dir, path, port, am,
    close() { proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function readRecords(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}

// The record is written in the listener's `finally`, which runs after the
// client already has its answer, so poll for it rather than race it.
async function waitForRecords(path, n, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (readRecords(path).length >= n) break;
    await new Promise(r => setTimeout(r, 20));
  }
  // A beat longer, so a stray second record would have landed too.
  await new Promise(r => setTimeout(r, 100));
  return readRecords(path);
}

const USAGE_START = { input_tokens: 50, cache_read_input_tokens: 900, cache_creation_input_tokens: 100, output_tokens: 1 };

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

function post(port, path, body, headers = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Redaction first (U2 execution note).
// ---------------------------------------------------------------------------

test('redaction canary: client credentials, metadata.user_id, prompt text, raw session key and account token never reach the log', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => sse(res, [
    { type: 'message_start', message: { usage: USAGE_START } },
    { type: 'message_delta', usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ]));
  try {
    const res = await post(s.port, '/v1/messages', {
      model: 'claude-x',
      stream: true,
      metadata: { user_id: 'CANARY-USER-ID-7731' },
      messages: [{ role: 'user', content: 'CANARY-PROMPT-SENTINEL-4412' }],
    }, {
      'x-api-key': 'CANARY-CLIENT-X-API-KEY-9921',
      authorization: 'Bearer sk-ant-CANARYCLIENTBEARER-5510',
      'x-claude-code-session-id': 'CANARY-RAW-SESSION-KEY-3301',
    });
    await res.text();
    assert.equal(res.status, 200);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    const raw = readFileSync(s.path, 'utf8');
    for (const canary of [
      'CANARY-CLIENT-X-API-KEY-9921', 'CANARYCLIENTBEARER', 'CANARY-USER-ID-7731',
      'CANARY-PROMPT-SENTINEL-4412', 'CANARY-RAW-SESSION-KEY-3301',
      'CANARYACCOUNTTOKENA', 'sk-ant-',
    ]) {
      assert.ok(!raw.includes(canary), `log leaked ${canary}`);
    }
    // The conversation key is present, but only as a truncated hash.
    assert.match(records[0].conversationKeyHash, /^[0-9a-f]{16}$/);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// R10 fields.
// ---------------------------------------------------------------------------

test('a streamed 200 writes one record with the four token counts and the served account', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => sse(res, [
    { type: 'message_start', message: { usage: USAGE_START } },
    { type: 'message_delta', usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ]));
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x', stream: true });
    await res.text();
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    const r = records[0];
    assert.equal(r.status, 200);
    assert.equal(r.account, 'a');
    assert.equal(r.accountUuid, 'uuid-a');
    assert.equal(r.cacheReadInputTokens, 900);
    assert.equal(r.cacheCreationInputTokens, 100);
    assert.equal(r.inputTokens, 50);
    assert.equal(r.outputTokens, 20);
    assert.equal(r.pathClass, 'messages');
    assert.equal(r.model, 'claude-x');
    assert.equal(r.hopCount, 0);
    assert.equal(r.retryCount, 0);
    assert.equal(r.clientAbort, false);
    assert.equal(typeof r.queueWaitMs, 'number');
    assert.equal(r.conversationKeyHash, null, 'no session header, so no key');
    assert.deepEqual(r.count429ByKind, { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 0 });
    assert.equal(r.count429InflightAtPause, 0);
    assert.equal(r.error, null);
  } finally {
    s.close();
  }
});

test('a buffered 200 writes the same fields', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', usage: { ...USAGE_START, output_tokens: 20 } }));
  });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    const r = records[0];
    assert.equal(r.status, 200);
    assert.equal(r.account, 'a');
    assert.equal(r.cacheReadInputTokens, 900);
    assert.equal(r.cacheCreationInputTokens, 100);
    assert.equal(r.inputTokens, 50);
    assert.equal(r.outputTokens, 20);
  } finally {
    s.close();
  }
});

test('a request that hops once writes ONE record with hopCount 1 and the throttle 429 counted', { timeout: 20000 }, async () => {
  const s = await makeStack((req, res) => {
    if (String(req.headers.authorization).includes('TOKENA')) {
      // A throttle: headers present, not rejected. Long retry-after so the
      // proxy hops to the idle sibling instead of absorbing it inline.
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '120',
        'anthropic-ratelimit-unified-status': 'allowed',
      });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', usage: { input_tokens: 5, output_tokens: 6 } }));
  }, { accounts: [account('a', TOKEN_A), account('b', TOKEN_B)] });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    assert.equal(res.status, 200);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1, 'one record per client request, never per hop');
    const r = records[0];
    assert.equal(r.hopCount, 1);
    assert.equal(r.attempts, 2);
    assert.equal(r.retryCount, 1);
    assert.equal(r.account, 'b');
    assert.equal(r.status, 200);
    assert.equal(r.count429ByKind.throttle, 1);
    assert.equal(r.limitKind, 'throttle');
    assert.equal(r.error, null, 'the request ended 200, so no error is written');
  } finally {
    s.close();
  }
});

test('a request-scoped 429 records its error type and never its message', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'secret words' } }));
  });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    assert.equal(res.status, 429);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    const r = records[0];
    assert.equal(r.status, 429);
    assert.equal(r.error.type, 'rate_limit_error');
    assert.equal(r.limitKind, 'request_scoped');
    assert.ok(r.count429ByKind.request_scoped >= 1);
    assert.ok(!readFileSync(s.path, 'utf8').includes('secret words'));
  } finally {
    s.close();
  }
});

test('a quota 429 is recorded by window kind (R12)', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': '3000',
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-7d-status': 'rejected',
      'request-id': 'req_hdr',
    });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'secret quota words' }, request_id: 'req_body_1' }));
  });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    assert.equal(res.status, 429);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    const r = records[0];
    assert.equal(r.count429ByKind.quota_7d, 1);
    assert.equal(r.limitKind, 'quota_7d');
    assert.equal(r.error.type, 'rate_limit_error');
    assert.equal(r.error.requestId, 'req_body_1');
    assert.ok(!readFileSync(s.path, 'utf8').includes('secret quota words'));
  } finally {
    s.close();
  }
});

test('a count_tokens request is recorded with its own path class', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 42 }));
  });
  try {
    const res = await post(s.port, '/v1/messages/count_tokens', { model: 'claude-x', messages: [] });
    await res.text();
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].pathClass, 'count_tokens');
  } finally {
    s.close();
  }
});

test('a client abort mid-stream writes a record marked as a client abort with the usage seen so far', { timeout: 20000 }, async () => {
  let upstreamRes = null;
  const s = await makeStack((_req, res) => {
    upstreamRes = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: USAGE_START } })}\n\n`);
    // ...and then nothing, until the client gives up.
  });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x', stream: true });
    const reader = res.body.getReader();
    await reader.read();   // the message_start chunk
    await reader.cancel().catch(() => {});   // the client walks away mid-stream
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    const r = records[0];
    assert.equal(r.clientAbort, true);
    assert.equal(r.status, 499);
    assert.equal(r.cacheReadInputTokens, 900);
    assert.equal(r.inputTokens, 50);
  } finally {
    upstreamRes?.destroy();
    s.close();
  }
});

// ---------------------------------------------------------------------------
// The three exits that skip the request `finally` (KTD13).
// ---------------------------------------------------------------------------

test('a blocked-model request writes exactly one record', { timeout: 20000 }, async () => {
  let hit = 0;
  const s = await makeStack((_req, res) => { hit++; res.writeHead(200); res.end('{}'); }, { config: { blockedModels: ['blocked-*'] } });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'blocked-model' });
    await res.text();
    assert.equal(res.status, 400);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 400);
    assert.equal(records[0].model, 'blocked-model');
    assert.equal(records[0].account, null);
    assert.equal(hit, 0);
  } finally {
    s.close();
  }
});

test('a body-too-large 413 writes exactly one record', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => { res.writeHead(200); res.end('{}'); }, { config: { proxy: { apiKey: 'k', maxBodyBytes: 64 } } });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x', pad: 'x'.repeat(500) }).catch(() => null);
    if (res) await res.text().catch(() => {});
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 413);
    assert.equal(records[0].pathClass, 'messages');
  } finally {
    s.close();
  }
});

test('a request that throws into the outer catch writes exactly one record', { timeout: 20000 }, async () => {
  const origError = console.error;
  console.error = () => {};   // the proxy reports the thrown hook; keep test output clean
  const s = await makeStack((_req, res) => { res.writeHead(200); res.end('{}'); }, {
    hooks: { onRequestStart() { throw new Error('hook exploded'); } },
  });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.ok(records[0].status === 502 || records[0].status === 499, `status ${records[0].status}`);
  } finally {
    console.error = origError;
    s.close();
  }
});

// ---------------------------------------------------------------------------
// Failure, mode and configuration.
// ---------------------------------------------------------------------------

test('an unwritable log: the request still succeeds and one warning is printed once', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-bad-'));
  const badPath = join(dir, 'a-directory');
  mkdirSync(badPath);
  const warnings = [];
  const origError = console.error;
  console.error = (...args) => { warnings.push(args.join(' ')); };
  const s = await makeStack((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }));
  }, { logPath: badPath });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
      await res.text();
      assert.equal(res.status, 200);
    }
    await new Promise(r => setTimeout(r, 150));
    assert.equal(warnings.filter(w => w.includes('Request log disabled')).length, 1);
  } finally {
    console.error = origError;
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with affinity.enabled off the record still appears and carries the baseline routing mode (KTD4, KTD12)', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }));
  }, { config: { affinity: { enabled: false } } });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].routingMode, 'baseline');
    assert.match(String(records[0].forkVersion), /affinity/);
  } finally {
    s.close();
  }
});

test('with affinity.enabled on the record carries the affinity routing mode', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }));
  }, { config: { affinity: { enabled: true } } });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    const records = await waitForRecords(s.path, 1);
    assert.equal(records[0].routingMode, 'affinity');
  } finally {
    s.close();
  }
});

test('resolveAffinityEnabled defaults off', () => {
  assert.equal(resolveAffinityEnabled({}), false);
  assert.equal(resolveAffinityEnabled({ affinity: {} }), false);
  assert.equal(resolveAffinityEnabled({ affinity: { enabled: 'yes' } }), false);
  assert.equal(resolveAffinityEnabled({ affinity: { enabled: true } }), true);
});

test('resolveRequestLog: on by default beside the config file, 50 MiB, keep 5', () => {
  const r = resolveRequestLog({}, { underTestRunner: false });
  assert.equal(r.enabled, true);
  assert.equal(r.path, join(dirname(getConfigPath()), 'teamclaude-requests.jsonl'));
  assert.equal(r.maxBytes, 50 * 1024 * 1024);
  assert.equal(r.keep, 5);
  // Independent of affinity.enabled (KTD12).
  assert.equal(resolveRequestLog({ affinity: { enabled: false } }, { underTestRunner: false }).enabled, true);
});

test('resolveRequestLog: false disables it; overrides are read; junk falls back', () => {
  assert.equal(resolveRequestLog({ affinity: { requestLog: false } }, { underTestRunner: false }).enabled, false);
  assert.equal(resolveRequestLog({ affinity: { requestLog: { enabled: false } } }, { underTestRunner: false }).enabled, false);
  const r = resolveRequestLog({ affinity: { requestLog: { path: '/tmp/x.jsonl', maxBytes: '1024', keep: 2 } } }, { underTestRunner: false });
  assert.deepEqual(r, { enabled: true, path: '/tmp/x.jsonl', maxBytes: 1024, keep: 2 });
  const junk = resolveRequestLog({ affinity: { requestLog: { maxBytes: -5, keep: 'many' } } }, { underTestRunner: false });
  assert.equal(junk.maxBytes, 50 * 1024 * 1024);
  assert.equal(junk.keep, 5);
});

test('resolveRequestLog: under the test runner the default path is not used, an explicit one is', () => {
  assert.equal(resolveRequestLog({}, { underTestRunner: true }).enabled, false);
  assert.equal(resolveRequestLog({ affinity: { requestLog: { path: '/tmp/y.jsonl' } } }, { underTestRunner: true }).enabled, true);
});

// ---------------------------------------------------------------------------
// count429InflightAtPause: a 429 that hits a request sent before the account's
// hold began — a throttle pause (pauseAccount) or a quota hold (markRateLimited).
// ---------------------------------------------------------------------------

test('isHeld: true inside a throttle pause or an unexpired quota hold, false otherwise', () => {
  const origLog = console.log;
  console.log = () => {};
  try {
    const am = new AccountManager([account('a', TOKEN_A), account('b', TOKEN_B)], 0.98);
    assert.equal(am.isHeld(0), false);
    am.pauseAccount(0, 30);
    assert.equal(am.isHeld(0), true, 'a throttle pause is a hold');
    am.markRateLimited(1, 30);
    assert.equal(am.isPaused(1), false, 'a quota hold sets no pause');
    assert.equal(am.isHeld(1), true, 'a quota hold is a hold');
    assert.equal(am.isHeld(1, Date.now() + 31_000), false, 'an expired quota hold is not');
    am.clearRateLimited(1);
    assert.equal(am.isHeld(1), false, 'a cleared quota hold is not');
    assert.equal(am.isHeld(7), false, 'an unknown index is not');
  } finally {
    console.log = origLog;
  }
});

test('holdStartedAt: earliest start among active holds; extending a hold keeps its start', () => {
  const origLog = console.log;
  console.log = () => {};
  try {
    const am = new AccountManager([account('a', TOKEN_A)], 0.98);
    assert.equal(am.holdStartedAt(0), null, 'no hold, no start');
    const t0 = Date.now();
    am.pauseAccount(0, 30);
    const s1 = am.holdStartedAt(0);
    assert.ok(s1 >= t0 && s1 <= Date.now());
    am.pauseAccount(0, 60);
    assert.equal(am.holdStartedAt(0), s1, 'extending the pause is the same hold');
    // An expired pause followed by a new one is a new hold with a new start.
    am.accounts[0].pausedUntil = Date.now() - 1;
    am.pauseAccount(0, 30);
    assert.ok(am.holdStartedAt(0) >= s1);
    am.accounts[0].pausedSince = s1 - 5000;
    am.markRateLimited(0, 30);
    assert.equal(am.holdStartedAt(0), s1 - 5000, 'earliest of two active holds');
    am.accounts[0].pausedUntil = Date.now() - 1;
    const q1 = am.holdStartedAt(0);
    am.markRateLimited(0, 60);
    assert.equal(am.holdStartedAt(0), q1, 're-arming a quota hold keeps its start');
  } finally {
    console.log = origLog;
  }
});

test('a 429 on a request sent under an earlier hold that lapsed counts as in-flight when a new hold began', () => {
  // Unit form of the send/arrival rule used by forwardRequest.
  const origLog = console.log;
  console.log = () => {};
  try {
    const am = new AccountManager([account('a', TOKEN_A)], 0.98);
    am.markRateLimited(0, 30);
    const sentAt = Date.now();
    // H1 lapses; H2 begins after the send.
    am.accounts[0].rateLimitedUntil = sentAt - 1;
    am.accounts[0].status = 'active';
    am.accounts[0].pausedUntil = null;
    const later = sentAt + 5;
    am.accounts[0].pausedUntil = later + 30_000;
    am.accounts[0].pausedSince = later;
    assert.equal(inflightAtPauseFor(am, 0, sentAt, later + 1), true);
    // Sent while the current hold already stood: routing's fault, gated.
    assert.equal(inflightAtPauseFor(am, 0, later + 10, later + 20), false);
    // No hold at arrival: nothing to be in flight across.
    am.accounts[0].pausedUntil = null;
    assert.equal(inflightAtPauseFor(am, 0, sentAt, later + 1), false);
  } finally {
    console.log = origLog;
  }
});

/**
 * Two concurrent requests on one account. The fake upstream holds request 1,
 * answers request 2 with `secondHeaders` (which puts the account on hold), and
 * only then answers request 1 with `firstHeaders`.
 */
async function inflightAtPauseCase(secondHeaders, firstHeaders) {
  let releaseFirst = null;
  let firstArrived = null;
  const firstSeen = new Promise(r => { firstArrived = r; });
  const origLog = console.log;
  console.log = () => {};
  const s = await makeStack((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const which = JSON.parse(raw).messages[0].content;
      const answer = (headers) => {
        res.writeHead(429, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'x' } }));
      };
      if (which === 'first') { releaseFirst = () => answer(firstHeaders); firstArrived(); return; }
      answer(secondHeaders);
    });
  });
  try {
    const body = (content) => ({ model: 'claude-x', messages: [{ role: 'user', content }] });
    const first = post(s.port, '/v1/messages', body('first'));
    await firstSeen;   // request 1 is in flight upstream, the account not yet held
    const second = await post(s.port, '/v1/messages', body('second'));
    await second.text();
    assert.equal(s.am.isHeld(0), true, 'request 2\'s 429 put the account on hold');
    releaseFirst();
    await (await first).text();
    const records = await waitForRecords(s.path, 2);
    assert.equal(records.length, 2);
    return records;
  } finally {
    console.log = origLog;
    s.close();
  }
}

const THROTTLE_429 = { 'retry-after': '120', 'anthropic-ratelimit-unified-status': 'allowed' };
const QUOTA_5H_429 = { 'retry-after': '3000', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected' };
const QUOTA_7D_429 = { 'retry-after': '3000', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-status': 'rejected' };

test('count429InflightAtPause: a 429 on a request sent before another request\'s throttle pause counts 1; the pausing request counts 0', { timeout: 20000 }, async () => {
  const records = await inflightAtPauseCase(THROTTLE_429, THROTTLE_429);
  // Record order is completion order: request 2 finished first.
  const [second, first] = records;
  assert.equal(second.count429ByKind.throttle, 1);
  assert.equal(second.count429InflightAtPause, 0);
  assert.equal(first.count429ByKind.throttle, 1);
  assert.equal(first.count429InflightAtPause, 1);
});

for (const [label, hold] of [['5h', QUOTA_5H_429], ['7d', QUOTA_7D_429]]) {
  test(`count429InflightAtPause: a quota (${label}) hold that began while a request was in flight counts that request's 429`, { timeout: 20000 }, async () => {
    const records = await inflightAtPauseCase(hold, THROTTLE_429);
    const [second, first] = records;
    assert.equal(second.count429ByKind[label === '5h' ? 'quota_5h' : 'quota_7d'], 1);
    assert.equal(second.count429InflightAtPause, 0);
    assert.equal(first.count429InflightAtPause, 1);
  });
}

// ---------------------------------------------------------------------------
// The early refusals (R10: every request writes one record).
// ---------------------------------------------------------------------------

function rawRequest(port, path) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject);
    r.end('{"model":"claude-x"}');
  });
}

test('a dot-segment 400 writes exactly one record', { timeout: 20000 }, async () => {
  let hit = 0;
  const s = await makeStack((_req, res) => { hit++; res.writeHead(200); res.end('{}'); });
  try {
    assert.equal(await rawRequest(s.port, '/v1/../v1/messages'), 400);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 400);
    assert.equal(records[0].account, null);
    assert.equal(hit, 0);
  } finally {
    s.close();
  }
});

test('an unknown path-prefix pin 404 writes exactly one record', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => { res.writeHead(200); res.end('{}'); });
  try {
    const res = await post(s.port, '/tc-acct/no-such-account/v1/messages', { model: 'claude-x' });
    await res.text();
    assert.equal(res.status, 404);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 404);
  } finally {
    s.close();
  }
});

/** A bare listener (no auth wrapper) writing to its own log, for the options createProxyServer does not expose. */
async function makeListenerStack(opts) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-lst-'));
  const path = join(dir, 'requests.jsonl');
  const requestLog = createRequestLogWriter({ path, maxBytes: 1 << 20, keep: 1, warn: () => {} });
  const am = new AccountManager([account('a', TOKEN_A)], 0.98);
  const server = http.createServer(createProxyRequestListener({ accountManager: am, upstream: 'http://127.0.0.1:9', requestLog, ...opts }));
  const port = await listen(server);
  return { path, port, close() { server.close(); requestLog.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('an unknown TC_ACCT pin 404 writes exactly one record', { timeout: 20000 }, async () => {
  const s = await makeListenerStack({ forcedPin: 'no-such-account' });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    assert.equal(res.status, 404);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 404);
  } finally {
    s.close();
  }
});

test('an egress-pin 503 writes exactly one record', { timeout: 20000 }, async () => {
  const egress = { enabled: () => true, waitUntilPinned: async () => ({ ok: false, ip: '192.0.2.1', expected: ['192.0.2.2'] }) };
  const s = await makeListenerStack({ egress });
  try {
    const res = await post(s.port, '/v1/messages', { model: 'claude-x' });
    await res.text();
    assert.equal(res.status, 503);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 503);
  } finally {
    s.close();
  }
});

// R10: the pass-through exits that use no pool account still write one record,
// with pathClass 'other' and no account, so "every request" holds.
test('a blocked event_logging request writes exactly one record', { timeout: 20000 }, async () => {
  let hit = 0;
  const s = await makeStack((_req, res) => { hit++; res.writeHead(200); res.end('{}'); }, { config: { eventLogging: 'block' } });
  try {
    const res = await post(s.port, '/api/event_logging/batch', { events: [] });
    await res.text();
    assert.equal(res.status, 200);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 200);
    assert.equal(records[0].pathClass, 'other');
    assert.equal(records[0].account, null);
    assert.equal(hit, 0);
  } finally {
    s.close();
  }
});

test('a client /v1/oauth/token relay writes exactly one record and no token', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'sk-ant-oat01-RELAYSECRET', refresh_token: 'sk-ant-ort01-RELAYSECRET' }));
  });
  try {
    const res = await post(s.port, '/v1/oauth/token', { grant_type: 'refresh_token', refresh_token: 'sk-ant-ort01-CLIENTSECRET' });
    await res.text();
    assert.equal(res.status, 200);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 200);
    assert.equal(records[0].account, null);
    assert.equal(records[0].clientAbort, false);
    const raw = readFileSync(s.path, 'utf8');
    assert.ok(!raw.includes('RELAYSECRET') && !raw.includes('CLIENTSECRET'), 'a token reached the request log');
  } finally {
    s.close();
  }
});

test('a client-credential relay records the status upstream really sent', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    // Answer after a beat, so a record written before the reply shows 200.
    setTimeout(() => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}'); }, 150);
  });
  try {
    const res = await post(s.port, '/api/oauth/profile', {});
    await res.text();
    assert.equal(res.status, 404);
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 404);
    assert.ok(records[0].durationMs >= 100, `durationMs ${records[0].durationMs} ends before the reply`);
  } finally {
    s.close();
  }
});

test('a client that leaves a credential relay before upstream answers records 499', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    setTimeout(() => { if (!res.destroyed) { res.writeHead(404); res.end('{}'); } }, 500);
  });
  try {
    const ctrl = new AbortController();
    const pending = fetch(`http://127.0.0.1:${s.port}/api/oauth/profile`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' }, body: '{}', signal: ctrl.signal,
    }).catch(() => null);
    setTimeout(() => ctrl.abort(), 100);
    await pending;
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 499);
    assert.equal(records[0].clientAbort, true);
  } finally {
    s.close();
  }
});

test('a client that leaves the /v1/oauth/token relay before upstream answers records 499', { timeout: 20000 }, async () => {
  const s = await makeStack((_req, res) => {
    setTimeout(() => { if (!res.destroyed) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); } }, 500);
  });
  try {
    const ctrl = new AbortController();
    const pending = fetch(`http://127.0.0.1:${s.port}/v1/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: ctrl.signal,
    }).catch(() => null);
    setTimeout(() => ctrl.abort(), 100);
    await pending;
    await new Promise(r => setTimeout(r, 700));
    const records = await waitForRecords(s.path, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 499);
    assert.equal(records[0].clientAbort, true);
  } finally {
    s.close();
  }
});
