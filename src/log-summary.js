// `teamclaude log summary` (R11, KTD12): read the per-request JSONL log that
// src/request-record.js writes and report, split by routing mode, the figures
// the Success Criteria are measured on — 429s per account (gated apart from
// not gated), switches per conversation, the share of conversations that
// finished on the account they started on, and the cache-read share.
//
// Read-only and pure apart from the file reads: the CLI wrapper in index.js
// resolves the log path the server writes to and hands it here.
//
// Nothing is printed that the record does not hold, and the readable table
// never prints a conversation hash — only counts derived from them.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { safeLine } from './safe-text.js';

/** @typedef {'baseline'|'affinity'} RoutingMode */
/** @typedef {{quota_5h: number, quota_7d: number, throttle: number, request_scoped: number}} KindCounts */

/**
 * 429 figures. `gated` are throttle or quota 429s on a request sent after the
 * account's current hold began — the ones routing can prevent and the Success
 * Criteria count. `notGated` = `requestScoped` (headerless) + `inflightAtPause`
 * (sent before the hold began).
 * @typedef {object} Count429
 * @property {number} count429
 * @property {number} gated
 * @property {number} notGated
 * @property {number} requestScoped
 * @property {number} inflightAtPause
 * @property {KindCounts} byKind
 */

/**
 * @typedef {object} ModeSummary
 * @property {number} requests
 * @property {Record<string, Count429 & {requests: number}>} accounts keyed by account label
 * @property {Count429} totals429
 * @property {{count: number, switches: number, detours: number, withSwitch: number, maxSwitches: number,
 *   meanSwitches: number|null, stayed: number, stayedShare: number|null}} conversations
 * @property {{requests: number, read: number, create: number, input: number, share: number|null}} cache
 */

/**
 * @typedef {object} Summary
 * @property {string|null} since ISO, or null for unbounded
 * @property {string|null} until
 * @property {string|null} first ts of the earliest record in the window
 * @property {string|null} last  ts of the latest record in the window
 * @property {number} records     records inside the window
 * @property {number} outsideWindow
 * @property {Record<RoutingMode, ModeSummary>} modes
 */

export const MODES = /** @type {const} */ (['baseline', 'affinity']);

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/**
 * `--since` / `--until`: a duration back from `now` (30m, 6h, 7d) or an
 * ISO-8601 time. A time without an offset is local, a bare date included (its
 * local midnight, or with `endOfDay` the last millisecond of that local day, so
 * `--until 2026-09-22` includes the 22nd). Throws on anything else.
 * @param {string} value
 * @param {number} [now]
 * @param {{endOfDay?: boolean}} [opts]
 * @returns {number} epoch ms
 */
export function parseTimeArg(value, now = Date.now(), { endOfDay = false } = {}) {
  const v = typeof value === 'string' ? value.trim() : '';
  const dur = /^(\d+(?:\.\d+)?)([smhdw])$/.exec(v);
  if (dur) return now - Number(dur[1]) * UNIT_MS[/** @type {keyof typeof UNIT_MS} */ (dur[2])];
  // Date rolls 2026-02-30 over to March 2 (bare or with a time); a day not on
  // the calendar is refused. Checked in UTC so the time zone cannot move it.
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (ymd) {
    const [y, m, d] = [Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])];
    const u = new Date(Date.UTC(y, m, d));
    if (u.getUTCFullYear() !== y || u.getUTCMonth() !== m || u.getUTCDate() !== d) {
      throw new Error(`not a calendar date: ${JSON.stringify(safeLine(v, 40))}`);
    }
    // Date.parse reads a bare date as UTC midnight; the help promises local.
    if (v.length === 10) return endOfDay ? new Date(y, m, d + 1).getTime() - 1 : new Date(y, m, d).getTime();
  }
  // An ISO date or date-time only: Date.parse alone would accept "1" or "May".
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v)) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  throw new Error(`not a duration (30m, 6h, 7d) or an ISO time: ${JSON.stringify(safeLine(v, 40))}`);
}

