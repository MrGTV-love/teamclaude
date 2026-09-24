import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// KTD14 / U9: SIGTERM drains in-flight requests before the proxy exits, instead
// of upstream's immediate closeAllConnections plus a 2-second exit. Each test
// spawns the real server against a fake upstream whose stream is held open
// until the test releases it.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const CLIENT_KEY = 'tc-drain-test';

function availablePort() {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

// A fake upstream that answers /v1/messages with the first half of a stream and
// sends the rest only when `release()` is called.
async function slowUpstream() {
  /** @type {Array<() => void>} */
  const waiting = [];
  let released = false;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(sse({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5', content: [], usage: { input_tokens: 7, output_tokens: 1 } } }));
      const finish = () => {
        if (res.destroyed) return;
        res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'tail' } }));
        res.write(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } }));
        res.end(sse({ type: 'message_stop' }));
      };
      if (released) finish(); else waiting.push(finish);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return {
    url: `http://127.0.0.1:${port}`,
    release() { released = true; for (const f of waiting.splice(0)) f(); },
    /** Finish only the oldest held stream. */
    releaseOne() { waiting.shift()?.(); },
    close() { server.closeAllConnections(); server.close(); },
  };
}

// `pins` (U7) turns affinity on and gives the account a UUID, which is what a
// pin is saved under; the other tests keep the baseline.
async function startProxy({ upstreamUrl, drainSeconds, pins = false }) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-drain-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.state.json');
  const port = await availablePort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-shared', clientKeys: [{ name: 'drain', key: CLIENT_KEY }] },
    upstream: upstreamUrl,
    upstreamProxy: false,
    autoUpdate: false,
    switchThreshold: 0.98,
    ...(pins ? { distributeSessions: true } : {}),
    affinity: pins ? { enabled: true, drainSeconds } : { drainSeconds },
    accounts: [{ name: 'test', type: 'apikey', apiKey: 'sk-test', ...(pins ? { accountUuid: 'uuid-drain' } : {}) }],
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
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal, at: Date.now() })));
  const waitFor = (pattern, ms = 10_000) => new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (pattern.test(output)) return resolve(undefined);
      if (child.exitCode != null) return reject(new Error(`server exited ${child.exitCode} before ${pattern}:\n${output}`));
      if (Date.now() - started > ms) return reject(new Error(`timed out waiting for ${pattern}:\n${output}`));
      setTimeout(tick, 20);
    };
    tick();
  });
  await waitFor(new RegExp(`Bind:\\s+127\\.0\\.0\\.1:${port}`));
  return {
    child, port, statePath, exited, waitFor, caPath: join(dir, 'teamclaude-ca.pem'),
    output: () => output,
    async cleanup() {
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
      await exited;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// A streaming request through the proxy. `firstChunk` resolves when the client
// has the first bytes (so the request is surely in flight); `done` resolves with
// the whole body and whether it ended cleanly or was cut.
function streamThroughProxy(port, { sessionId = null } = {}) {
  let onFirst;
  const firstChunk = new Promise(resolve => { onFirst = resolve; });
  const done = new Promise(resolve => {
    let body = '';
    let settled = false;
    const settle = (complete) => { if (!settled) { settled = true; resolve({ body, complete, at: Date.now() }); } };
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'x-api-key': CLIENT_KEY, ...(sessionId ? { 'x-claude-code-session-id': sessionId } : {}) },
    }, res => {
      res.setEncoding('utf8');
      res.on('data', c => { body += c; onFirst(); });
      res.on('end', () => settle(true));
      res.on('aborted', () => settle(false));
      res.on('error', () => settle(false));
      res.on('close', () => settle(res.complete));
    });
    req.on('error', () => settle(false));
    req.end(JSON.stringify({ model: 'claude-opus-5', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'x' }] }));
  });
  return { firstChunk, done };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a slow stream in flight at SIGTERM completes in full, then the process exits 0', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    proxy.child.kill('SIGTERM');
    await sleep(400);
    assert.equal(proxy.child.exitCode, null, 'the process exited while a stream was still in flight');
    upstream.release();
    const result = await stream.done;
    const exit = await proxy.exited;
    assert.equal(result.complete, true, 'the in-flight stream was cut instead of drained');
    assert.match(result.body, /message_stop/, 'the full body did not reach the client');
    assert.equal(exit.code, 0);
    assert.ok(exit.at >= result.at, 'the process exited before the stream finished');
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

