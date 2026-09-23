import { test } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler } from '../src/mitm.js';
import { AccountManager } from '../src/account-manager.js';

// KTD14 / U9: the MITM terminating servers are not the base http.Server, so the
// base listener's close/closeIdleConnections never reach a tunnel. The connect
// handler carries its own drain: count in-flight requests at the source, GOAWAY
// the h2 sessions, `Connection: close` the h1 responses, refuse new CONNECTs,
// and close whatever tunnel is left once the drain is over.

const T = { timeout: 30000 };
function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }
function closeHard(server) {
  server.closeAllConnections?.();
  try { server.close(); } catch { /* already closing */ }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Upstream: the request body's `mode` decides the reply. `fast` answers at once;
// `stream` sends the head and a first chunk, the rest on release(); `late`
// sends nothing at all until release().
function gatedUpstream() {
  /** @type {Array<() => void>} */
  const waiting = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const mode = JSON.parse(body || '{}').mode;
      if (mode === 'fast') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('fast'); return; }
      const finish = () => {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: tail\n\n');
      };
      if (mode === 'stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: head\n\n'); }
      waiting.push(finish);
    });
  });
  return { server, release() { for (const f of waiting.splice(0)) f(); } };
}

function oauthAccount(name, token) {
  return { name, type: 'oauth', accessToken: token, refreshToken: 'r', expiresAt: Date.now() + 3600_000 };
}

async function setup() {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  const upstream = gatedUpstream();
  const upPort = await listen(upstream.server);
  const am = new AccountManager([oauthAccount('acct@x', 'REAL-TOKEN')], 0.98);
  const handler = createConnectHandler({
    config: { upstream: `http://127.0.0.1:${upPort}` },
    accountManager: am,
    ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }),
    log: () => {},
  });
  const proxy = http.createServer();
  proxy.on('connect', handler);
  const proxyPort = await listen(proxy);
  return { caCertPem, upstream, upPort, handler, proxy, proxyPort };
}