/**
 * The live log and its rotated siblings, oldest first: `<path>.N` … `<path>.1`,
 * then `<path>`. Only files that exist; `[]` when none does.
 * @param {string} path
 * @returns {string[]}
 */
export function rotatedLogFiles(path) {
  const dir = dirname(path);
  const base = basename(path);
  /** @type {{n: number, file: string}[]} */
  const rotated = [];
  let names = [];
  try { names = readdirSync(dir); } catch { names = []; }
  for (const name of names) {
    if (!name.startsWith(`${base}.`)) continue;
    const suffix = name.slice(base.length + 1);
    if (/^[1-9]\d*$/.test(suffix)) rotated.push({ n: Number(suffix), file: join(dir, name) });
  }
  rotated.sort((a, b) => b.n - a.n);
  const files = rotated.map(r => r.file);
  if (existsSync(path)) files.push(path);
  return files;
}

/**
 * Parse every line of every file in order. A line that is not a JSON object
 * with a parseable `ts` — a truncated last line, a partial write, stray text —
 * is skipped and counted, never fatal. An unreadable file is skipped whole.
 * Records outside `since`/`until` (on `ts`, inclusive) are dropped as they are
 * parsed and counted, so memory holds one file's text plus the window's
 * records, not every file at once (the defaults allow 6 x 50 MiB).
 * @param {string[]} files
 * @param {{since?: number|null, until?: number|null}} [window]
 * @returns {{records: object[], skipped: number, outsideWindow: number}}
 */
export function readRecords(files, { since = null, until = null } = {}) {
  /** @type {object[]} */
  const records = [];
  let skipped = 0;
  let outsideWindow = 0;
  for (const file of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let rec = null;
      try { rec = JSON.parse(line); } catch { rec = null; }
      const ts = rec && typeof rec === 'object' && !Array.isArray(rec) ? Date.parse(rec.ts) : NaN;
      if (!Number.isFinite(ts)) { skipped += 1; continue; }
      if ((since != null && ts < since) || (until != null && ts > until)) { outsideWindow += 1; continue; }
      records.push(rec);
    }
  }
  return { records, skipped, outsideWindow };
}

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/** @returns {Count429} */
function emptyCount429() {
  return { count429: 0, gated: 0, notGated: 0, requestScoped: 0, inflightAtPause: 0, byKind: { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 0 } };
}

/**
 * One record's 429s. The in-flight-at-pause count is taken out of the
 * throttle/quota total (a request_scoped 429 has no hold to be in flight at),
 * so gated + notGated always equals the total.
 * @param {any} rec
 * @returns {Count429}
 */
function count429Of(rec) {
  const k = rec.count429ByKind && typeof rec.count429ByKind === 'object' ? rec.count429ByKind : {};
  const byKind = { quota_5h: num(k.quota_5h), quota_7d: num(k.quota_7d), throttle: num(k.throttle), request_scoped: num(k.request_scoped) };
  const holdKinds = byKind.quota_5h + byKind.quota_7d + byKind.throttle;
  const inflightAtPause = Math.min(num(rec.count429InflightAtPause), holdKinds);
  const gated = holdKinds - inflightAtPause;
  return {
    count429: holdKinds + byKind.request_scoped,
    gated,
    notGated: byKind.request_scoped + inflightAtPause,
    requestScoped: byKind.request_scoped,
    inflightAtPause,
    byKind,
  };
}

/** @param {Count429} into @param {Count429} add */
function addCount429(into, add) {
  into.count429 += add.count429;
  into.gated += add.gated;
  into.notGated += add.notGated;
  into.requestScoped += add.requestScoped;
  into.inflightAtPause += add.inflightAtPause;
  for (const kind of /** @type {(keyof KindCounts)[]} */ (Object.keys(into.byKind))) into.byKind[kind] += add.byKind[kind];
}

