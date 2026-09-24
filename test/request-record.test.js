import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createRequestContext,
  buildRecord,
  hashConversationKey,
  classifyPath,
  classify429Kind,
  note429,
  noteErrorBody,
  noteUsage,
  noteAttempt,
  createRequestLogWriter,
  LIMIT_KINDS,
} from '../src/request-record.js';

// Written first (U2 execution note): nothing a client sent in its headers or
// body, and no account credential, may reach a record, whatever lands on the
// context object.
test('redaction: buildRecord emits only its fixed field list', () => {
  const rc = createRequestContext({ routingMode: 'baseline', forkVersion: '1.1.21-affinity.0', path: '/v1/messages', conversationKey: 'session-raw-key' });
  // Everything a careless later unit might hang on the context.
  Object.assign(rc, {
    headers: { 'x-api-key': 'CANARY-x-api-key-value', authorization: 'Bearer sk-ant-CANARYBEARER' },
    body: '{"metadata":{"user_id":"CANARY-user-id"},"messages":[{"content":"CANARY-PROMPT-SENTINEL"}]}',
    accessToken: 'sk-ant-oat-CANARY-ACCOUNT-TOKEN',
    conversationKey: 'session-raw-key',
  });
  rc.account = 'acct-a';
  const line = JSON.stringify(buildRecord(rc));
  for (const canary of ['CANARY-x-api-key-value', 'CANARYBEARER', 'CANARY-user-id', 'CANARY-PROMPT-SENTINEL', 'CANARY-ACCOUNT-TOKEN', 'session-raw-key']) {
    assert.ok(!line.includes(canary), `record leaked ${canary}`);
  }
});

test('redaction: an error body keeps type, code and request id, never the message', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteErrorBody(rc, Buffer.from(JSON.stringify({
    type: 'error',
    error: { type: 'rate_limit_error', message: 'secret words', details: { error_code: 'some_code' } },
    request_id: 'req_011ABC',
  })));
  rc.status = 429;
  const rec = buildRecord(rc);
  assert.deepEqual(rec.error, { type: 'rate_limit_error', code: 'some_code', requestId: 'req_011ABC' });
  assert.ok(!JSON.stringify(rec).includes('secret words'));
});

test('redaction: error fields outside a token charset are dropped, not echoed', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteErrorBody(rc, Buffer.from(JSON.stringify({ error: { type: 'bad type with spaces', message: 'x' }, request_id: 'req 1' })));
  rc.status = 400;
  const rec = buildRecord(rc);
  assert.equal(rec.error.type, null);
  assert.equal(rec.error.requestId, null);
});

test('error is written only for a final status of 400 or above', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteErrorBody(rc, Buffer.from(JSON.stringify({ error: { type: 'rate_limit_error' } })));
  rc.status = 200;   // a 429 that a hop then served
  assert.equal(buildRecord(rc).error, null);
});

test('noteErrorBody tolerates a non-JSON or missing body', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteErrorBody(rc, Buffer.from('<html>oops</html>'));
  noteErrorBody(rc, null);
  rc.status = 502;
  assert.deepEqual(buildRecord(rc).error, { type: null, code: null, requestId: null });
});

test('conversation key is a truncated SHA-256, null without a key', () => {
  const h = hashConversationKey('abc');
  assert.equal(h, 'ba7816bf8f01cfea');   // sha256("abc") prefix
  assert.equal(hashConversationKey(null), null);
  assert.equal(hashConversationKey(''), null);
  const rc = createRequestContext({ path: '/v1/messages', conversationKey: 'abc' });
  assert.equal(buildRecord(rc).conversationKeyHash, 'ba7816bf8f01cfea');
});

test('path class separates count_tokens from messages', () => {
  assert.equal(classifyPath('/v1/messages'), 'messages');
  assert.equal(classifyPath('/v1/messages?beta=true'), 'messages');
  assert.equal(classifyPath('/v1/messages/count_tokens'), 'count_tokens');
  assert.equal(classifyPath('/v1/messages/count_tokens?beta=true'), 'count_tokens');
  assert.equal(classifyPath('/v1/models'), 'other');
  assert.equal(classifyPath(''), 'other');
});

