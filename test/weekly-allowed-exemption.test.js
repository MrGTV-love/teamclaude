import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager, resolveWeeklyAllowedExemption } from '../src/account-manager.js';

// KTD10 / U8: hand edit A, carried over from the founder's edited 1.0.8 behind
// `affinity.weeklyAllowedExemption` (default on). The shared 7-day utilization
// header can read ~1.0 while Anthropic still serves the account — its unified
// status is `allowed`, usually because the Sonnet weekly bucket still has room.
// Benching on the raw 7-day number then drops a healthy account from rotation.
// The exemption lifts only the SHARED weekly bucket: a family bucket that is
// itself spent still bars its own family, the 5-hour bucket still gates, and
// a `rejected` status is never overridden. With the flag off, upstream's rule
// (the higher of the family and shared weekly buckets) holds exactly.

const OPUS = 'claude-opus-5';
const FABLE = 'claude-fable-5';
const SONNET = 'claude-sonnet-4-6';
const acct = () => ({ name: 'a', type: 'apikey', apiKey: 'k' });

function managerWith(quota, opts = {}) {
  const am = new AccountManager([acct()], 0.98, opts);
  am.accounts[0].quota = { ...am.accounts[0].quota, ...quota };
  am.accounts[0].probing = false;
  return am;
}

const OFF = { affinity: { weeklyAllowedExemption: false } };

// ---------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------

test('KTD10: resolveWeeklyAllowedExemption defaults on, independent of affinity.enabled', () => {
  assert.equal(resolveWeeklyAllowedExemption(undefined), true);
  assert.equal(resolveWeeklyAllowedExemption({}), true);
  assert.equal(resolveWeeklyAllowedExemption({ affinity: {} }), true);
  assert.equal(resolveWeeklyAllowedExemption({ affinity: { enabled: false } }), true);
  assert.equal(resolveWeeklyAllowedExemption({ affinity: { enabled: true } }), true);
  assert.equal(resolveWeeklyAllowedExemption({ affinity: { weeklyAllowedExemption: true } }), true);
  assert.equal(resolveWeeklyAllowedExemption({ affinity: { weeklyAllowedExemption: false } }), false);
  // Only an explicit boolean false turns it off; junk keeps the default.
  assert.equal(resolveWeeklyAllowedExemption({ affinity: { weeklyAllowedExemption: 'no' } }), true);
  assert.equal(resolveWeeklyAllowedExemption({ affinity: null }), true);
});

test('KTD10: an AccountManager built with no affinity config has the exemption on', () => {
  const am = new AccountManager([acct()], 0.98);
  assert.equal(am.weeklyAllowedExemption, true);
  assert.equal(new AccountManager([acct()], 0.98, OFF).weeklyAllowedExemption, false);
});

// ---------------------------------------------------------------------------
// The four U8 scenarios
// ---------------------------------------------------------------------------

test('KTD10: 7-day over threshold with unified status allowed keeps the account available', () => {
  const am = managerWith({ unified7d: 0.995, unifiedStatus: 'allowed' });
  const a = am.accounts[0];
  assert.equal(am._isNearQuota(a), false);
  assert.equal(am._isNearQuota(a, OPUS), false);
  assert.equal(am._isAvailable(a, OPUS), true,
    'a healthy account the upstream still serves was benched on the raw 7-day reading');
});

test('KTD10: 7-day over threshold with the Sonnet weekly bucket under threshold keeps the account available', () => {
  // No unified status on record: the Sonnet bucket alone carries the exemption.
  const am = managerWith({ unified7d: 0.995, unified7dSonnet: 0.4 });
  const a = am.accounts[0];
  assert.equal(am._isNearQuota(a), false);
  assert.equal(am._isAvailable(a, OPUS), true);
  assert.equal(am._isAvailable(a, SONNET), true,
    'Sonnet traffic draws from a bucket with room and must still be served');
});

test('KTD10: 7-day over threshold with unified status rejected benches the account', () => {
  const am = managerWith({ unified7d: 0.995, unifiedStatus: 'rejected' });
  const a = am.accounts[0];
  assert.equal(am._isNearQuota(a, OPUS), true);
  assert.equal(am._isAvailable(a, OPUS), false);
});