const accountLabel = (rec) => (typeof rec.account === 'string' && rec.account !== '' ? rec.account : '(none)');
const timeOf = (rec) => {
  const started = Date.parse(rec.startedAt);
  return Number.isFinite(started) ? started : Date.parse(rec.ts);
};

/**
 * Switches, detours and start-account retention over one mode's `messages`
 * records that carry a conversation hash and a served account.
 *
 * A switch is a change of served account after the conversation's first
 * placement. A change is a detour instead — the pin did not move — when the
 * record says so (`switchReason` naming a detour, set from U11), or when the
 * request hopped (`hopCount > 0`) and the conversation's next request is back
 * on the pinned account.
 * @param {any[]} records
 */
function conversationFigures(records) {
  /** @type {Map<string, any[]>} */
  const byKey = new Map();
  for (const rec of records) {
    if (rec.pathClass !== 'messages') continue;
    if (typeof rec.conversationKeyHash !== 'string' || rec.conversationKeyHash === '') continue;
    if (typeof rec.account !== 'string' || rec.account === '') continue;
    const list = byKey.get(rec.conversationKeyHash);
    if (list) list.push(rec); else byKey.set(rec.conversationKeyHash, [rec]);
  }
  let switches = 0;
  let detours = 0;
  let withSwitch = 0;
  let maxSwitches = 0;
  let stayed = 0;
  for (const list of byKey.values()) {
    list.sort((a, b) => timeOf(a) - timeOf(b));
    const start = list[0].account;
    let pinned = start;
    let n = 0;
    for (let i = 1; i < list.length; i++) {
      const rec = list[i];
      if (rec.account === pinned) continue;
      const next = list[i + 1];
      const namedDetour = typeof rec.switchReason === 'string' && /detour/i.test(rec.switchReason);
      const hopAndBack = num(rec.hopCount) > 0 && next != null && next.account === pinned;
      if (namedDetour || hopAndBack) { detours += 1; continue; }
      n += 1;
      pinned = rec.account;
    }
    switches += n;
    if (n > 0) withSwitch += 1;
    if (n > maxSwitches) maxSwitches = n;
    if (pinned === start) stayed += 1;
  }
  const count = byKey.size;
  return {
    count,
    switches,
    detours,
    withSwitch,
    maxSwitches,
    meanSwitches: count > 0 ? switches / count : null,
    stayed,
    stayedShare: count > 0 ? stayed / count : null,
  };
}

/**
 * Cache-read share over completed `messages` requests: a 2xx the client read
 * to the end. count_tokens and other paths never touch a cache.
 * @param {any[]} records
 */
function cacheFigures(records) {
  let requests = 0;
  let read = 0;
  let create = 0;
  let input = 0;
  for (const rec of records) {
    if (rec.pathClass !== 'messages') continue;
    if (!(rec.status >= 200 && rec.status < 300) || rec.clientAbort) continue;
    requests += 1;
    read += num(rec.cacheReadInputTokens);
    create += num(rec.cacheCreationInputTokens);
    input += num(rec.inputTokens);
  }
  const denom = read + create + input;
  return { requests, read, create, input, share: denom > 0 ? read / denom : null };
}

/**
 * @param {any[]} records one mode's records
 * @returns {ModeSummary}
 */
function summarizeMode(records) {
  // No prototype: keys are account names, which the operator chooses, so
  // '__proto__' or 'constructor' must be an ordinary account.
  /** @type {ModeSummary['accounts']} */
  const accounts = Object.create(null);
  const totals429 = emptyCount429();
  const accountEntry = (label) => (Object.hasOwn(accounts, label) ? accounts[label] : (accounts[label] = { requests: 0, ...emptyCount429() }));
  for (const rec of records) {
    accountEntry(accountLabel(rec)).requests += 1;
    addCount429(totals429, count429Of(rec));
    // Each 429 belongs to the account that returned it. A record that says so
    // (count429ByAccount) is split by it; an older record without it is
    // charged to the serving account, the best it can say.
    const byAccount = rec.count429ByAccount && typeof rec.count429ByAccount === 'object' ? rec.count429ByAccount : null;
    if (byAccount) {
      for (const [who, c] of Object.entries(byAccount)) {
        if (!c || typeof c !== 'object') continue;
        addCount429(accountEntry(who), count429Of({ count429ByKind: c, count429InflightAtPause: c.inflightAtPause }));
      }
    } else {
      addCount429(accountEntry(accountLabel(rec)), count429Of(rec));
    }
  }
  return {
    requests: records.length,
    accounts,
    totals429,
    conversations: conversationFigures(records),
    cache: cacheFigures(records),
  };
}

