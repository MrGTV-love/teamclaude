// The per-request JSONL record (R10, R12, KTD13).
//
// One line per CLIENT request, never per hop: the listener builds one context
// object when a request arrives, forwardRequest and its hops fill it in, and
// exactly one of the listener's exits writes it (the request `finally`, the
// early refusals — dot-segment 400, egress 503, unknown-pin 404s — the
// blocked-model return, the 413 return, the outer catch).
//
// Redaction is by construction, not by scrubbing. `buildRecord` copies a fixed
// list of fields off the context and nothing else, so whatever a later unit
// hangs on the context — a header, a body, a token — cannot reach the file
// unless someone adds it to that list. The conversation key goes out as a
// truncated SHA-256, and an error body contributes only its type, code and
// request id, each held to a token charset: the free-text message is where
// upstream echoes prompt text back, so it is never kept.
//
// The writer is deliberately synchronous: a record is a few hundred bytes,
// written once per request, and a sync append keeps rotation exact (no write
// can land in a file after it was renamed) with no queue to drain on exit.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** The kinds of limit a 429 can name (R12; the plan's 429 decision table). */
export const LIMIT_KINDS = Object.freeze(['quota_5h', 'quota_7d', 'throttle', 'request_scoped']);

/** at429 keeps this many entries; the counts above still see every 429. */
const AT429_MAX = 16;

/** @typedef {'quota_5h'|'quota_7d'|'throttle'|'request_scoped'} LimitKind */
/** @typedef {'messages'|'count_tokens'|'other'} PathClass */

/**
 * The per-request context. Created once per client request by
 * `createRequestContext`; later units fill the fields they own:
 * U4 sets `limitKind`, `backoffStep` and refines `count429InflightAtPause`,
 * U11/U12 set `switchReason`. Only the fields `buildRecord` copies are written.
 *
 * @typedef {object} RequestContext
 * @property {number} startedAt        epoch ms the request arrived
 * @property {string|null} account     served account's label (config name) — never a token
 * @property {string|null} accountUuid served account's uuid, when known
 * @property {number|null} lastAccountIndex internal: the account of the latest attempt
 * @property {number} attempts         upstream attempts made (every hop and retry)
 * @property {number} hopCount         times the request moved to a different account
 * @property {number} retryCount       highest retry ordinal forwardRequest reached
 * @property {number} queueWaitMs      total time spent waiting for admission
 * @property {number|null} backoffStep U4's ladder step, null until U4
 * @property {string|null} switchReason why the request (or pin) moved, if it did
 * @property {LimitKind|null} limitKind kind of the latest 429 met
 * @property {Record<LimitKind, number>} count429ByKind 429s met across all hops, by kind
 * @property {number} count429InflightAtPause 429s that hit a request sent before
 *   that account's current hold began — a throttle pause or a quota hold
 *   (routing cannot prevent these)
 * @property {Record<string, Record<LimitKind|'inflightAtPause', number>>} count429ByAccount
 *   the same 429s, charged to the account that returned each one (the Success
 *   Criteria are per account, and a hop's 429 is not the serving account's)
 * @property {{account: string|null, kind: LimitKind, streams: number|null, remaining: Record<string, number>}[]} at429
 *   per 429 met (first AT429_MAX): the attempt's account, its stream count,
 *   and the numeric anthropic-ratelimit-*-remaining values (KTD11)
 * @property {'baseline'|'affinity'} routingMode affinity.enabled off/on (KTD12)
 * @property {string|null} forkVersion package version
 * @property {PathClass} pathClass
 * @property {string|null} model       requested model id
 * @property {number|null} status      final status the client got (499 = client left)
 * @property {boolean} clientAbort     the client went away before the answer ended
 * @property {{type: string|null, code: string|null, requestId: string|null}|null} error
 *   last upstream error body seen; written only when the final status is >= 400
 * @property {number|null} inputTokens
 * @property {number|null} outputTokens
 * @property {number|null} cacheReadInputTokens
 * @property {number|null} cacheCreationInputTokens
 * @property {string|null} conversationKeyHash truncated SHA-256 of the pin key
 * @property {boolean} written         internal: the one record has been written
 */

