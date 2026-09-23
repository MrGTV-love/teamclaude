import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseTimeArg,
  rotatedLogFiles,
  readRecords,
  summarize,
  formatSummary,
} from '../src/log-summary.js';

// Records in the exact shape src/request-record.js#buildRecord writes. Only the
// fields the summary reads are varied; the rest keep buildRecord's defaults.
const T0 = Date.parse('2026-09-23T10:00:00.000Z');
let seq = 0;

function rec({
  at = T0 + (seq++) * 1000,
  mode = 'baseline',
  account = 'a@example.com',
  hash = null,
  pathClass = 'messages',
  status = 200,
  clientAbort = false,
  hopCount = 0,
  switchReason = null,
  kinds = {},
  inflight = 0,
  input = null,
  read = null,
  create = null,
} = {}) {
  return {
    ts: new Date(at).toISOString(),
    startedAt: new Date(at - 500).toISOString(),
    durationMs: 500,
    forkVersion: '1.1.21-affinity.0',
    routingMode: mode,
    pathClass,
    model: 'claude-test',
    conversationKeyHash: hash,
    account,
    accountUuid: null,
    status,
    clientAbort,
    attempts: 1 + hopCount,
    hopCount,
    retryCount: 0,
    queueWaitMs: 0,
    backoffStep: null,
    switchReason,
    limitKind: null,
    count429ByKind: { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 0, ...kinds },
    count429InflightAtPause: inflight,
    error: null,
    inputTokens: input,
    outputTokens: null,
    cacheReadInputTokens: read,
    cacheCreationInputTokens: create,
  };
}

test('five 429s on one of three accounts report 5 there and 0 on the others', () => {
  const records = [
    rec({ account: 'a', kinds: { throttle: 2 } }),
    rec({ account: 'a', kinds: { request_scoped: 3 } }),
    rec({ account: 'b' }),
    rec({ account: 'c' }),
  ];
  const s = summarize(records);
  const acc = s.modes.baseline.accounts;
  assert.equal(acc.a.count429, 5);
  assert.equal(acc.b.count429, 0);
  assert.equal(acc.c.count429, 0);
  assert.equal(acc.a.requests, 2);
  assert.equal(s.modes.baseline.totals429.count429, 5);
});

test('gated and not-gated 429s: 2 throttle after a pause, 1 in flight at the pause, 4 headerless', () => {
  const records = [
    rec({ account: 'a', kinds: { throttle: 1 } }),
    rec({ account: 'a', kinds: { throttle: 1 } }),
    rec({ account: 'a', kinds: { throttle: 1 }, inflight: 1 }),
    rec({ account: 'a', kinds: { request_scoped: 2 } }),
    rec({ account: 'b', kinds: { request_scoped: 2 } }),
  ];
  const t = summarize(records).modes.baseline.totals429;
  assert.equal(t.gated, 2);
  assert.equal(t.notGated, 5);
  assert.equal(t.requestScoped, 4);
  assert.equal(t.inflightAtPause, 1);
  assert.equal(t.count429, 7);
});

test('quota 429s are gated like throttles', () => {
  const t = summarize([rec({ kinds: { quota_5h: 1, quota_7d: 1 } })]).modes.baseline.totals429;
  assert.equal(t.gated, 2);
  assert.equal(t.notGated, 0);
});

test('a key served by A, then B, then B is one switch; a first placement alone is none', () => {
  const s = summarize([
    rec({ hash: 'k1', account: 'A' }),
    rec({ hash: 'k1', account: 'B' }),
    rec({ hash: 'k1', account: 'B' }),
    rec({ hash: 'k2', account: 'C' }),
  ]).modes.baseline.conversations;
  assert.equal(s.count, 2);
  assert.equal(s.switches, 1);
  assert.equal(s.withSwitch, 1);
  assert.equal(s.maxSwitches, 1);
  assert.equal(s.detours, 0);
});

test('a request that detoured is counted as a detour, not a switch', () => {
  // By switchReason (U11 sets it), and by a hop whose account the next request leaves again.
  const s = summarize([
    rec({ hash: 'k1', account: 'A' }),
    rec({ hash: 'k1', account: 'B', switchReason: 'detour_throttle' }),
    rec({ hash: 'k1', account: 'A' }),
    rec({ hash: 'k1', account: 'C', hopCount: 1 }),
    rec({ hash: 'k1', account: 'A' }),
  ]).modes.baseline.conversations;
  assert.equal(s.switches, 0);
  assert.equal(s.detours, 2);
  assert.equal(s.stayed, 1);
});

test('the share of conversations that finished on the account they started on', () => {
  const s = summarize([
    rec({ hash: 'k1', account: 'A' }),
    rec({ hash: 'k1', account: 'A' }),
    rec({ hash: 'k2', account: 'A' }),
    rec({ hash: 'k2', account: 'B' }),
    rec({ hash: 'k3', account: 'C' }),
    rec({ hash: 'k4', account: 'B' }),
  ]).modes.baseline.conversations;
  assert.equal(s.count, 4);
  assert.equal(s.stayed, 3);
  assert.equal(s.stayedShare, 0.75);
});

