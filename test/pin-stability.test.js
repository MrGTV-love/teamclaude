import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

// Fork U6 (KTD2, KTD7): with `affinity.enabled` on, a healthy pin beats both
// an operator's priority order and rollover preemption, and a new
// conversation goes to the account with the most headroom — fewest active
// conversations, then fewest streams (U5's gate, replacing upstream's
// in-flight term), then the most quota headroom. With affinity off every
// upstream rule here is unchanged.

const H = 3600_000;
const WEEK = 7 * 24 * H;
const OPUS = 'claude-opus-5';
const AFFINITY = { enabled: true };

/** @param {string} name @param {object} [extra] */
function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + H, ...extra };
}

/** @param {any[]} accounts @param {object} [opts] */
function mgr(accounts, opts = {}) {
  return new AccountManager(accounts, 0.98, { distributeSessions: true, ...opts });
}

/** @param {AccountManager} am @param {number} index @param {string} key @param {number} used @param {number} hours */
function bucket(am, index, key, used, hours) {
  const q = am.accounts[index].quota;
  q[key] = used;
  q[`${key}Reset`] = Date.now() + hours * H;
  am.accounts[index].probing = false;
}

// One complete request, in the order the server runs it: select, record the
// visit (and the pin, which the server writes only when the selector says the
// placement is new), end.
/** @param {AccountManager} am @param {string|null} key @param {object} [decision] */
function serve(am, key, decision = {}) {
  am.beginSession(key);
  const account = am.getActiveAccount(new Set(), OPUS, null, key, undefined, decision);
  if (account && key) am.recordSession(key, account.index, OPUS);
  am.endSession(key);
  return account;
}

test('KTD7: a pin on X stays on X when a higher-priority account becomes free (AE2)', () => {
  const am = mgr([oauth('a', { priority: 0 }), oauth('b', { priority: 1 })], { affinity: AFFINITY });
  // The conversation was placed on 'b' while 'a' could not serve.
  am.accounts[0].status = 'exhausted';
  const first = serve(am, 'conv-1');
  assert.equal(first.name, 'b');
  // 'a' is healthy again and outranks 'b'.
  am.accounts[0].status = 'active';
  /** @type {any} */
  const decision = {};
  const next = serve(am, 'conv-1', decision);
  assert.equal(next.name, 'b', 'a healthy pin was preempted by priority');
  assert.equal(decision.reason, 'pinned');
});

test('affinity off: a higher-priority account still preempts the pin (upstream)', () => {
  const am = mgr([oauth('a', { priority: 0 }), oauth('b', { priority: 1 })]);
  am.accounts[0].status = 'exhausted';
  assert.equal(serve(am, 'conv-1').name, 'b');
  am.accounts[0].status = 'active';
  assert.equal(serve(am, 'conv-1').name, 'a');
});

test('KTD7: an unavailable pin still moves under affinity', () => {
  const am = mgr([oauth('a'), oauth('b')], { affinity: AFFINITY });
  const first = serve(am, 'conv-1');
  am.accounts[first.index].status = 'exhausted';
  /** @type {any} */
  const decision = {};
  const moved = serve(am, 'conv-1', decision);
  assert.notEqual(moved.index, first.index);
  assert.equal(decision.reason, 'pin_excluded');
});

test('KTD7: rollover preemption is on and X is healthy: the pin stays', () => {
  const am = mgr([oauth('a'), oauth('b')], { affinity: AFFINITY, expiryRouting: { enabled: true, preempt: true } });
  bucket(am, 0, 'unified7d', 0.4, 10);
  bucket(am, 1, 'unified7d', 0.4, 10);
  const first = serve(am, 'conv-1');
  am.accounts[first.index].quota.unified7dReset += WEEK;
  /** @type {any} */
  const decision = {};
  for (let i = 0; i < 3; i++) {
    assert.equal(serve(am, 'conv-1', decision).index, first.index, `request ${i + 2} moved the pin`);
    assert.equal(decision.reason, 'pinned');
  }
});

test('affinity off: a rollover still re-routes the pin (upstream)', () => {
  const am = mgr([oauth('a'), oauth('b')], { expiryRouting: { enabled: true, preempt: true } });
  bucket(am, 0, 'unified7d', 0.4, 10);
  bucket(am, 1, 'unified7d', 0.4, 10);
  const first = serve(am, 'conv-1');
  am.accounts[first.index].quota.unified7dReset += WEEK;
  assert.notEqual(serve(am, 'conv-1').index, first.index);
});

test('KTD2: new placement ranks by active conversations first', () => {
  const am = mgr([oauth('a'), oauth('b')], { affinity: AFFINITY });
  am.recordSession('busy', 0, OPUS);
  // 'a' has a free stream count and more headroom, but one active conversation.
  bucket(am, 0, 'unified7d', 0.1, 10);
  bucket(am, 1, 'unified7d', 0.6, 10);
  am.streamGate(am.accounts[1], 4).acquire();
  assert.equal(serve(am, 'new').name, 'b');
});

test('KTD2: at equal conversations, placement prefers the account with fewer streams', async () => {
  const am = mgr([oauth('a'), oauth('b'), oauth('c')], { affinity: AFFINITY });
  // 'a' and 'b' each carry a stream; 'c' has the least headroom but no stream.
  await am.streamGate(am.accounts[0], 4).acquire();
  await am.streamGate(am.accounts[1], 4).acquire();
  bucket(am, 0, 'unified7d', 0.1, 10);
  bucket(am, 1, 'unified7d', 0.1, 10);
  bucket(am, 2, 'unified7d', 0.8, 10);
  assert.equal(serve(am, 'new').name, 'c');
});