test('classify429Kind maps upstream 1.1.21 shapes to the plan kinds', () => {
  assert.equal(classify429Kind({}, { retryAfterPresent: false }), 'request_scoped');
  assert.equal(classify429Kind({}, { retryAfterPresent: true }), 'throttle');
  assert.equal(classify429Kind({ 'anthropic-ratelimit-unified-status': 'allowed' }, { retryAfterPresent: false }), 'throttle');
  assert.equal(classify429Kind({ 'anthropic-ratelimit-unified-5h-status': 'rejected' }, {}), 'quota_5h');
  assert.equal(classify429Kind({ 'anthropic-ratelimit-unified-7d-status': 'rejected' }, {}), 'quota_7d');
  assert.equal(classify429Kind({ 'anthropic-ratelimit-unified-7d_oi-status': 'rejected' }, {}), 'quota_7d');
  // Both spent: the 5-hour window is the one that clears first and binds now.
  assert.equal(classify429Kind({ 'anthropic-ratelimit-unified-5h-status': 'rejected', 'anthropic-ratelimit-unified-7d-status': 'rejected' }, {}), 'quota_5h');
  // Codex labels come from codexSpentWindows: '5h', 'weekly', '<family> weekly'.
  assert.equal(classify429Kind({ 'x-codex-primary-used-percent': '100' }, { spentCodexWindows: ['5h'] }), 'quota_5h');
  assert.equal(classify429Kind({ 'x-codex-secondary-used-percent': '100' }, { spentCodexWindows: ['weekly'] }), 'quota_7d');
  assert.equal(classify429Kind({ 'x-codex-secondary-used-percent': '100' }, { spentCodexWindows: ['gpt-5 weekly'] }), 'quota_7d');
});

test('record carries count429ByKind for every kind and count429InflightAtPause', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  let rec = buildRecord(rc);
  assert.deepEqual(rec.count429ByKind, { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 0 });
  assert.equal(rec.count429InflightAtPause, 0);
  note429(rc, 'throttle', { inflightAtPause: true });
  note429(rc, 'request_scoped');
  rec = buildRecord(rc);
  assert.deepEqual(rec.count429ByKind, { quota_5h: 0, quota_7d: 0, throttle: 1, request_scoped: 1 });
  assert.equal(rec.count429InflightAtPause, 1);
  assert.equal(rec.limitKind, 'request_scoped');
  assert.deepEqual([...LIMIT_KINDS], ['quota_5h', 'quota_7d', 'throttle', 'request_scoped']);
});

test('noteAttempt counts a hop only when the serving account changes', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteAttempt(rc, { index: 0, name: 'a', accountUuid: 'uuid-a' }, 0);
  noteAttempt(rc, { index: 0, name: 'a', accountUuid: 'uuid-a' }, 1);   // same-account retry
  assert.equal(buildRecord(rc).hopCount, 0);
  noteAttempt(rc, { index: 1, name: 'b', accountUuid: 'uuid-b' }, 2);
  const rec = buildRecord(rc);
  assert.equal(rec.hopCount, 1);
  assert.equal(rec.attempts, 3);
  assert.equal(rec.retryCount, 2);
  assert.equal(rec.account, 'b');
  assert.equal(rec.accountUuid, 'uuid-b');
});

test('noteUsage copies the four token counts and ignores junk', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteUsage(rc, { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 100, extra: 'x' });
  noteUsage(rc, null);
  const rec = buildRecord(rc);
  assert.equal(rec.inputTokens, 50);
  assert.equal(rec.outputTokens, 20);
  assert.equal(rec.cacheReadInputTokens, 900);
  assert.equal(rec.cacheCreationInputTokens, 100);
});

test('record carries routing mode and fork version (KTD12)', () => {
  const rc = createRequestContext({ routingMode: 'baseline', forkVersion: '9.9.9-affinity.1', path: '/v1/messages' });
  const rec = buildRecord(rc);
  assert.equal(rec.routingMode, 'baseline');
  assert.equal(rec.forkVersion, '9.9.9-affinity.1');
  assert.equal(typeof rec.ts, 'string');
});