/**
 * @param {object} [opts]
 * @param {'baseline'|'affinity'} [opts.routingMode]
 * @param {string|null} [opts.forkVersion]
 * @param {string} [opts.path] the request path, for the path class
 * @param {string|null} [opts.conversationKey] raw pin key; only its hash is kept
 * @param {number} [opts.now]
 * @returns {RequestContext}
 */
export function createRequestContext({ routingMode = 'baseline', forkVersion = null, path = '', conversationKey = null, now = Date.now() } = {}) {
  return {
    startedAt: now,
    account: null,
    accountUuid: null,
    lastAccountIndex: null,
    attempts: 0,
    hopCount: 0,
    retryCount: 0,
    queueWaitMs: 0,
    backoffStep: null,
    switchReason: null,
    limitKind: null,
    count429ByKind: { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 0 },
    count429InflightAtPause: 0,
    // No prototype: keys are account names, which the operator chooses.
    count429ByAccount: Object.create(null),
    at429: [],
    routingMode: routingMode === 'affinity' ? 'affinity' : 'baseline',
    forkVersion,
    pathClass: classifyPath(path),
    model: null,
    status: null,
    clientAbort: false,
    error: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    conversationKeyHash: hashConversationKey(conversationKey),
    written: false,
  };
}

/**
 * Truncated SHA-256 of a conversation key: enough to group one conversation's
 * records, never enough to recover the key. Null when there is no key.
 * @param {string|null|undefined} key
 */
export function hashConversationKey(key) {
  if (typeof key !== 'string' || key === '') return null;
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * count_tokens gets its own class so the summary can leave it out of cache and
 * switch counts: it sizes a prompt, it never reads or writes a cache.
 * @param {string|null|undefined} path already classification-normalised when it matters
 * @returns {PathClass}
 */
export function classifyPath(path) {
  const p = String(path || '').split('?')[0];
  if (p === '/v1/messages/count_tokens') return 'count_tokens';
  if (p === '/v1/messages') return 'messages';
  return 'other';
}

/**
 * Map upstream 1.1.21's existing 429 reading onto the plan's limit kinds. U4
 * refines the policy; this only names what the headers already say.
 *
 * @param {Record<string, string>} rateLimitHeaders the `anthropic-ratelimit-*` / `x-codex-*` headers
 * @param {object} [opts]
 * @param {boolean} [opts.retryAfterPresent]
 * @param {string[]} [opts.spentCodexWindows] labels from codexSpentWindows
 * @returns {LimitKind}
 */
export function classify429Kind(rateLimitHeaders, { retryAfterPresent = false, spentCodexWindows = [] } = {}) {
  const rl = rateLimitHeaders || {};
  // The 5-hour window first: with both spent it is the one that binds now.
  if (rl['anthropic-ratelimit-unified-5h-status'] === 'rejected' || spentCodexWindows.includes('5h')) return 'quota_5h';
  if (rl['anthropic-ratelimit-unified-7d-status'] === 'rejected'
    || rl['anthropic-ratelimit-unified-7d_oi-status'] === 'rejected'
    || spentCodexWindows.some(w => w === 'weekly' || w.endsWith(' weekly'))) return 'quota_7d';
  // Upstream's own test for a request-scoped refusal: no retry-after and no
  // rate-limit header at all. A throttle always carries the headers.
  if (!retryAfterPresent && Object.keys(rl).length === 0) return 'request_scoped';
  return 'throttle';
}

/**
 * Count one 429 met by this request.
 * @param {RequestContext} rc
 * @param {LimitKind} kind
 * @param {{inflightAtPause?: boolean, streams?: number|null, headers?: Record<string, string>}} [opts]
 *   `streams`, `headers`: KTD11 logs the account's stream count and every
 *   anthropic-ratelimit-*-remaining value on each 429, to tell a concurrency
 *   limit from a tokens-per-minute one when tuning the stream cap.
 */
export function note429(rc, kind, { inflightAtPause = false, streams = null, headers = {} } = {}) {
  if (!rc) return;
  if (rc.at429.length < AT429_MAX) {
    /** @type {Record<string, number>} */
    const remaining = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const m = /^anthropic-ratelimit-([a-z0-9-]{1,40})-remaining$/.exec(k);
      const n = Number(v);
      if (m && v !== '' && Number.isFinite(n)) remaining[m[1]] = n;
    }
    rc.at429.push({ account: rc.account, kind, streams: Number.isFinite(streams) ? streams : null, remaining });
  }
  rc.limitKind = kind;
  rc.count429ByKind[kind] = (rc.count429ByKind[kind] || 0) + 1;
  // Only a throttle or quota 429 can hit a request sent before a hold began
  // (the Success Criteria's not-gated case); a headerless 429 is not gated on
  // its own, so counting it here too would count it twice.
  if (kind === 'request_scoped') inflightAtPause = false;
  if (inflightAtPause) rc.count429InflightAtPause += 1;
  // The attempt's account: noteAttempt runs before each send.
  const who = rc.account ?? '(none)';
  const entry = rc.count429ByAccount[who]
    || (rc.count429ByAccount[who] = { quota_5h: 0, quota_7d: 0, throttle: 0, request_scoped: 0, inflightAtPause: 0 });
  entry[kind] = (entry[kind] || 0) + 1;
  if (inflightAtPause) entry.inflightAtPause += 1;
}