test('KTD10: flag off restores the upstream rule and the allowed case benches', () => {
  const am = managerWith({ unified7d: 0.995, unifiedStatus: 'allowed' }, OFF);
  const a = am.accounts[0];
  assert.equal(am._isNearQuota(a), true);
  assert.equal(am._isNearQuota(a, OPUS), true);
  assert.equal(am._isAvailable(a, OPUS), false);
  // The Sonnet-bucket case benches too.
  const am2 = managerWith({ unified7d: 0.995, unified7dSonnet: 0.4 }, OFF);
  assert.equal(am2._isNearQuota(am2.accounts[0], OPUS), true);
});

// ---------------------------------------------------------------------------
// Boundaries the exemption must not cross
// ---------------------------------------------------------------------------

test('KTD10: the exemption never overrides a rejected status, even with Sonnet room', () => {
  const am = managerWith({ unified7d: 0.995, unified7dSonnet: 0.4, unifiedStatus: 'rejected' });
  const a = am.accounts[0];
  assert.equal(am._isNearQuota(a, OPUS), true,
    'the Sonnet-bucket exemption lifted a rejected account');
  assert.equal(am._isAvailable(a, OPUS), false);
  assert.equal(am._isAvailable(a, SONNET), false);
});

test('KTD10: a 5-hour reading over threshold still benches an allowed account', () => {
  const am = managerWith({ unified5h: 0.99, unified7d: 0.995, unified7dSonnet: 0.4, unifiedStatus: 'allowed' });
  const a = am.accounts[0];
  assert.equal(am._isNearQuota(a, OPUS), true);
  assert.equal(am._isAvailable(a, OPUS), false);
});

test('KTD10: only the exact status allowed exempts; allowed_warning does not', () => {
  const am = managerWith({ unified7d: 0.995, unifiedStatus: 'allowed_warning' });
  assert.equal(am._isNearQuota(am.accounts[0], OPUS), true);
});

test('KTD10: a spent family bucket still bars its own family while the shared bucket is exempt', () => {
  const am = managerWith({ unified7d: 0.995, unified7dFable: 1.0, unifiedStatus: 'allowed' });
  const a = am.accounts[0];
  assert.equal(am._isNearQuota(a, FABLE), true, 'a spent Fable bucket was lifted by the exemption');
  assert.equal(am._isNearQuota(a, OPUS), false);
  // Sonnet bucket spent: no Sonnet exemption, and Sonnet's own bucket bars Sonnet.
  const am2 = managerWith({ unified7d: 0.995, unified7dSonnet: 0.99, unifiedStatus: 'allowed' });
  assert.equal(am2._isNearQuota(am2.accounts[0], SONNET), true);
  assert.equal(am2._isNearQuota(am2.accounts[0], OPUS), false);
});

test('KTD10: the exempt shared bucket leaves a family request gated on its own bucket', () => {
  const am = managerWith({ unified7d: 0.995, unified7dFable: 0.2, unifiedStatus: 'allowed' });
  assert.equal(am._isNearQuota(am.accounts[0], FABLE), false);
  // Flag off: upstream's maximum over family and shared bars Fable (#175).
  const off = managerWith({ unified7d: 0.995, unified7dFable: 0.2, unifiedStatus: 'allowed' }, OFF);
  assert.equal(off._isNearQuota(off.accounts[0], FABLE), true);
});

test('KTD10: 7-day under threshold is unaffected either way', () => {
  for (const opts of [{}, OFF]) {
    const am = managerWith({ unified7d: 0.5, unifiedStatus: 'allowed_warning' }, opts);
    assert.equal(am._isNearQuota(am.accounts[0], OPUS), false);
  }
});

// ---------------------------------------------------------------------------
// Display surfaces agree with routing (the Models row, the TUI blocked tag,
// and the attached dashboard all read the same exempt flag).
// ---------------------------------------------------------------------------

test('KTD10: getStatus reports weeklySharedExempt per account, and the remote manager reads it back', async () => {
  const { RemoteAccountManager } = await import('../src/tui-remote.js');
  const on = managerWith({ unified7d: 0.99, unifiedStatus: 'allowed' });
  const off = managerWith({ unified7d: 0.99, unifiedStatus: 'allowed' }, OFF);
  assert.equal(on.getStatus().accounts[0].weeklySharedExempt, true);
  assert.equal(off.getStatus().accounts[0].weeklySharedExempt, false);
  assert.equal(on.weeklySharedExempt(on.accounts[0]), true);
  const remote = new RemoteAccountManager();
  remote.applyStatus(on.getStatus());
  assert.equal(remote.weeklySharedExempt(remote.accounts[0]), true);
});

