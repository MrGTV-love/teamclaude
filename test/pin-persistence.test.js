import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { MAX_SESSIONS, SessionTracker } from '../src/session-tracker.js';

// U7 (R14, KTD9): live pins survive a proxy restart for up to one hour idle.
// The state file gains a pin table of {key, bucket, accountUuid, lastSeen};
// restore maps the UUID back to the current index and keeps the saved
// last-seen time. Nothing is saved or restored with affinity off.

const HOUR = 3600_000;
const MIN = 60_000;
const MODEL = 'claude-x';
const KEY = 'pin-persistence-session';
const account = (name) => ({
  name, type: 'oauth', accountUuid: `uuid-${name}`,
  accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR,
});
const noRefresh = async () => { throw new Error('no refresh'); };

/** @param {string[]} names @param {object} [opts] */
const manager = (names, opts = {}) => new AccountManager(names.map(account), 0.98,
  { refreshFn: noRefresh, distributeSessions: true, affinity: { enabled: true }, ...opts });
/** A manager whose session tracker reads a clock the test moves. */
const clocked = (names, start = Date.now(), opts = {}) => {
  const clock = { now: start };
  const am = manager(names, { sessionTracker: new SessionTracker({ now: () => clock.now }), ...opts });
  return { am, clock };
};
const bucketOf = (am) => am._weeklyBucketFor(MODEL);
const pinOf = (am, key = KEY) => am.sessionTracker.pinnedAccount(key, bucketOf(am));
/** @param {AccountManager} am */
const select = (am) => {
  /** @type {any} */
  const sel = {};
  const acc = am.getActiveAccount(null, MODEL, null, KEY, undefined, sel);
  return { index: acc?.index, sel };
};
/** Round-trip through JSON, as the state file does. */
const onDisk = (value) => JSON.parse(JSON.stringify(value));
/** Collect console.warn calls made while `fn` runs. */
const warnings = (fn) => {
  const seen = [];
  const original = console.warn;
  console.warn = (...args) => { seen.push(args.join(' ')); };
  try { fn(); } finally { console.warn = original; }
  return seen;
};

test('AE9: a pin saved on X and restored into a new manager sends the next turn to X', () => {
  const am = manager(['a', 'b', 'c']);
  am.recordSession(KEY, 1, MODEL);
  const pins = onDisk(am.exportPinState());
  assert.equal(pins.length, 1);
  assert.deepEqual(Object.keys(pins[0]).sort(), ['accountUuid', 'bucket', 'key', 'lastSeen'],
    'the table holds only key, bucket, account UUID and last-seen');
  assert.equal(pins[0].accountUuid, 'uuid-b');

  const next = manager(['a', 'b', 'c']);
  next.restorePinState(pins);
  const { index, sel } = select(next);
  assert.equal(index, 1, 'the conversation stays on X after the restart');
  assert.equal(sel.reason, 'pinned');
});

test('the restored pin keeps its saved last-seen time rather than now', () => {
  const start = Date.now();
  const { am } = clocked(['a', 'b'], start);
  am.restorePinState([{ key: KEY, bucket: bucketOf(am), accountUuid: 'uuid-b', lastSeen: start - 20 * MIN }]);
  const [row] = am.exportPinState();
  assert.equal(row.lastSeen, start - 20 * MIN);
});

test('a pin idle for 61 minutes is not restored; one idle 59 minutes is', () => {
  const start = Date.now();
  const { am } = clocked(['a', 'b'], start);
  const bucket = bucketOf(am);
  am.restorePinState([
    { key: 'old', bucket, accountUuid: 'uuid-b', lastSeen: start - 61 * MIN },
    { key: 'fresh', bucket, accountUuid: 'uuid-b', lastSeen: start - 59 * MIN },
  ]);
  assert.equal(pinOf(am, 'old'), null);
  assert.equal(pinOf(am, 'fresh'), 1);
});

test('a pin idle over an hour is dropped on save', () => {
  const start = Date.now();
  const { am, clock } = clocked(['a', 'b'], start);
  am.recordSession(KEY, 1, MODEL);
  clock.now = start + 30 * MIN;
  assert.equal(am.exportPinState().length, 1);
  clock.now = start + 61 * MIN;
  assert.deepEqual(am.exportPinState(), []);
});

test('a pin whose account was removed from the config is dropped on restore; so is one on a disabled account', () => {
  const now = Date.now();
  const am = manager(['a', 'b']);
  am.accounts[1].disabled = true;
  const bucket = bucketOf(am);
  am.restorePinState([
    { key: 'gone', bucket, accountUuid: 'uuid-removed', lastSeen: now - MIN },
    { key: 'off', bucket, accountUuid: 'uuid-b', lastSeen: now - MIN },
  ]);
  assert.equal(pinOf(am, 'gone'), null);
  assert.equal(pinOf(am, 'off'), null);
  assert.deepEqual(am.exportPinState(), []);
});