/**
 * @param {any[]} records as `readRecords` returned them
 * @param {{since?: number|null, until?: number|null}} [window] epoch ms bounds on `ts`, inclusive
 * @returns {Summary}
 */
export function summarize(records, { since = null, until = null } = {}) {
  /** @type {Record<RoutingMode, any[]>} */
  const byMode = { baseline: [], affinity: [] };
  let outsideWindow = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const rec of records) {
    const t = Date.parse(rec.ts);
    if ((since != null && t < since) || (until != null && t > until)) { outsideWindow += 1; continue; }
    byMode[rec.routingMode === 'affinity' ? 'affinity' : 'baseline'].push(rec);
    if (t < first) first = t;
    if (t > last) last = t;
  }
  const inWindow = byMode.baseline.length + byMode.affinity.length;
  return {
    since: since != null ? new Date(since).toISOString() : null,
    until: until != null ? new Date(until).toISOString() : null,
    first: inWindow > 0 ? new Date(first).toISOString() : null,
    last: inWindow > 0 ? new Date(last).toISOString() : null,
    records: inWindow,
    outsideWindow,
    modes: { baseline: summarizeMode(byMode.baseline), affinity: summarizeMode(byMode.affinity) },
  };
}

// ── rendering ───────────────────────────────────────────────

const pad2 = (n) => String(n).padStart(2, '0');

/** `YYYY-MM-DD HH:MM` in the local time zone. @param {string|null} iso */
function localTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);

const LABEL_W = 30;
const COL_W = 12;

/** @param {string} label @param {string[]} cells */
function row(label, cells) {
  return label.padEnd(LABEL_W) + cells.map(c => c.padStart(COL_W)).join('');
}

/**
 * The readable table: one column per routing mode. "no records" when the
 * window holds none.
 * @param {Summary} s
 * @param {{files?: string[], skipped?: number}} [source]
 * @returns {string}
 */