test('KTD10: weeklyGatingUtilization drops the shared bucket only while exempt', async () => {
  const { weeklyGatingUtilization } = await import('../src/model.js');
  const q = { unified7d: 0.99, unified7dSonnet: 0.05 };
  assert.equal(weeklyGatingUtilization(q, 'unified7dSonnet', false), 0.99);
  assert.equal(weeklyGatingUtilization(q, 'unified7dSonnet', true), 0.05);
  assert.equal(weeklyGatingUtilization(q, 'unified7d', true), null);
  assert.equal(weeklyGatingUtilization(q, 'unified7d', false), 0.99);
});

test('KTD10: the TUI blocked-family tag follows the exemption', async () => {
  const { blockedFamilies } = await import('../src/tui.js');
  const q = { unified7d: 0.99, unified7dSonnet: 0.05, unified7dFable: 0.05 };
  assert.deepEqual(blockedFamilies(q, 0.98), ['Sonnet', 'Fable']);
  assert.deepEqual(blockedFamilies(q, 0.98, true), []);
  assert.deepEqual(blockedFamilies({ ...q, unified7dFable: 0.99 }, 0.98, true), ['Fable']);
});

test('KTD10: setWeeklyAllowedExemption hot-applies a reloaded flag', () => {
  const am = managerWith({ unified7d: 0.99, unifiedStatus: 'allowed' });
  assert.equal(am._isNearQuota(am.accounts[0], OPUS), false);
  am.setWeeklyAllowedExemption({ weeklyAllowedExemption: false });
  assert.equal(am._isNearQuota(am.accounts[0], OPUS), true);
  am.setWeeklyAllowedExemption(undefined);
  assert.equal(am._isNearQuota(am.accounts[0], OPUS), false);
});

// The Retry-After Claude Code obeys must name when routing frees the account,
// not the shared weekly reset the exemption already ignores.
test('KTD10: computeRetryAfter ignores the exempt shared weekly reset', async () => {
  const { computeRetryAfter } = await import('../src/server.js');
  const now = Date.now();
  const quota = {
    unified5h: 0.99, unified5hReset: new Date(now + 2 * 3600_000).toISOString(),
    unified7d: 1.0, unified7dReset: new Date(now + 3 * 86400_000).toISOString(),
    unifiedStatus: 'allowed',
  };
  const on = managerWith(quota);
  const secsOn = Number(computeRetryAfter(on, on.accounts, OPUS));
  assert.ok(secsOn > 3500 && secsOn <= 7200, `exempt account named ${secsOn}s, want about 2h`);
  const off = managerWith(quota, OFF);
  const secsOff = Number(computeRetryAfter(off, off.accounts, OPUS));
  assert.ok(secsOff > 2 * 86400, `flag off must keep upstream's 3-day answer, got ${secsOff}s`);
});

test('KTD10: weeklySharedExempt drops a stale allowed status before answering', () => {
  const am = managerWith({ unified7d: 0.99, unifiedStatus: 'allowed', unifiedStatusSeenAt: Date.now() - 60_000 }, { statusStaleMs: 1 });
  // Read first, before any routing call has cleared the stale status.
  assert.equal(am.weeklySharedExempt(am.accounts[0]), false,
    'a stale allowed status still exempted the shared weekly bucket');
  assert.equal(am._isNearQuota(am.accounts[0], OPUS), true);
});

test('KTD10: the TUI Wk bar reddens only at the cap while the shared bucket is exempt', async () => {
  const { weeklyBarThreshold } = await import('../src/tui.js');
  assert.equal(weeklyBarThreshold(0.98, null, false), 0.98, 'flag off: upstream limit');
  assert.equal(weeklyBarThreshold(0.98, null, true), null, 'exempt, no cap: never red on the threshold');
  assert.equal(weeklyBarThreshold(0.9, 0.9, true), 0.9, 'exempt with a cap: the cap still binds');
});

test('KTD10: the Models row gates Opus on its scoped weekly bucket while exempt, as routing does', async () => {
  const { renderStatus } = await import('../src/status-renderer.js');
  const am = managerWith({
    unified7d: 1.0, unifiedStatus: 'allowed', unified7dSonnet: 0.3,
    scopedWeekly: { opus: { utilization: 0.99 } },
  });
  const routable = am._isAvailable(am.accounts[0], OPUS);
  const out = renderStatus(am.getStatus(), { color: false, now: Date.now() });
  const row = out.split('\n').find(l => l.includes('Models'));
  assert.ok(row, `no Models row: ${out}`);
  const opus = row.split(/\s{2,}/).find(c => c.trim().startsWith('Opus'));
  assert.equal(opus.includes('✓'), routable, `Opus cell "${opus}" disagrees with routing (${routable})`);
});