test('cache share (900/100/0) and (0/1000/0) is 900 / 2000 = 45%', () => {
  const c = summarize([
    rec({ read: 900, create: 100, input: 0 }),
    rec({ read: 0, create: 1000, input: 0 }),
  ]).modes.baseline.cache;
  assert.equal(c.read, 900);
  assert.equal(c.create, 1100);
  assert.equal(c.input, 0);
  assert.equal(c.share, 0.45);
});

test('cache share counts completed message requests only', () => {
  const c = summarize([
    rec({ read: 900, create: 100, input: 0 }),
    rec({ read: 0, create: 1000, input: 0 }),
    rec({ pathClass: 'count_tokens', read: 0, create: 0, input: 5000 }),
    rec({ pathClass: 'other', read: 0, create: 0, input: 5000 }),
    rec({ status: 429, read: 0, create: 0, input: 5000 }),
    rec({ clientAbort: true, status: 499, read: 0, create: 0, input: 5000 }),
  ]).modes.baseline.cache;
  assert.equal(c.share, 0.45);
  assert.equal(c.requests, 2);
});

test('count_tokens records are left out of the switch counts', () => {
  const s = summarize([
    rec({ hash: 'k1', account: 'A' }),
    rec({ hash: 'k1', account: 'B', pathClass: 'count_tokens' }),
    rec({ hash: 'k1', account: 'A' }),
    rec({ hash: 'k2', account: 'B', pathClass: 'count_tokens' }),
  ]).modes.baseline.conversations;
  assert.equal(s.count, 1);
  assert.equal(s.switches, 0);
  assert.equal(s.detours, 0);
});

test('--since 1h excludes a record from two hours ago', () => {
  const now = T0 + 3 * 3600_000;
  const since = parseTimeArg('1h', now);
  const s = summarize([
    rec({ at: now - 2 * 3600_000, account: 'old' }),
    rec({ at: now - 30 * 60_000, account: 'new' }),
  ], { since });
  assert.equal(s.records, 1);
  assert.equal(s.outsideWindow, 1);
  assert.deepEqual(Object.keys(s.modes.baseline.accounts), ['new']);
});

test('parseTimeArg reads durations and ISO times and refuses anything else', () => {
  const now = T0;
  assert.equal(parseTimeArg('30m', now), now - 30 * 60_000);
  assert.equal(parseTimeArg('6h', now), now - 6 * 3600_000);
  assert.equal(parseTimeArg('7d', now), now - 7 * 86_400_000);
  assert.equal(parseTimeArg('2026-09-23T08:00:00Z', now), Date.parse('2026-09-23T08:00:00Z'));
  assert.throws(() => parseTimeArg('yesterday', now), /--since|--until|duration|time/);
  assert.throws(() => parseTimeArg('', now));
});

test('--until bounds the window from above', () => {
  const s = summarize([
    rec({ at: T0, account: 'early' }),
    rec({ at: T0 + 3600_000, account: 'late' }),
  ], { until: T0 + 60_000 });
  assert.deepEqual(Object.keys(s.modes.baseline.accounts), ['early']);
});

test('baseline and affinity records are summarized separately', () => {
  const s = summarize([
    rec({ mode: 'baseline', account: 'a', kinds: { throttle: 1 }, read: 0, create: 100, input: 0 }),
    rec({ mode: 'affinity', account: 'a', read: 100, create: 0, input: 0 }),
    rec({ mode: 'affinity', account: 'b' }),
  ]);
  assert.equal(s.modes.baseline.requests, 1);
  assert.equal(s.modes.affinity.requests, 2);
  assert.equal(s.modes.baseline.totals429.gated, 1);
  assert.equal(s.modes.affinity.totals429.gated, 0);
  assert.equal(s.modes.baseline.cache.share, 0);
  assert.equal(s.modes.affinity.cache.share, 1);
  const text = formatSummary(s);
  assert.match(text, /baseline\s+affinity/);
  assert.match(text, /Requests\s+1\s+2/);
});

test('rotated files are read oldest first and a truncated final line is skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-logsum-'));
  const path = join(dir, 'teamclaude-requests.jsonl');
  const line = (r) => `${JSON.stringify(r)}\n`;
  await writeFile(`${path}.2`, line(rec({ account: 'oldest' })));
  await writeFile(`${path}.1`, line(rec({ account: 'middle' })) + 'not json\n');
  await writeFile(path, line(rec({ account: 'newest' })) + '{"ts":"2026-09-23T1');
  await writeFile(join(dir, 'teamclaude-requests.jsonl.bak'), line(rec({ account: 'ignored' })));

  const files = rotatedLogFiles(path);
  assert.deepEqual(files, [`${path}.2`, `${path}.1`, path]);

  const { records, skipped } = readRecords(files);
  assert.deepEqual(records.map(r => r.account), ['oldest', 'middle', 'newest']);
  assert.equal(skipped, 2);
});