export function formatSummary(s, { files = [], skipped = 0 } = {}) {
  if (s.records === 0) return 'no records';
  const m = MODES.map(mode => s.modes[mode]);
  const cells = (fn) => m.map(fn);
  const lines = [];
  lines.push(`Request log summary, ${localTime(s.since ?? s.first)} to ${localTime(s.until ?? s.last)} (local time)`);
  lines.push('');
  lines.push(row('', [...MODES]));
  lines.push(row('Requests', cells(x => String(x.requests))));
  lines.push(row('Conversations', cells(x => String(x.conversations.count))));
  lines.push(row('Switches', cells(x => String(x.conversations.switches))));
  lines.push(row('  conversations with a switch', cells(x => String(x.conversations.withSwitch))));
  lines.push(row('  most in one conversation', cells(x => String(x.conversations.maxSwitches))));
  lines.push(row('  per conversation (mean)', cells(x => (x.conversations.meanSwitches == null ? '—' : x.conversations.meanSwitches.toFixed(2)))));
  lines.push(row('Detours', cells(x => String(x.conversations.detours))));
  lines.push(row('Finished on start account', cells(x => pct(x.conversations.stayedShare))));
  lines.push(row('Cache-read share', cells(x => pct(x.cache.share))));
  lines.push(row('429s gated', cells(x => String(x.totals429.gated))));
  lines.push(row('429s not gated', cells(x => String(x.totals429.notGated))));
  lines.push(row('  request_scoped', cells(x => String(x.totals429.requestScoped))));
  lines.push(row('  in flight at pause', cells(x => String(x.totals429.inflightAtPause))));

  const labels = [...new Set(m.flatMap(x => Object.keys(x.accounts)))].sort();
  lines.push('');
  lines.push(row('Per account', [...MODES]));
  for (const label of labels) {
    const acc = (x) => (Object.hasOwn(x.accounts, label) ? x.accounts[label] : { requests: 0, ...emptyCount429() });
    lines.push(safeLine(label, LABEL_W * 2));
    lines.push(row('  requests', cells(x => String(acc(x).requests))));
    lines.push(row('  429s', cells(x => String(acc(x).count429))));
    lines.push(row('  429s gated', cells(x => String(acc(x).gated))));
    lines.push(row('  429s not gated', cells(x => String(acc(x).notGated))));
    lines.push(row('    request_scoped', cells(x => String(acc(x).requestScoped))));
    lines.push(row('    in flight at pause', cells(x => String(acc(x).inflightAtPause))));
  }

  lines.push('');
  const footer = [`${s.records} records`];
  if (s.outsideWindow > 0) footer.push(`${s.outsideWindow} outside the window`);
  if (files.length) footer.push(`${files.length} file${files.length === 1 ? '' : 's'}`);
  if (skipped > 0) footer.push(`skipped ${skipped} unreadable line${skipped === 1 ? '' : 's'}`);
  lines.push(footer.join(', '));
  lines.push('Requests count on the account that served them; each 429 on the account that returned it.');
  return lines.join('\n');
}

export const LOG_SUMMARY_USAGE = [
  'Usage: teamclaude log summary [--since <dur|iso>] [--until <dur|iso>] [--path <file>] [--json]',
  '',
  'Summarize the per-request log: 429s per account (gated apart from not gated),',
  'switches per conversation, conversations kept on their start account, and the',
  'cache-read share, one column per routing mode. Durations: 30m, 6h, 7d.',
].join('\n');

/**
 * The CLI body, `argv` being everything after `log`. Returns the exit code.
 * @param {string[]} argv
 * @param {object} opts
 * @param {string|null} opts.defaultPath the log the server writes (resolveRequestLog)
 * @param {number} [opts.now]
 * @param {(s: string) => void} [opts.out]
 * @param {(s: string) => void} [opts.err]
 * @returns {number}
 */
export function runLogSummary(argv, { defaultPath, now = Date.now(), out = (x) => console.log(x), err = (x) => console.error(x) }) {
  if (argv[0] !== 'summary') { err(LOG_SUMMARY_USAGE); return 1; }
  let since = null;
  let until = null;
  let path = defaultPath;
  let json = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { json = true; continue; }
    if (a === '--since' || a === '--until' || a === '--path') {
      const v = argv[i + 1];
      if (v === undefined) { err(`${a} needs a value\n${LOG_SUMMARY_USAGE}`); return 1; }
      i += 1;
      if (a === '--path') { path = v; continue; }
      try {
        if (a === '--since') since = parseTimeArg(v, now); else until = parseTimeArg(v, now, { endOfDay: true });
      } catch (e) {
        err(`${a}: ${/** @type {Error} */ (e).message}\n${LOG_SUMMARY_USAGE}`);
        return 1;
      }
      continue;
    }
    err(`Unknown option: ${safeLine(a, 40)}\n${LOG_SUMMARY_USAGE}`);
    return 1;
  }
  if (since != null && until != null && since > until) {
    err(`--since is after --until\n${LOG_SUMMARY_USAGE}`);
    return 1;
  }
  const files = path ? rotatedLogFiles(path) : [];
  const { records, skipped, outsideWindow } = readRecords(files, { since, until });
  const summary = summarize(records, { since, until });
  summary.outsideWindow += outsideWindow;
  if (json) out(JSON.stringify({ ...summary, files, skipped }, null, 2));
  else out(formatSummary(summary, { files, skipped }));
  return 0;
}