test('KTD10: an exempt Opus ✗ names the scoped reset, never the shared weekly one', async () => {
  const { renderStatus } = await import('../src/status-renderer.js');
  const now = Date.now();
  const am = managerWith({
    unified7d: 1.0, unified7dReset: new Date(now + 24 * 3600_000).toISOString(),
    unifiedStatus: 'allowed', unified7dSonnet: 0.3,
    scopedWeekly: { opus: { utilization: 0.99, resetAt: new Date(now + 100 * 3600_000).toISOString() } },
  });
  const out = renderStatus(am.getStatus(), { color: false, now });
  const row = out.split('\n').find(l => l.includes('Models'));
  const opus = row.split(/\s{2,}/).find(c => c.trim().startsWith('Opus'));
  assert.match(opus, /Opus ✗/);
  assert.ok(!/ 1d\b|23h|24h/.test(opus), `the exempt Opus cell named the shared reset: "${opus}"`);
  assert.match(opus, /4d/, `the exempt Opus cell should name the scoped ~4d reset: "${opus}"`);
});

test('KTD10: an exempt ✗ that the shared cap also holds names the later, binding reset', async () => {
  const { renderStatus } = await import('../src/status-renderer.js');
  const now = Date.now();
  const cell = (quota, label) => {
    const am = managerWith(quota);
    am.accounts[0].maxUsage = { unified7d: 0.95 };
    const out = renderStatus(am.getStatus(), { color: false, now });
    const row = out.split('\n').find(l => l.includes('Models'));
    return row.split(/\s{2,}/).find(c => c.trim().startsWith(label));
  };
  const base = {
    unified7d: 1.0, unified7dReset: new Date(now + 100 * 3600_000).toISOString(), unifiedStatus: 'allowed',
  };
  const opus = cell({ ...base, unified7dSonnet: 0.3,
    scopedWeekly: { opus: { utilization: 0.99, resetAt: now + 24 * 3600_000 } } }, 'Opus');
  assert.match(opus, /Opus ✗ 4d/, `cap binds for ~4d: "${opus}"`);
  const sonnet = cell({ ...base, unified7dSonnet: 0.99,
    unified7dSonnetReset: new Date(now + 24 * 3600_000).toISOString() }, 'Sonnet');
  assert.match(sonnet, /Sonnet ✗ 4d/, `cap binds for ~4d: "${sonnet}"`);
});

test('KTD10: an exempt family ✗ held only by the shared cap still names its reset', async () => {
  const { renderStatus } = await import('../src/status-renderer.js');
  const now = Date.now();
  const am = managerWith({
    unified7d: 0.99, unified7dReset: new Date(now + 100 * 3600_000).toISOString(),
    unifiedStatus: 'allowed', unified7dSonnet: 0.3,
  });
  am.accounts[0].maxUsage = { unified7d: 0.9 };
  const out = renderStatus(am.getStatus(), { color: false, now });
  const row = out.split('\n').find(l => l.includes('Models'));
  const sonnet = row.split(/\s{2,}/).find(c => c.trim().startsWith('Sonnet'));
  assert.equal(am._isAvailable(am.accounts[0], SONNET), false);
  assert.match(sonnet, /Sonnet ✗ 4d/, `the shared cap holds Sonnet ~4d: "${sonnet}"`);
});

test('KTD10: an exempt family ✗ held by its own cap names that cap\x27s reset', async () => {
  const { renderStatus } = await import('../src/status-renderer.js');
  const now = Date.now();
  const am = managerWith({
    unified7d: 0.99, unified7dReset: new Date(now + 100 * 3600_000).toISOString(), unifiedStatus: 'allowed',
    unified7dSonnet: 0.5, unified7dSonnetReset: new Date(now + 30 * 3600_000).toISOString(),
  });
  am.accounts[0].maxUsage = { unified7dSonnet: 0.4 };
  const out = renderStatus(am.getStatus(), { color: false, now });
  const row = out.split('\n').find(l => l.includes('Models'));
  const sonnet = row.split(/\s{2,}/).find(c => c.trim().startsWith('Sonnet'));
  assert.equal(am._isAvailable(am.accounts[0], SONNET), false);
  assert.match(sonnet, /Sonnet ✗ 1d(5|6)h/, `the Sonnet cap holds ~30h: "${sonnet}"`);
});