/**
 * Note one upstream attempt on `account`. A hop is a change of serving account;
 * a same-account retry is an attempt, not a hop.
 * @param {RequestContext} rc
 * @param {{index: number, name?: string, accountUuid?: string|null}} account
 * @param {number} retryCount forwardRequest's retry ordinal for this attempt
 */
export function noteAttempt(rc, account, retryCount) {
  if (!rc || !account) return;
  if (rc.lastAccountIndex != null && rc.lastAccountIndex !== account.index) rc.hopCount += 1;
  rc.lastAccountIndex = account.index;
  rc.attempts += 1;
  rc.account = typeof account.name === 'string' ? account.name : null;
  rc.accountUuid = typeof account.accountUuid === 'string' ? account.accountUuid : null;
  if (Number.isFinite(retryCount) && retryCount > rc.retryCount) rc.retryCount = retryCount;
}

/**
 * Copy the four token counts from a usage object (Anthropic's field names).
 * @param {RequestContext} rc
 * @param {Record<string, any>|null|undefined} usage
 */
export function noteUsage(rc, usage) {
  if (!rc || !usage || typeof usage !== 'object') return;
  const n = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  if (n(usage.input_tokens) != null) rc.inputTokens = n(usage.input_tokens);
  if (n(usage.output_tokens) != null) rc.outputTokens = n(usage.output_tokens);
  if (n(usage.cache_read_input_tokens) != null) rc.cacheReadInputTokens = n(usage.cache_read_input_tokens);
  if (n(usage.cache_creation_input_tokens) != null) rc.cacheCreationInputTokens = n(usage.cache_creation_input_tokens);
}

// An identifier, not prose: anything outside this charset is dropped whole
// rather than trimmed, since trimming free text still writes free text.
const TOKEN_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const tokenOrNull = (v) => (typeof v === 'string' && TOKEN_RE.test(v) ? v : null);

/**
 * Keep an error body's type, code and request id; drop everything else.
 * @param {RequestContext} rc
 * @param {Buffer|Uint8Array|null|undefined} body
 */
export function noteErrorBody(rc, body) {
  if (!rc) return;
  let parsed = null;
  if (body && body.length) {
    try { parsed = JSON.parse(Buffer.from(body).toString('utf8')); } catch { parsed = null; }
  }
  const err = parsed && typeof parsed === 'object' ? parsed.error : null;
  rc.error = {
    type: tokenOrNull(err?.type),
    code: tokenOrNull(err?.details?.error_code ?? err?.code),
    requestId: tokenOrNull(parsed?.request_id),
  };
}

/**
 * The record: a fixed field list, copied off the context and nothing else.
 * @param {RequestContext} rc
 * @param {number} [now]
 */