test('accounts reordered in the config: the pin still resolves to the same account by UUID', () => {
  const am = manager(['a', 'b', 'c']);
  am.recordSession(KEY, 1, MODEL);
  const pins = onDisk(am.exportPinState());
  const next = manager(['b', 'c', 'a']);
  next.restorePinState(pins);
  assert.equal(pinOf(next), 0, 'b moved to index 0 and the pin follows it');
  assert.equal(next.accounts[select(next).index].name, 'b');
});

test('a UUID two current accounts share (one person, two orgs) is ambiguous and dropped', () => {
  const am = manager(['a', 'b']);
  am.accounts[1].accountUuid = 'uuid-a';
  am.restorePinState([{ key: KEY, bucket: bucketOf(am), accountUuid: 'uuid-a', lastSeen: Date.now() - MIN }]);
  assert.equal(pinOf(am), null);
});

test('a state file without a pin table (plain 1.1.21) loads with no error, no warning and no pins', () => {
  const am = manager(['a', 'b']);
  const seen = warnings(() => am.restorePinState(undefined));
  assert.deepEqual(seen, []);
  assert.deepEqual(am.exportPinState(), []);
});

test('a corrupt pin table is ignored with one warning, and quota state still loads', () => {
  const source = manager(['a', 'b']);
  source.accounts[0].quota.unified7dReset = Math.floor(Date.now() / 1000) + 3600;
  const state = onDisk({ quota: source.exportQuotaState(), pins: { not: 'a table' } });
  const am = manager(['a', 'b']);
  const seen = warnings(() => {
    am.restoreQuotaState(state.quota);
    am.restorePinState(state.pins);
  });
  assert.equal(seen.length, 1, `expected one warning, got ${JSON.stringify(seen)}`);
  assert.doesNotMatch(seen[0], /a table/, 'the warning quotes nothing from the file');
  assert.equal(am.accounts[0].quota.unified7dReset, state.quota[0].quota.unified7dReset);
  assert.deepEqual(am.exportPinState(), []);
});

test('malformed rows are skipped with one warning; the good rows still restore', () => {
  const now = Date.now();
  const am = manager(['a', 'b']);
  const bucket = bucketOf(am);
  const seen = warnings(() => am.restorePinState([
    null,
    { key: 42, bucket, accountUuid: 'uuid-b', lastSeen: now },
    { key: 'k2', bucket, accountUuid: 'uuid-b', lastSeen: 'yesterday' },
    { key: KEY, bucket, accountUuid: 'uuid-b', lastSeen: now - MIN },
  ]));
  assert.equal(seen.length, 1);
  assert.equal(pinOf(am), 1);
});

test('a pin saved 50 minutes ago and restored is dropped 10 minutes later, not an hour later', () => {
  const start = Date.now();
  const { am, clock } = clocked(['a', 'b'], start);
  am.restorePinState([{ key: KEY, bucket: bucketOf(am), accountUuid: 'uuid-b', lastSeen: start - 50 * MIN }]);
  assert.equal(pinOf(am), 1);
  clock.now = start + 9 * MIN;
  assert.equal(pinOf(am), 1);
  clock.now = start + 10 * MIN + 1000;
  assert.equal(pinOf(am), null);
});

test('a live pin is not overwritten by a saved one', () => {
  const am = manager(['a', 'b']);
  am.recordSession(KEY, 0, MODEL);
  am.restorePinState([{ key: KEY, bucket: bucketOf(am), accountUuid: 'uuid-b', lastSeen: Date.now() - MIN }]);
  assert.equal(pinOf(am), 0);
});

test('affinity off (KTD4): nothing is saved and nothing is restored', () => {
  const am = manager(['a', 'b'], { affinity: { enabled: false } });
  am.recordSession(KEY, 1, MODEL);
  assert.equal(am.exportPinState(), null);
  const next = manager(['a', 'b'], { affinity: {} });
  next.restorePinState([{ key: KEY, bucket: bucketOf(next), accountUuid: 'uuid-b', lastSeen: Date.now() - MIN }]);
  assert.equal(pinOf(next), null);
});

test('an oversized pin table restores at most MAX_SESSIONS conversations, keeps the first ones, and warns once', () => {
  const now = Date.now();
  const am = manager(['a', 'b']);
  const bucket = bucketOf(am);
  const rows = Array.from({ length: MAX_SESSIONS + 50 },
    (_, i) => ({ key: `k${i}`, bucket, accountUuid: 'uuid-b', lastSeen: now - MIN }));
  const seen = warnings(() => am.restorePinState(rows));
  assert.equal(seen.length, 1, `expected one warning, got ${JSON.stringify(seen)}`);
  assert.equal(pinOf(am, 'k0'), 1, 'the first rows are not evicted by later ones');
  assert.equal(pinOf(am, `k${MAX_SESSIONS - 1}`), 1);
  assert.equal(pinOf(am, `k${MAX_SESSIONS}`), null, 'rows past the cap are not restored');
});