// CONNECT, then TLS over the tunnel. Resolves the TLS socket (or the refusal's status line).
function tunnel(env, alpn) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(env.proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT 127.0.0.1:${env.upPort} HTTP/1.1\r\nHost: 127.0.0.1:${env.upPort}\r\n\r\n`));
    let buf = '';
    const onData = (/** @type {Buffer} */ d) => {
      buf += d.toString('latin1');
      if (!buf.includes('\r\n\r\n')) return;
      raw.removeListener('data', onData);
      const status = buf.split('\r\n')[0];
      if (!/ 200 /.test(status)) { raw.destroy(); resolve({ refused: status }); return; }
      const sock = tls.connect({ socket: raw, servername: 'localhost', ca: [env.caCertPem], ALPNProtocols: alpn }, () => resolve({ sock }));
      sock.once('error', () => {});
    };
    raw.on('data', onData);
  });
}

// One h1 request over a TLS socket that asks to keep the connection alive.
// Resolves the response headers at once and `done` with the body when it ends.
function h1Request(sock, mode) {
  return new Promise((resolve, reject) => {
    const r = http.request({ createConnection: () => sock, method: 'POST', path: '/v1/messages',
      headers: { connection: 'keep-alive', 'content-type': 'application/json' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      const done = new Promise(r2 => {
        res.on('data', d => { body += d; });
        res.on('end', () => r2({ body, complete: true }));
        res.on('close', () => r2({ body, complete: res.complete }));
      });
      resolve({ res, done });
    });
    r.on('error', reject);
    r.end(JSON.stringify({ mode }));
  });
}

test('MITM h1 drain: in-flight responses finish then close, late responses say Connection: close, an idle tunnel\'s next request closes it', T, async () => {
  const env = await setup();
  const socks = [];
  try {
    // A: one finished request, then idle on a kept-alive tunnel.
    const a = (await tunnel(env, ['http/1.1'])).sock; socks.push(a);
    const first = await h1Request(a, 'fast');
    assert.equal((await first.done).body, 'fast');
    // B: streaming, headers already sent.
    const b = (await tunnel(env, ['http/1.1'])).sock; socks.push(b);
    const streaming = await new Promise(resolve => {
      h1Request(b, 'stream').then(resolve);
    });
    // C: in flight, nothing sent yet.
    const c = (await tunnel(env, ['http/1.1'])).sock; socks.push(c);
    const lateP = h1Request(c, 'late');
    for (let i = 0; i < 50 && env.handler.activeRequests() < 2; i++) await sleep(20);
    assert.equal(env.handler.activeRequests(), 2);

    env.handler.beginDrain();
    // The idle tunnel is not closed under the client (that could reset a
    // request it is writing); its next request is served and closes it.
    await sleep(100);
    assert.equal(a.destroyed, false, 'an idle h1 tunnel was closed under the client');
    const aClosed = once(a, 'close');
    const again = await h1Request(a, 'fast');
    assert.equal(again.res.headers.connection, 'close', 'a request on an idle tunnel during the drain kept it alive');
    assert.equal((await again.done).body, 'fast');
    await Promise.race([aClosed, sleep(2000).then(() => { throw new Error('the idle h1 tunnel stayed open after its Connection: close response'); })]);
    assert.equal(b.destroyed, false, 'a tunnel with a response in flight was closed');

    const bClosed = once(b, 'close');
    const cClosed = once(c, 'close');
    env.upstream.release();
    const late = await lateP;
    assert.equal(late.res.headers.connection, 'close', 'a response started during the drain kept the connection alive');
    assert.equal((await late.done).complete, true);
    const s = await streaming.done;
    assert.equal(s.complete, true, 'the streaming response was cut');
    assert.match(s.body, /tail/);
    await Promise.race([Promise.all([bClosed, cClosed]), sleep(2000).then(() => { throw new Error('a drained h1 tunnel stayed open after its response'); })]);
    assert.equal(env.handler.activeRequests(), 0);
  } finally {
    for (const s of socks) s.destroy();
    closeHard(env.proxy); closeHard(env.upstream.server);
  }
});

test('MITM h2 drain: the session gets a GOAWAY, the in-flight stream finishes, and the count reaches zero', T, async () => {
  const env = await setup();
  const { sock } = await tunnel(env, ['h2']);
  try {
    assert.equal(sock.alpnProtocol, 'h2');
    const session = http2.connect('https://localhost', { createConnection: () => sock });
    session.on('error', () => {});
    const goaway = once(session, 'goaway');
    const req = session.request({ ':method': 'POST', ':path': '/v1/messages', 'content-type': 'application/json' });
    let body = '';
    req.setEncoding('utf8');
    const first = new Promise(r => req.once('data', r));
    req.on('data', d => { body += d; });
    req.on('error', () => {});
    const ended = new Promise(r => { req.on('end', () => r(true)); req.on('close', () => r(false)); });
    req.end(JSON.stringify({ mode: 'stream' }));
    await first;
    assert.equal(env.handler.activeRequests(), 1);

    env.handler.beginDrain();
    await Promise.race([goaway, sleep(2000).then(() => { throw new Error('no GOAWAY reached the h2 client'); })]);
    env.upstream.release();
    assert.equal(await ended, true, 'the in-flight h2 stream was cut');
    assert.match(body, /tail/);
    for (let i = 0; i < 50 && env.handler.activeRequests() > 0; i++) await sleep(20);
    assert.equal(env.handler.activeRequests(), 0);
    await Promise.race([once(sock, 'close'), sleep(2000).then(() => { throw new Error('the drained h2 tunnel stayed open'); })]);
  } finally {
    sock.destroy();
    closeHard(env.proxy); closeHard(env.upstream.server);
  }
});

test('MITM drain: a CONNECT after the drain begins is refused, and closeTunnels ends what is left', T, async () => {
  const env = await setup();
  const { sock } = await tunnel(env, ['http/1.1']);
  try {
    const streaming = await h1Request(sock, 'stream');
    env.handler.beginDrain();
    const after = await tunnel(env, ['http/1.1']);
    assert.match(after.refused || '', / 503 /, 'a new tunnel was opened during the drain');
    const closed = once(sock, 'close');
    env.handler.closeTunnels();
    await Promise.race([closed, sleep(2000).then(() => { throw new Error('closeTunnels left a tunnel open'); })]);
    assert.equal((await streaming.done).complete, false);
  } finally {
    sock.destroy();
    env.upstream.release();
    closeHard(env.proxy); closeHard(env.upstream.server);
  }
});
