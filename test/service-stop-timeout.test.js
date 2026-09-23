import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  renderLaunchAgent, renderSystemdUnit, renderService, resolveDrainSeconds, stopTimeoutSeconds,
  DEFAULT_DRAIN_SECONDS,
} from '../src/service.js';

// KTD14: shutdown drains in-flight requests for up to `affinity.drainSeconds`.
// A service manager that SIGKILLs sooner than that cuts the drain short, so the
// generated unit files must give it at least that long.

const EXEC = { node: '/usr/local/bin/node', entry: '/usr/local/bin/teamclaude', path: '/usr/bin' };

const launchdTimeout = (plist) => {
  const m = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(plist);
  return m ? Number(m[1]) : null;
};
const systemdTimeout = (unit) => {
  const m = /^TimeoutStopSec=(\d+)$/m.exec(unit);
  return m ? Number(m[1]) : null;
};

test('the drain bound defaults to 150 seconds and reads affinity.drainSeconds', () => {
  assert.equal(DEFAULT_DRAIN_SECONDS, 150);
  assert.equal(resolveDrainSeconds({}), 150);
  assert.equal(resolveDrainSeconds(null), 150);
  assert.equal(resolveDrainSeconds({ affinity: {} }), 150);
  assert.equal(resolveDrainSeconds({ affinity: { drainSeconds: 30 } }), 30);
  assert.equal(resolveDrainSeconds({ affinity: { drainSeconds: '45' } }), 45);
  assert.equal(resolveDrainSeconds({ affinity: { drainSeconds: 0.5 } }), 0.5);
  // 0 is a real choice (no waiting), not "unset".
  assert.equal(resolveDrainSeconds({ affinity: { drainSeconds: 0 } }), 0);
  // Junk falls back to the default rather than to 0, which would drop streams.
  for (const junk of [-1, 'soon', '', null, true, Infinity]) {
    assert.equal(resolveDrainSeconds({ affinity: { drainSeconds: junk } }), 150, `junk ${String(junk)}`);
  }
});

test('the drain is independent of affinity.enabled', () => {
  assert.equal(resolveDrainSeconds({ affinity: { enabled: false, drainSeconds: 20 } }), 20);
});

test('the stop timeout covers the drain bound with a margin and is never 0', () => {
  assert.ok(stopTimeoutSeconds(150) > 150);
  assert.ok(stopTimeoutSeconds(0.5) >= 1);
  // launchd reads ExitTimeOut 0 as "wait forever"; the margin keeps it positive.
  assert.ok(stopTimeoutSeconds(0) > 0);
  assert.ok(Number.isInteger(stopTimeoutSeconds(12.3)));
});

test('the generated launchd plist carries ExitTimeOut of at least the default drain bound', () => {
  const t = launchdTimeout(renderLaunchAgent({ ...EXEC, log: '/tmp/tc.log' }));
  assert.ok(t != null, 'no ExitTimeOut in the plist');
  assert.ok(t >= DEFAULT_DRAIN_SECONDS, `ExitTimeOut ${t} < drain ${DEFAULT_DRAIN_SECONDS}`);
});

test('the generated systemd unit carries TimeoutStopSec of at least the default drain bound', () => {
  const t = systemdTimeout(renderSystemdUnit({ ...EXEC }));
  assert.ok(t != null, 'no TimeoutStopSec in the unit');
  assert.ok(t >= DEFAULT_DRAIN_SECONDS, `TimeoutStopSec ${t} < drain ${DEFAULT_DRAIN_SECONDS}`);
  // In [Service], where systemd reads it.
  const unit = renderSystemdUnit({ ...EXEC });
  assert.ok(unit.indexOf('TimeoutStopSec=') > unit.indexOf('[Service]'));
  assert.ok(unit.indexOf('TimeoutStopSec=') < unit.indexOf('[Install]'));
});

test('a configured drain bound is carried into both unit formats', () => {
  const drainSeconds = 600;
  const plist = renderService({ kind: 'launchd', home: '/Users/x', platform: 'darwin', exec: EXEC, drainSeconds });
  const unit = renderService({ kind: 'systemd', home: '/home/x', platform: 'linux', exec: EXEC, drainSeconds });
  assert.ok(launchdTimeout(plist) >= drainSeconds);
  assert.ok(systemdTimeout(unit) >= drainSeconds);
});