test('a missing log yields no files and no records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-logsum-'));
  const path = join(dir, 'absent.jsonl');
  assert.deepEqual(rotatedLogFiles(path), []);
  assert.deepEqual(readRecords([]), { records: [], skipped: 0, outsideWindow: 0 });
  assert.equal(formatSummary(summarize([])), 'no records');
});

test('the readable table never prints a conversation hash', () => {
  const text = formatSummary(summarize([
    rec({ hash: 'deadbeefcafe0001', account: 'A' }),
    rec({ hash: 'deadbeefcafe0001', account: 'B' }),
  ]));
  assert.doesNotMatch(text, /deadbeefcafe0001/);
});

test('429s are charged to the account that returned them when the record says so', () => {
  const r = rec({ account: 'z', hopCount: 2, kinds: { throttle: 1, request_scoped: 1 }, inflight: 1 });
  r.count429ByAccount = {
    x: { quota_5h: 0, quota_7d: 0, throttle: 1, request_scoped: 0, inflightAtPause: 1 },
    y: { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 1, inflightAtPause: 0 },
  };
  const acc = summarize([r]).modes.baseline.accounts;
  assert.equal(acc.x.count429, 1);
  assert.equal(acc.x.notGated, 1, 'the in-flight throttle on x is not gated');
  assert.equal(acc.y.count429, 1);
  assert.equal(acc.y.requestScoped, 1);
  assert.equal(acc.z.count429, 0, 'the serving account returned no 429');
  assert.equal(acc.z.requests, 1);
});

test('a mixed record: a headerless 429 in flight plus a throttle sent after the pause is 1 gated, 1 not gated', () => {
  const r = rec({ account: 'y', hopCount: 1, kinds: { request_scoped: 1, throttle: 1 }, inflight: 0 });
  r.count429ByAccount = {
    x: { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 1, inflightAtPause: 0 },
    y: { quota_5h: 0, quota_7d: 0, throttle: 1, request_scoped: 0, inflightAtPause: 0 },
  };
  const m = summarize([r]).modes.baseline;
  assert.equal(m.totals429.gated, 1);
  assert.equal(m.totals429.notGated, 1);
});

test('account names that shadow Object.prototype are ordinary accounts', () => {
  const records = ['__proto__', 'constructor', 'toString'].map(account => rec({ account, kinds: { throttle: 1 } }));
  records[0].count429ByAccount = JSON.parse('{"__proto__":{"throttle":1}}');
  const s = summarize(records);
  const acc = s.modes.baseline.accounts;
  assert.equal(Object.hasOwn(acc, 'constructor') && acc.constructor.requests, 1);
  assert.equal(Object.hasOwn(acc, 'toString') && acc.toString.requests, 1);
  assert.equal(Object.hasOwn(acc, '__proto__') && acc['__proto__'].count429, 1);
  assert.equal(/** @type {any} */ ({}).requests, undefined, 'Object.prototype was written to');
  assert.doesNotThrow(() => formatSummary(s, { files: [], skipped: 0 }));
});

test('a date-only --since is local midnight, and a date-only --until is the end of that local day', () => {
  assert.equal(parseTimeArg('2026-09-22'), new Date(2026, 8, 22).getTime());
  assert.equal(parseTimeArg('2026-09-22', Date.now(), { endOfDay: true }), new Date(2026, 8, 23).getTime() - 1);
  assert.equal(parseTimeArg('2026-09-22T00:00'), new Date(2026, 8, 22).getTime());
});

test('readRecords drops records outside the window as it parses, and counts them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-ls-win-'));
  const file = join(dir, 'r.jsonl');
  const inside = rec({ at: T0 });
  const before = rec({ at: T0 - 3_600_000 });
  await writeFile(file, [before, inside].map(r => JSON.stringify(r)).join('\n') + '\n');
  const out = readRecords([file], { since: T0 - 60_000 });
  assert.equal(out.records.length, 1);
  assert.equal(out.outsideWindow, 1);
});

test('a calendar date that does not exist is refused, not rolled over', () => {
  assert.throws(() => parseTimeArg('2026-02-30'));
  assert.throws(() => parseTimeArg('2026-13-01'));
  assert.equal(parseTimeArg('2028-02-29'), new Date(2028, 1, 29).getTime());
});

test('a date-time on a day not on the calendar is refused too', () => {
  for (const v of ['2026-02-30T10:00', '2026-02-30T10:00Z', '2026-04-31 09:00']) {
    assert.throws(() => parseTimeArg(v), /calendar/, v);
  }
  assert.equal(parseTimeArg('2028-02-29T10:00'), new Date(2028, 1, 29, 10, 0).getTime());
});