export function buildRecord(rc, now = Date.now()) {
  const status = Number.isFinite(rc.status) ? rc.status : null;
  const model = typeof rc.model === 'string' ? rc.model.slice(0, 128) : null;
  return {
    ts: new Date(now).toISOString(),
    startedAt: new Date(rc.startedAt).toISOString(),
    durationMs: Math.max(0, now - rc.startedAt),
    forkVersion: rc.forkVersion,
    routingMode: rc.routingMode,
    pathClass: rc.pathClass,
    model,
    conversationKeyHash: rc.conversationKeyHash,
    account: rc.account,
    accountUuid: rc.accountUuid,
    status,
    clientAbort: !!rc.clientAbort,
    attempts: rc.attempts,
    hopCount: rc.hopCount,
    retryCount: rc.retryCount,
    queueWaitMs: Math.round(rc.queueWaitMs),
    backoffStep: rc.backoffStep,
    switchReason: tokenOrNull(rc.switchReason),
    limitKind: rc.limitKind,
    count429ByKind: {
      quota_5h: rc.count429ByKind.quota_5h || 0,
      quota_7d: rc.count429ByKind.quota_7d || 0,
      throttle: rc.count429ByKind.throttle || 0,
      request_scoped: rc.count429ByKind.request_scoped || 0,
    },
    count429InflightAtPause: rc.count429InflightAtPause,
    count429ByAccount: Object.fromEntries(Object.entries(rc.count429ByAccount || {}).map(([who, c]) => [who, {
      quota_5h: c.quota_5h || 0,
      quota_7d: c.quota_7d || 0,
      throttle: c.throttle || 0,
      request_scoped: c.request_scoped || 0,
      inflightAtPause: c.inflightAtPause || 0,
    }])),
    at429: (rc.at429 || []).map(e => ({ account: e.account, kind: e.kind, streams: e.streams, remaining: { ...e.remaining } })),
    error: status != null && status >= 400
      ? { type: rc.error?.type ?? null, code: rc.error?.code ?? null, requestId: rc.error?.requestId ?? null }
      : null,
    inputTokens: rc.inputTokens,
    outputTokens: rc.outputTokens,
    cacheReadInputTokens: rc.cacheReadInputTokens,
    cacheCreationInputTokens: rc.cacheCreationInputTokens,
  };
}

/**
 * Append-only JSONL writer with size rotation. Opened lazily on the first
 * write, so a bad path costs nothing until traffic arrives. Any error — open,
 * write, rotate — disables it for the life of the process with ONE warning;
 * it never throws, so a broken log never fails a request.
 *
 * @param {object} opts
 * @param {string} opts.path
 * @param {number} opts.maxBytes rotate before a write would pass this size
 * @param {number} opts.keep     rotated files kept: path.1 (newest) .. path.<keep>
 * @param {(msg: string) => void} [opts.warn]
 */
export function createRequestLogWriter({ path, maxBytes, keep, warn = (m) => console.error(m) }) {
  let fd = null;
  let size = 0;
  const writer = {
    disabled: false,
    path,
    /** @param {object} record */
    write(record) {
      if (writer.disabled) return;
      try {
        const line = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
        if (fd != null && !stillAtPath()) writer.close();
        if (fd == null) open();
        if (size > 0 && size + line.length > maxBytes) { rotate(); }
        writeSync(fd, line);
        size += line.length;
      } catch (err) {
        disable(err);
      }
    },
    close() {
      if (fd != null) { try { closeSync(fd); } catch { /* already gone */ } fd = null; }
    },
  };

  function open() {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fd = openSync(path, 'a', 0o600);
    // An existing file keeps the mode it was created with; this one holds
    // account names and timings, so it is tightened like a fresh one.
    fchmodSync(fd, 0o600);
    size = fstatSync(fd).size;
  }

  // Whether the open fd is still the file at `path`. An operator (or an
  // external logrotate) can delete or move the live file; without this check
  // every later line would go to the unlinked or moved inode and be lost.
  // Two stats per record, which is cheap beside the write itself.
  function stillAtPath() {
    let onDisk;
    try { onDisk = statSync(path); } catch { return false; }
    const held = fstatSync(/** @type {number} */ (fd));
    return onDisk.ino === held.ino && onDisk.dev === held.dev;
  }

  // A missing file is not an error here: the live file can vanish between the
  // path check and the rename, and a rotation that finds nothing to move has
  // nothing to do.
  const ignoreMissing = (fn) => {
    try { fn(); } catch (err) { if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err; }
  };

  function rotate() {
    writer.close();
    if (keep > 0) {
      for (let i = keep - 1; i >= 1; i--) {
        if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
      }
      ignoreMissing(() => renameSync(path, `${path}.1`));
    } else {
      ignoreMissing(() => unlinkSync(path));
    }
    open();
  }

  function disable(err) {
    writer.disabled = true;
    writer.close();
    try {
      warn(`[TeamClaude] Request log disabled: cannot write ${path}: ${err?.message || err}`);
    } catch { /* the warning is best-effort; the request must not see it fail */ }
  }

  return writer;
}