test('a new connection after SIGTERM is refused', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    proxy.child.kill('SIGTERM');
    await proxy.waitFor(/Draining/);
    assert.equal(proxy.child.exitCode, null, 'the drain should still be holding the process');
    const err = await fetch(`http://127.0.0.1:${proxy.port}/teamclaude/quota`).then(() => null, e => e);
    assert.ok(err, 'a new request was served during the drain');
    assert.equal(err.cause?.code, 'ECONNREFUSED');
    upstream.release();
    await stream.done;
    assert.equal((await proxy.exited).code, 0);
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

test('a stream longer than the drain bound is cut at the bound, and the process exits', async () => {
  const upstream = await slowUpstream(); // never released
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 1 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    const signalledAt = Date.now();
    proxy.child.kill('SIGTERM');
    const exit = await proxy.exited;
    const result = await stream.done;
    const took = exit.at - signalledAt;
    assert.equal(exit.code, 0);
    assert.equal(result.complete, false, 'a stream that never finished was reported complete');
    assert.ok(took >= 900, `exited after ${took} ms, before the 1 s drain bound`);
    assert.ok(took < 6000, `exited after ${took} ms, far past the 1 s drain bound`);
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

test('a second SIGTERM during the drain exits at once', async () => {
  const upstream = await slowUpstream(); // never released
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 30 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    proxy.child.kill('SIGTERM');
    await proxy.waitFor(/Draining/);
    const secondAt = Date.now();
    proxy.child.kill('SIGTERM');
    const exit = await proxy.exited;
    assert.ok(exit.at - secondAt < 2000, `second SIGTERM took ${exit.at - secondAt} ms to exit`);
    assert.equal(exit.code, 0);
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

// U7 closes the plan's scenario "Pin last-seen times written after the drain
// match the last request, not the moment the signal arrived".
test('U7: pin last-seen times written after the drain match the last request, not the moment the signal arrived', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20, pins: true });
  try {
    // Two conversations in flight. The first ends early in the drain; the
    // second holds the drain open, so the post-drain save comes well after the
    // first request ended. A save-time stamp would then land after the second
    // release and fail the upper bound below.
    const stream = streamThroughProxy(proxy.port, { sessionId: 'drain-session' });
    await stream.firstChunk;
    const holder = streamThroughProxy(proxy.port, { sessionId: 'drain-holder' });
    await holder.firstChunk;
    const signalAt = Date.now();
    proxy.child.kill('SIGTERM');
    await proxy.waitFor(/Draining/);
    await sleep(500);
    const releasedAt = Date.now();
    upstream.releaseOne();
    const first = await stream.done;
    await sleep(1000);
    const holderReleasedAt = Date.now();
    upstream.release();
    await holder.done;
    const exit = await proxy.exited;
    assert.equal(exit.code, 0);
    assert.equal(first.complete, true);
    const state = JSON.parse(await readFile(proxy.statePath, 'utf8'));
    assert.equal(state.pins?.length, 2, 'the post-drain save carries the pin table');
    // The pin key is the session id plus a per-client suffix.
    const pin = state.pins.find(p => p.key.startsWith('drain-session/'));
    assert.ok(pin, `the first conversation has a saved pin: ${JSON.stringify(state.pins.map(p => p.key))}`);
    assert.equal(pin.accountUuid, 'uuid-drain');
    assert.ok(pin.lastSeen >= releasedAt,
      `last-seen ${pin.lastSeen - signalAt} ms after the signal: it predates the end of the drained request`);
    assert.ok(pin.lastSeen < holderReleasedAt,
      `last-seen ${pin.lastSeen - first.at} ms after the request ended: it is the save time, not the last request`);
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

// The general form: state saved after the drain includes what requests that
// finished during it recorded.
test('state saved after the drain reflects requests that finished during it', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    proxy.child.kill('SIGTERM');
    await proxy.waitFor(/Draining/);
    upstream.release();
    await stream.done;
    assert.equal((await proxy.exited).code, 0);
    const state = JSON.parse(await readFile(proxy.statePath, 'utf8'));
    assert.equal(state.clients?.drain?.outputTokens, 42,
      'the output tokens booked at the end of the drained stream were not saved');
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

test('the post-drain save does not overwrite a state file a successor wrote meanwhile', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    proxy.child.kill('SIGTERM');
    await proxy.waitFor(/Draining/);
    const successor = { quota: {}, clients: { successor: { requests: 1 } } };
    await writeFile(proxy.statePath, JSON.stringify(successor));
    upstream.release();
    await stream.done;
    assert.equal((await proxy.exited).code, 0);
    assert.deepEqual(JSON.parse(await readFile(proxy.statePath, 'utf8')), successor,
      'the draining process overwrote the successor\'s state');
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

// Claude Code pools keep-alive connections, so after SIGTERM it keeps sending
// new requests on sockets it already holds. Those must be answered with
// `Connection: close` (and the socket closed) so the drain converges, instead
// of the pool keeping a socket busy until the bound and having a request cut.
test('keep-alive clients reusing a socket after SIGTERM do not hold the drain to its bound', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 10 });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    /** @type {string[]} */
    const outcomes = [];
    const get = () => new Promise(resolve => {
      const req = http.get({ host: '127.0.0.1', port: proxy.port, path: '/teamclaude/quota', agent, headers: { 'x-api-key': CLIENT_KEY } }, res => {
        res.resume();
        res.on('end', () => resolve(!res.complete ? 'cut' : res.headers.connection === 'close' ? 'ok-close' : 'ok'));
        res.on('error', () => resolve('cut'));
      });
      req.on('error', (/** @type {any} */ e) => resolve(e.code === 'ECONNREFUSED' ? 'refused' : `cut:${e.code || e.message}`));
    });
    assert.equal(await get(), 'ok'); // the pooled socket exists before the signal
    // Back to back on the pooled socket until the proxy says `Connection: close`
    // (or fails a request). What the client does next — dial a fresh socket to
    // a closing listener — is outside this test: a connection still in the
    // kernel's accept queue when the listener closes is reset, as with any
    // listener close.
    const loop = (async () => {
      for (;;) {
        const o = await get();
        outcomes.push(o);
        if (o !== 'ok') return;
      }
    })();
    await sleep(100);
    proxy.child.kill('SIGTERM');
    await proxy.waitFor(/Shutting down/);
    await sleep(300);
    const releasedAt = Date.now();
    upstream.release();
    const result = await stream.done;
    const exit = await proxy.exited;
    await loop;
    assert.equal(result.complete, true, 'the in-flight stream was cut');
    assert.equal(exit.code, 0);
    assert.ok(exit.at - releasedAt < 3000, `exited ${exit.at - releasedAt} ms after the last stream finished; the drain did not converge`);
    assert.deepEqual(outcomes.filter(o => o !== 'ok' && o !== 'ok-close'), [], 'a request on a pooled socket was cut');
    assert.equal(outcomes.at(-1), 'ok-close', 'the pooled socket was never told to close');
  } finally {
    agent.destroy();
    upstream.close();
    await proxy.cleanup();
  }
});

// Finding: the first save ran after server.close(), so a successor that bound
// the freed port at once could write the state file only for this process to
// overwrite it and then treat the result as its own. The first save now comes
// before the listener closes, so anything written after the port is free is a
// successor's and survives.
test('a successor that writes state as soon as the port is free is never overwritten', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20 });
  try {
    const stream = streamThroughProxy(proxy.port);
    await stream.firstChunk;
    proxy.child.kill('SIGTERM');
    // Poll the port as tightly as possible: the moment it refuses, act as the successor.
    for (;;) {
      const refused = await new Promise(resolve => {
        const s = net.connect(proxy.port, '127.0.0.1');
        s.once('connect', () => { s.destroy(); resolve(false); });
        s.once('error', () => resolve(true));
      });
      if (refused) break;
    }
    const successor = { quota: {}, clients: { successor: { requests: 1 } } };
    await writeFile(proxy.statePath, JSON.stringify(successor));
    await proxy.waitFor(/Draining/);
    upstream.release();
    await stream.done;
    assert.equal((await proxy.exited).code, 0);
    assert.deepEqual(JSON.parse(await readFile(proxy.statePath, 'utf8')), successor,
      'the draining process overwrote the successor\'s state');
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

// A streaming request through the MITM path: CONNECT to the upstream host, TLS
// with the proxy's own CA, then h2. Resolves like streamThroughProxy, plus
// whether the client saw a GOAWAY.
async function mitmStreamThroughProxy(proxy, upstreamUrl) {
  const target = new URL(upstreamUrl).host;
  const raw = net.connect(proxy.port, '127.0.0.1');
  await new Promise((resolve, reject) => { raw.once('connect', resolve); raw.once('error', reject); });
  raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  await new Promise((resolve, reject) => {
    let buf = '';
    const onData = (/** @type {Buffer} */ d) => {
      buf += d.toString('latin1');
      if (!buf.includes('\r\n\r\n')) return;
      raw.removeListener('data', onData);
      if (/^HTTP\/1\.1 200/.test(buf)) resolve(undefined); else reject(new Error(`CONNECT failed: ${buf}`));
    };
    raw.on('data', onData);
  });
  const ca = await readFile(proxy.caPath, 'utf8');
  const sock = tls.connect({ socket: raw, ca: [ca], servername: 'localhost', ALPNProtocols: ['h2'], checkServerIdentity: () => undefined });
  await new Promise((resolve, reject) => { sock.once('secureConnect', resolve); sock.once('error', reject); });
  const session = http2.connect('https://localhost', { createConnection: () => sock });
  session.on('error', () => {});
  let goaway = false;
  session.on('goaway', () => { goaway = true; });
  let onFirst;
  const firstChunk = new Promise(resolve => { onFirst = resolve; });
  const done = new Promise(resolve => {
    let body = '';
    let ended = false;
    const req = session.request({ ':method': 'POST', ':path': '/v1/messages', 'content-type': 'application/json' });
    req.setEncoding('utf8');
    req.on('data', c => { body += c; onFirst(); });
    req.on('end', () => { ended = true; });
    req.on('error', () => {});
    req.on('close', () => resolve({ body, complete: ended && req.rstCode === http2.constants.NGHTTP2_NO_ERROR, goaway, at: Date.now() }));
    req.end(JSON.stringify({ model: 'claude-opus-5', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'x' }] }));
  });
  return { firstChunk, done, session };
}

test('a MITM stream in flight at SIGTERM completes, the tunnel gets a GOAWAY, and the exit follows at once', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20 });
  try {
    const stream = await mitmStreamThroughProxy(proxy, upstream.url);
    await stream.firstChunk;
    proxy.child.kill('SIGTERM');
    await proxy.waitFor(/Draining/);
    await sleep(300);
    assert.equal(proxy.child.exitCode, null, 'the process exited while a MITM stream was in flight');
    upstream.release();
    const result = await stream.done;
    const exit = await proxy.exited;
    assert.equal(result.complete, true, 'the in-flight MITM stream was cut');
    assert.match(result.body, /message_stop/);
    assert.equal(result.goaway, true, 'the tunnel\'s h2 session was never sent a GOAWAY');
    assert.equal(exit.code, 0);
    assert.ok(exit.at - result.at < 1500, `exited ${exit.at - result.at} ms after the MITM stream finished; the tunnel held the drain open`);
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});

// Request ids are per listener, and some base paths report an end with no
// start (a dot-segment refusal). Such an end must not cancel a live MITM
// request that happens to share its id.
test('a base request ending with the same id as a live MITM request does not end the drain early', async () => {
  const upstream = await slowUpstream();
  const proxy = await startProxy({ upstreamUrl: upstream.url, drainSeconds: 20 });
  try {
    const stream = await mitmStreamThroughProxy(proxy, upstream.url); // MITM listener id 1
    await stream.firstChunk;
    // The base listener's first request (id 1): refused with an end and no start.
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/v1/../v1/messages', method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'x-api-key': CLIENT_KEY } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(status, 400);
    proxy.child.kill('SIGTERM');
    // Without a drain the process still lingers for the 2 s exit backstop, so
    // look for the drain itself and then outlast that backstop.
    await proxy.waitFor(/Draining 1 active request/, 2000);
    await sleep(2300);
    assert.equal(proxy.child.exitCode, null, 'the drain ended while the MITM stream was still in flight');
    upstream.release();
    const result = await stream.done;
    assert.equal(result.complete, true, 'the in-flight MITM stream was cut');
    assert.equal((await proxy.exited).code, 0);
  } finally {
    upstream.close();
    await proxy.cleanup();
  }
});