test('KTD2: the stream count replaces the in-flight term', () => {
  const am = mgr([oauth('a'), oauth('b')], { affinity: AFFINITY });
  // Upstream would read 'a' as loaded; under affinity only streams count, and
  // 'a' has more headroom.
  am.accounts[0].inFlight = 3;
  bucket(am, 0, 'unified7d', 0.1, 10);
  bucket(am, 1, 'unified7d', 0.5, 10);
  assert.equal(serve(am, 'new').name, 'a');
});

test('KTD2: at equal conversations and streams, the most quota headroom wins', () => {
  const am = mgr([oauth('a'), oauth('b'), oauth('c')], { affinity: AFFINITY });
  bucket(am, 0, 'unified7d', 0.5, 10);
  bucket(am, 1, 'unified7d', 0.2, 10);
  bucket(am, 2, 'unified7d', 0.7, 10);
  assert.equal(serve(am, 'new').name, 'b');
});

test('KTD2: the five-hour window counts toward quota headroom', () => {
  const am = mgr([oauth('a'), oauth('b')], { affinity: AFFINITY });
  bucket(am, 0, 'unified7d', 0.1, 10);
  bucket(am, 1, 'unified7d', 0.3, 10);
  // 'a' has the weekly room but its five-hour window is nearly spent.
  bucket(am, 0, 'unified5h', 0.9, 2);
  bucket(am, 1, 'unified5h', 0.1, 2);
  assert.equal(serve(am, 'new').name, 'b');
});

test('KTD2: priority still ranks ahead of headroom for a new placement', () => {
  const am = mgr([oauth('a', { priority: 0 }), oauth('b', { priority: 1 })], { affinity: AFFINITY });
  bucket(am, 0, 'unified7d', 0.9, 10);
  bucket(am, 1, 'unified7d', 0.1, 10);
  for (const key of ['s1', 's2', 's3']) assert.equal(serve(am, key).name, 'a');
});

test('KTD2: two new conversations on two idle accounts start on different accounts (AE1)', () => {
  const am = mgr([oauth('a'), oauth('b')], { affinity: AFFINITY });
  am.beginSession('c1');
  const one = am.getActiveAccount(new Set(), OPUS, null, 'c1');
  am.recordSession('c1', one.index, OPUS);
  const two = serve(am, 'c2');
  am.endSession('c1');
  assert.notEqual(one.index, two.index);
});

test('KTD3: with no conversation key, a request goes least-loaded and pins nothing', () => {
  const am = mgr([oauth('a'), oauth('b'), oauth('c')], { affinity: AFFINITY });
  am.recordSession('x', 0, OPUS);
  am.recordSession('y', 1, OPUS);
  bucket(am, 2, 'unified7d', 0.2, 10);
  for (let i = 0; i < 3; i++) {
    /** @type {any} */
    const decision = {};
    assert.equal(serve(am, null, decision).name, 'c', `keyless request ${i + 1} left the least-loaded account`);
    assert.equal(decision.reason, undefined);
  }
  assert.equal(am.getStatus({ sessionDetail: true }).sessions.items.length, 2);
});

test('affinity off: a keyless request keeps upstream\'s untagged rotation', () => {
  const am = mgr([oauth('a'), oauth('b'), oauth('c')]);
  am.recordSession('x', 0, OPUS);
  am.recordSession('y', 1, OPUS);
  assert.equal(serve(am, null).name, 'a');
});

test('setWeeklyAllowedExemption hot-applies affinity.enabled from a reloaded config', () => {
  const am = mgr([oauth('a', { priority: 0 }), oauth('b', { priority: 1 })]);
  am.accounts[0].status = 'exhausted';
  serve(am, 'conv-1');
  am.accounts[0].status = 'active';
  am.setWeeklyAllowedExemption({ enabled: true });
  assert.equal(serve(am, 'conv-1').name, 'b');
  am.setWeeklyAllowedExemption({ enabled: false });
  assert.equal(serve(am, 'conv-1').name, 'a');
});

test('KTD2 + KTD10: headroom reads the weekly value that gates, so an exempt account is not ranked as full', () => {
  const am = mgr([oauth('a'), oauth('b')], { affinity: AFFINITY });
  for (const i of [0, 1]) bucket(am, i, 'unified5h', 0.1, 3);
  am.accounts[0].quota.unifiedStatus = 'allowed';
  bucket(am, 0, 'unified7d', 0.99, 72);   // exempt: upstream still serves it
  bucket(am, 1, 'unified7d', 0.90, 72);   // not exempt: no 'allowed' status
  assert.equal(am._weeklyAllowedExempt(am.accounts[0]), true);
  assert.equal(am._weeklyAllowedExempt(am.accounts[1]), false);
  assert.ok(am._quotaHeadroom(am.accounts[0], OPUS) > am._quotaHeadroom(am.accounts[1], OPUS),
    `exempt a ${am._quotaHeadroom(am.accounts[0], OPUS)} vs b ${am._quotaHeadroom(am.accounts[1], OPUS)}`);
  assert.equal(serve(am, 'new-conv').name, 'a', 'the new conversation goes to the account with real headroom');
});

test('KTD4: the server makes the manager follow its own affinity.enabled, so the two cannot disagree', async () => {
  const { createProxyServer } = await import('../src/server.js');
  const am = mgr([oauth('a')]);
  assert.equal(am.affinityEnabled, false);
  const on = createProxyServer(am, { proxy: { apiKey: 'k' }, affinity: { enabled: true, requestLog: false } });
  assert.equal(am.affinityEnabled, true);
  on.close();
  const am2 = mgr([oauth('a')], { affinity: AFFINITY });
  const off = createProxyServer(am2, { proxy: { apiKey: 'k' }, affinity: { requestLog: false } });
  assert.equal(am2.affinityEnabled, false);
  off.close();
});