test('U12: a restored pin on an account that is now blocked takes the normal move path (blocked_threshold)', () => {
  const now = Date.now();
  const am = manager(['a', 'b', 'c']);
  am.restorePinState([{ key: KEY, bucket: bucketOf(am), accountUuid: 'uuid-a', lastSeen: now - MIN }]);
  assert.equal(pinOf(am), 0);
  am.noteThrottle(0, now - 61_000);
  am.noteThrottle(0, now - 30_000);
  am.noteThrottle(0, now);
  const { index, sel } = select(am);
  assert.notEqual(index, 0, 'the restored pin moves off the blocked account');
  assert.equal(sel.moveReason, 'blocked_threshold');
});

// ── Restart through the real server ────────────────────────────────────────

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const CLIENT_KEY = 'tc-pin-persistence';

function availablePort() {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });
}

/** A fake upstream that answers every message and records which key it saw. */
async function recordingUpstream() {
  /** @type {string[]} */
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(String(req.headers['x-api-key'] || ''));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { url: `http://127.0.0.1:${port}`, seen, close() { server.closeAllConnections(); server.close(); } };
}

const apiAccount = (name) => ({ name, type: 'apikey', apiKey: `sk-${name}`, accountUuid: `uuid-${name}` });

async function startProxy(dir, { upstreamUrl, order }) {
  const configPath = join(dir, 'config.json');
  const port = await availablePort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-shared', clientKeys: [{ name: 'pins', key: CLIENT_KEY }] },
    upstream: upstreamUrl,
    upstreamProxy: false,
    autoUpdate: false,
    switchThreshold: 0.98,
    distributeSessions: true,
    affinity: { enabled: true, drainSeconds: 5 },
    accounts: order.map(apiAccount),
  }));
  const child = spawn(process.execPath, [cliPath, 'server', '--headless'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { output += c; });
  child.stderr.on('data', c => { output += c; });
  const exited = new Promise(resolve => child.once('exit', (code) => resolve(code)));
  const started = Date.now();
  while (!new RegExp(`Bind:\\s+127\\.0\\.0\\.1:${port}`).test(output)) {
    if (child.exitCode != null) throw new Error(`server exited early:\n${output}`);
    if (Date.now() - started > 15_000) throw new Error(`server did not start:\n${output}`);
    await new Promise(r => setTimeout(r, 20));
  }
  return {
    port, exited, output: () => output,
    async stop() {
      if (child.exitCode == null) child.kill('SIGTERM');
      return exited;
    },
    kill() { if (child.exitCode == null) child.kill('SIGKILL'); return exited; },
  };
}

async function converse(port) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': CLIENT_KEY, 'x-claude-code-session-id': 'restart-session' },
    body: JSON.stringify({ model: 'claude-opus-5', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(res.status, 200);
  await res.text();
}

test('server restart: the conversation is served by the same account before and after, with the accounts reordered', { timeout: 60_000 }, async () => {
  const upstream = await recordingUpstream();
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-pins-'));
  const statePath = join(dir, 'config.state.json');
  let proxy = null;
  try {
    proxy = await startProxy(dir, { upstreamUrl: upstream.url, order: ['a', 'b'] });
    await converse(proxy.port);
    assert.equal(await proxy.stop(), 0);
    proxy = null;
    assert.equal(upstream.seen[0], 'sk-a', 'precondition: a fresh conversation lands on the first account');

    const state = JSON.parse(await readFile(statePath, 'utf8'));
    assert.ok(Array.isArray(state.quota), 'the upstream state keys are unchanged');
    assert.equal(state.pins?.length, 1);
    assert.equal(state.pins[0].accountUuid, 'uuid-a');
    if (process.platform !== 'win32') assert.equal((await stat(statePath)).mode & 0o777, 0o600);

    // Reordered: without the saved pin, the new conversation-free placement
    // would pick index 0, which is now b.
    proxy = await startProxy(dir, { upstreamUrl: upstream.url, order: ['b', 'a'] });
    await converse(proxy.port);
    assert.equal(upstream.seen[1], 'sk-a', 'the restarted proxy served the conversation from the same account');
  } finally {
    if (proxy) await proxy.kill();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('server start: a state file with a corrupt pin table starts with one warning', { timeout: 30_000 }, async () => {
  const upstream = await recordingUpstream();
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-pins-'));
  let proxy = null;
  try {
    await writeFile(join(dir, 'config.state.json'), JSON.stringify({ quota: [], pins: 'garbage' }), { mode: 0o600 });
    proxy = await startProxy(dir, { upstreamUrl: upstream.url, order: ['a', 'b'] });
    const lines = proxy.output().split('\n').filter(l => /pin table/i.test(l));
    assert.equal(lines.length, 1, proxy.output());
    await converse(proxy.port);
  } finally {
    if (proxy) await proxy.kill();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  }
});