test('writer appends one JSON line per record with mode 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-'));
  try {
    const path = join(dir, 'sub', 'requests.jsonl');
    const w = createRequestLogWriter({ path, maxBytes: 1 << 20, keep: 2, warn: () => {} });
    w.write({ a: 1 });
    w.write({ a: 2 });
    w.close();
    const lines = readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines, [{ a: 1 }, { a: 2 }]);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writer rotates past maxBytes and keeps the configured number of old files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-rot-'));
  try {
    const path = join(dir, 'requests.jsonl');
    const w = createRequestLogWriter({ path, maxBytes: 100, keep: 2, warn: () => {} });
    const rec = (n) => ({ n, pad: 'x'.repeat(40) });   // ~55 bytes a line: two per file would pass 100
    for (let n = 1; n <= 5; n++) w.write(rec(n));
    w.close();
    const read = (p) => readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l).n);
    assert.deepEqual(read(path), [5]);
    assert.deepEqual(read(`${path}.1`), [4]);
    assert.deepEqual(read(`${path}.2`), [3]);
    assert.ok(!existsSync(`${path}.3`), 'no file beyond keep');
    assert.equal(statSync(`${path}.1`).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a write failure disables the writer with exactly one warning and never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-fail-'));
  try {
    const path = join(dir, 'is-a-directory');
    mkdirSync(path);
    const warnings = [];
    const w = createRequestLogWriter({ path, maxBytes: 1000, keep: 1, warn: (m) => warnings.push(m) });
    assert.doesNotThrow(() => { w.write({ a: 1 }); w.write({ a: 2 }); w.write({ a: 3 }); });
    assert.equal(warnings.length, 1);
    assert.equal(w.disabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live log deleted mid-run: the next write reopens the path and the writer stays enabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-unlink-'));
  try {
    const path = join(dir, 'requests.jsonl');
    const warnings = [];
    const w = createRequestLogWriter({ path, maxBytes: 1 << 20, keep: 2, warn: (m) => warnings.push(m) });
    w.write({ n: 1 });
    unlinkSync(path);   // an operator (or logrotate) removes the live file
    w.write({ n: 2 });
    w.close();
    assert.equal(w.disabled, false);
    assert.deepEqual(warnings, []);
    assert.deepEqual(readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l).n), [2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live log moved away mid-run: writes land in a new file at the path, rotation keeps working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-reqrec-move-'));
  try {
    const path = join(dir, 'requests.jsonl');
    const warnings = [];
    const w = createRequestLogWriter({ path, maxBytes: 100, keep: 2, warn: (m) => warnings.push(m) });
    const rec = (n) => ({ n, pad: 'x'.repeat(40) });
    w.write(rec(1));
    renameSync(path, join(dir, 'moved.jsonl'));
    w.write(rec(2));   // must not land in the moved file
    w.write(rec(3));   // past maxBytes: rotates the NEW file
    w.close();
    assert.equal(w.disabled, false);
    assert.deepEqual(warnings, []);
    const read = (p) => readFileSync(p, 'utf8').trim().split('\n').map(l => JSON.parse(l).n);
    assert.deepEqual(read(join(dir, 'moved.jsonl')), [1]);
    assert.deepEqual(read(`${path}.1`), [2]);
    assert.deepEqual(read(path), [3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('count429ByAccount charges each 429 to the account that returned it', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  assert.deepEqual(buildRecord(rc).count429ByAccount, {});
  noteAttempt(rc, { index: 0, name: 'x' }, 0);
  note429(rc, 'throttle', { inflightAtPause: true });
  noteAttempt(rc, { index: 1, name: 'y' }, 1);
  note429(rc, 'request_scoped');
  noteAttempt(rc, { index: 2, name: 'z' }, 2);
  const rec = buildRecord(rc);
  assert.equal(rec.account, 'z');
  assert.deepEqual(rec.count429ByAccount, {
    x: { quota_5h: 0, quota_7d: 0, throttle: 1, request_scoped: 0, inflightAtPause: 1 },
    y: { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 1, inflightAtPause: 0 },
  });
});

test('a headerless 429 is never counted as in flight at a hold (only throttle and quota can be)', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteAttempt(rc, { index: 0, name: 'x' }, 0);
  note429(rc, 'request_scoped', { inflightAtPause: true });
  note429(rc, 'throttle', { inflightAtPause: true });
  const rec = buildRecord(rc);
  assert.equal(rec.count429InflightAtPause, 1);
  assert.equal(rec.count429ByAccount.x.inflightAtPause, 1);
});

test('at429 logs the account stream count and the *-remaining headers on every 429 (KTD11)', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteAttempt(rc, { index: 0, name: 'x' }, 0);
  note429(rc, 'throttle', {
    streams: 3,
    headers: {
      'anthropic-ratelimit-tokens-remaining': '0',
      'anthropic-ratelimit-input-tokens-remaining': '1200',
      'anthropic-ratelimit-unified-status': 'allowed',
      'anthropic-ratelimit-requests-remaining': 'not-a-number',
    },
  });
  noteAttempt(rc, { index: 1, name: 'y' }, 1);
  note429(rc, 'request_scoped', { streams: null, headers: {} });
  const rec = buildRecord(rc);
  assert.deepEqual(rec.at429, [
    { account: 'x', kind: 'throttle', streams: 3, remaining: { tokens: 0, 'input-tokens': 1200 } },
    { account: 'y', kind: 'request_scoped', streams: null, remaining: {} },
  ]);
});

test('at429 keeps at most 16 entries so one request cannot grow its record without bound', () => {
  const rc = createRequestContext({ path: '/v1/messages' });
  noteAttempt(rc, { index: 0, name: 'x' }, 0);
  for (let i = 0; i < 40; i++) note429(rc, 'throttle', { streams: 1, headers: {} });
  assert.equal(buildRecord(rc).at429.length, 16);
  assert.equal(buildRecord(rc).count429ByKind.throttle, 40, 'the counts still see every 429');
});
