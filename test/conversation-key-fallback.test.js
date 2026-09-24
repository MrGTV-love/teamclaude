import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, metadataSessionId } from '../src/server.js';

// U13 (KTD3): the conversation key stays upstream's session id plus
// first-message digest. When the session header is missing, the session id
// comes from `session_id` inside `metadata.user_id` (a stringified JSON object
// Claude Code sends). With neither, the request is served, pins nothing, and its
// record carries a null key. The fallback runs only with `affinity.enabled`:
// off, the key derivation is upstream's exactly.

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const HOUR = 3600_000;
const MODEL = 'claude-x';
const account = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });
const noRefresh = async () => { throw new Error('no refresh'); };
// Synthetic ids only: nothing here names a real session.
const SID = 'fallback-sid-0001';
const OTHER_SID = 'fallback-sid-0002';
const HEADER_SID = 'header-sid-0003';
const userId = (fields) => JSON.stringify({ device_id: 'dev-synthetic', account_uuid: '', ...fields });
const messages = [{ role: 'user', content: 'first message' }];

/**
 * @param {(s: {am: AccountManager, port: number, records: (n?: number) => Promise<any[]>, logText: () => string}) => Promise<void>} fn
 * @param {boolean} [enabled]
 */
async function withStack(fn, enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-u13-'));
  const logPath = join(dir, 'requests.jsonl');
  const upstream = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  const upPort = await listen(upstream);
  const am = new AccountManager(['a', 'b'].map(account), 0.98, { refreshFn: noRefresh, distributeSessions: true });
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upPort}`,
    affinity: { enabled, requestLog: { path: logPath } },
  });
  const port = await listen(proxy);
  const logText = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8') : '');
  const records = async (n = 1) => {
    const until = Date.now() + 5000;
    const read = () => logText().split('\n').filter(Boolean).map(l => JSON.parse(l));
    while (Date.now() < until && read().length < n) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => setTimeout(r, 60));
    return read();
  };
  try { await fn({ am, port, records, logText }); } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {number} port @param {any} body @param {string|null} [header] */
async function post(port, body, header = null) {
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json' };
  if (header) headers['x-claude-code-session-id'] = header;
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  await res.text();
  return res.status;
}

/** @param {AccountManager} am */
const sessionKeys = (am) => [...am.sessionTracker.sessions.keys()];

test('KTD3: no header, metadata.user_id with a session id — two requests with the same first message get the same key', { timeout: 20000 }, async () => {
  await withStack(async ({ am, port, records, logText }) => {
    const body = { model: MODEL, messages, metadata: { user_id: userId({ session_id: SID }) } };
    assert.equal(await post(port, body), 200);
    assert.equal(await post(port, body), 200);
    // A different session id with the same opening is a different conversation.
    assert.equal(await post(port, { ...body, metadata: { user_id: userId({ session_id: OTHER_SID }) } }), 200);
    const recs = await records(3);
    assert.equal(recs.length, 3);
    assert.match(recs[0].conversationKeyHash, /^[0-9a-f]{16}$/);
    assert.equal(recs[1].conversationKeyHash, recs[0].conversationKeyHash, 'same session id + same first message = same key');
    assert.notEqual(recs[2].conversationKeyHash, recs[0].conversationKeyHash);
    const keys = sessionKeys(am);
    assert.equal(keys.length, 2, 'one tracked conversation per metadata session id');
    assert.ok(keys.some(k => k.startsWith(SID)), 'the key is the metadata session id narrowed to the conversation');
    const key = /** @type {string} */ (keys.find(k => k.startsWith(SID)));
    assert.notEqual(am.sessionTracker.pinnedAccount(key, am._weeklyBucketFor(MODEL)), null, 'the first placement wrote the pin');
    assert.equal(am.sessionTracker.sessions.get(key)?.count, 2);
    assert.ok(!logText().includes(SID), 'the raw session id never reaches the log');
  });
});

test('KTD3: no header and no metadata — served, no pin written, record key null', { timeout: 20000 }, async () => {
  await withStack(async ({ am, port, records }) => {
    assert.equal(await post(port, { model: MODEL, messages }), 200);
    assert.equal(await post(port, { model: MODEL, messages, metadata: {} }), 200);
    const recs = await records(2);
    assert.equal(recs.length, 2);
    for (const r of recs) {
      assert.equal(r.status, 200);
      assert.equal(r.conversationKeyHash, null);
    }
    assert.equal(am.sessionTracker.sessions.size, 0, 'nothing tracked, nothing pinned');
  });
});

test('KTD3: metadata.user_id that is not valid JSON is treated as absent, with no error', { timeout: 20000 }, async () => {
  await withStack(async ({ am, port, records }) => {
    // Older Claude Code builds sent a flat `user_<hash>_account_<uuid>_session_<uuid>`.
    assert.equal(await post(port, { model: MODEL, messages, metadata: { user_id: `user_x_account_y_session_${SID}` } }), 200);
    assert.equal(await post(port, { model: MODEL, messages, metadata: { user_id: '{"session_id":' } }), 200);
    const recs = await records(2);
    assert.equal(recs.length, 2);
    for (const r of recs) {
      assert.equal(r.status, 200);
      assert.equal(r.conversationKeyHash, null);
      assert.equal(r.error, null);
    }
    assert.equal(am.sessionTracker.sessions.size, 0);
  });
});

test('KTD3: a request with the session header ignores the metadata value', { timeout: 20000 }, async () => {
  await withStack(async ({ am, port, records }) => {
    const withMeta = { model: MODEL, messages, metadata: { user_id: userId({ session_id: SID }) } };
    assert.equal(await post(port, withMeta, HEADER_SID), 200);
    assert.equal(await post(port, { model: MODEL, messages }, HEADER_SID), 200);
    assert.equal(await post(port, withMeta), 200);
    const recs = await records(3);
    assert.equal(recs.length, 3);
    assert.equal(recs[0].conversationKeyHash, recs[1].conversationKeyHash, 'the header alone decides the key');
    assert.notEqual(recs[0].conversationKeyHash, recs[2].conversationKeyHash);
    const keys = sessionKeys(am);
    assert.ok(keys.some(k => k.startsWith(HEADER_SID)));
    assert.equal(keys.filter(k => k.startsWith(HEADER_SID)).length, 1);
  });
});

test('KTD3: hostile or oversized metadata.user_id is ignored safely', { timeout: 20000 }, async () => {
  await withStack(async ({ am, port, records }) => {
    const hostile = [
      // Oversized: a padded user_id past the bound is not parsed at all.
      userId({ session_id: SID, pad: 'x'.repeat(64 * 1024) }),
      // Charset the header shape would refuse: path segments, control bytes, too long.
      userId({ session_id: '../etc/passwd' }),
      userId({ session_id: 'a\u0085b' }),
      userId({ session_id: 'z'.repeat(129) }),
      userId({ session_id: '' }),
      // Non-string session ids, and JSON that is not an object.
      userId({ session_id: 12345 }),
      userId({ session_id: { nested: SID } }),
      JSON.stringify([SID]),
      JSON.stringify(SID),
      'null',
    ];
    let n = 0;
    for (const u of hostile) { assert.equal(await post(port, { model: MODEL, messages, metadata: { user_id: u } }), 200); n++; }
    // user_id that is not a string at all.
    assert.equal(await post(port, { model: MODEL, messages, metadata: { user_id: { session_id: SID } } }), 200); n++;
    // A metadata.user_id nested inside conversation content is not the top-level field.
    assert.equal(await post(port, { model: MODEL, messages: [{ role: 'user', content: [{ type: 'text', metadata: { user_id: userId({ session_id: SID }) } }] }] }), 200); n++;
    // A body that is not an object.
    assert.equal(await post(port, JSON.stringify([{ metadata: { user_id: userId({ session_id: SID }) } }])) < 600, true); n++;
    const recs = await records(n);
    assert.equal(recs.length, n);
    for (const r of recs) assert.equal(r.conversationKeyHash, null);
    assert.equal(am.sessionTracker.sessions.size, 0, 'no hostile value became a key');
  });
});

test('KTD3 (affinity off): metadata is ignored and the key derivation is upstream\'s', { timeout: 20000 }, async () => {
  await withStack(async ({ am, port }) => {
    assert.equal(await post(port, { model: MODEL, messages, metadata: { user_id: userId({ session_id: SID }) } }), 200);
    assert.equal(am.sessionTracker.sessions.size, 0);
  }, false);
});

test('metadataSessionId: the pure extractor', () => {
  const buf = (v) => Buffer.from(JSON.stringify(v));
  assert.equal(metadataSessionId(buf({ model: MODEL, metadata: { user_id: userId({ session_id: SID }) } })), SID);
  // Escaped content before the field does not throw the scanner off.
  assert.equal(metadataSessionId(buf({ messages: [{ content: 'a "quoted" } ] { \\ brace' }], metadata: { user_id: userId({ session_id: SID }) } })), SID);
  assert.equal(metadataSessionId(buf({ metadata: { other: 1, user_id: userId({ session_id: SID }) } })), SID);
  assert.equal(metadataSessionId(buf({ metadata: [userId({ session_id: SID })] })), null);
  assert.equal(metadataSessionId(buf({ other: { metadata: { user_id: userId({ session_id: SID }) } } })), null);
  assert.equal(metadataSessionId(Buffer.from('{"metadata":{"user_id":"{\\"session_id\\":')), null, 'truncated body');
  assert.equal(metadataSessionId(Buffer.from('not json')), null);
  assert.equal(metadataSessionId(Buffer.alloc(0)), null);
  assert.equal(metadataSessionId(/** @type {any} */ (null)), null);
});

test('KTD3: with a duplicated top-level metadata key the last one wins, as JSON.parse reads it', async () => {
  const { metadataSessionId } = await import('../src/server.js');
  const good = JSON.stringify(userId({ session_id: SID }));
  const bad = JSON.stringify(userId({ session_id: 'bad sid!' }));
  const raw = (a, b) => Buffer.from(`{"metadata":{"user_id":${a}},"model":"x","metadata":{"user_id":${b}}}`);
  assert.equal(metadataSessionId(raw(bad, good)), SID);
  assert.equal(metadataSessionId(raw(good, bad)), null);
});

test('KTD3: a later duplicate that is empty or not a string clears the earlier session id, as JSON.parse does', async () => {
  const { metadataSessionId } = await import('../src/server.js');
  const good = JSON.stringify(userId({ session_id: SID }));
  for (const later of ['"metadata":{"user_id":5}', '"metadata":{}', '"metadata":null']) {
    assert.equal(metadataSessionId(Buffer.from(`{"metadata":{"user_id":${good}},${later}}`)), null, later);
  }
  assert.equal(metadataSessionId(Buffer.from(`{"metadata":{"user_id":${good},"user_id":null}}`)), null);
});

test('KTD3: the metadata session id is read exactly as JSON.parse reads the body (escaped keys, invalid JSON)', async () => {
  const { metadataSessionId } = await import('../src/server.js');
  const good = JSON.stringify(userId({ session_id: SID }));
  const b = (s) => Buffer.from(s);
  assert.equal(metadataSessionId(b(`{"metad\\u0061ta":{"user_id":${good}}}`)), SID);
  assert.equal(metadataSessionId(b(`{"metadata":{"user_\\u0069d":${good}}}`)), SID);
  assert.equal(metadataSessionId(b(`{"metadata":{"user_id":${good}},"metad\\u0061ta":null}`)), null);
  assert.equal(metadataSessionId(b(`{"metadata":{"user_id":${good}}`)), null, 'unclosed root');
  assert.equal(metadataSessionId(b(`{"metadata":{"user_id":${good}}},`)), null, 'trailing comma');
  assert.equal(metadataSessionId(b(`{"metadata":{"user_id":${good}}} junk`)), null, 'trailing garbage');
});
