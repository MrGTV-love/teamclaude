// Opt-in zero-context skill catalog stripping and direct per-turn skill
// injection for Claude Code sessions routed through TeamClaude.
//
// When a local loopback client sends `x-teamclaude-zero-ctx-skills: 1` (e.g.
// via ANTHROPIC_CUSTOM_HEADERS), this pass:
//   1. Removes Claude Code's native `Skill` tool definition from `tools[]`.
//   2. Strips Claude Code's native skill catalog listing ("The following
//      skills are available for use with the Skill tool: ...") from `system`
//      and `messages[]` (both standalone <system-reminder> blocks and the
//      embedded attachment format used by Claude Code 2.1.333+).
//   3. Splices any verified per-turn handoff marker
//      (`<!-- tc-zero-ctx-skill-inject:<hex> -->`) from a same-UID `0700`
//      handoff directory (`x-teamclaude-skill-handoff-dir`) directly into the
//      outbound message block, bypassing Claude Code's 10,000-character hook
//      truncation ceiling while keeping the static system prompt prefix
//      byte-for-byte stable for prompt caching.
//
// Non-opted-in sessions and non-loopback clients are completely untouched (the
// same Buffer instance is returned with zero JSON.parse overhead), and both
// control headers are always stripped before forwarding upstream.

import fs from 'node:fs';
import path from 'node:path';

export const ZERO_CTX_HEADER = 'x-teamclaude-zero-ctx-skills';
export const HANDOFF_DIR_HEADER = 'x-teamclaude-skill-handoff-dir';
export const ZERO_CTX_STRIP_HEADERS = [ZERO_CTX_HEADER, HANDOFF_DIR_HEADER];

export const HANDOFF_MAGIC = 'FM-SKILL-INJECT-V1\n';
const MAX_HANDOFF_BYTES = 512 * 1024;
const MESSAGES_PATH = '/v1/messages';

const SKILL_CATALOG_HEADER = 'The following skills are available for use with the Skill tool:';
const SKILL_TOOL_MARKER = Buffer.from('"Skill"');
const SKILL_CATALOG_MARKER = Buffer.from(SKILL_CATALOG_HEADER);
const INJECT_MARKER_PREFIX = '<!-- tc-zero-ctx-skill-inject:';
const INJECT_MARKER_BUF = Buffer.from(INJECT_MARKER_PREFIX);
const INJECT_MARKER_RE = /<!-- tc-zero-ctx-skill-inject:([0-9a-f]{16,64}) -->/g;
const STANDALONE_REMINDER_RE = /<system-reminder>\s*The following skills are available for use with the Skill tool:[\s\S]*?<\/system-reminder>\s*/g;

/**
 * @typedef {{ enabled: boolean, handoffDir: string | null }} ZeroContextSkillsOptions
 */

/**
 * @param {unknown} v
 * @returns {string}
 */
function firstHeaderValue(v) {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0].trim();
  return '';
}

/**
 * Resolve per-request zero-context-skills options from incoming headers.
 * Only loopback clients may opt in; non-loopback requests always resolve to
 * disabled so remote callers cannot trigger local handoff reads.
 *
 * @param {import('node:http').IncomingHttpHeaders | Record<string, string | string[] | undefined> | null | undefined} headers
 * @param {{ loopback?: boolean }} [opts]
 * @returns {ZeroContextSkillsOptions}
 */
export function resolveZeroContextSkillsOptions(headers, opts = {}) {
  if (!opts.loopback || !headers) return { enabled: false, handoffDir: null };
  const rawFlag = firstHeaderValue(headers[ZERO_CTX_HEADER]);
  if (!/^(1|true)$/i.test(rawFlag)) return { enabled: false, handoffDir: null };
  const rawDir = firstHeaderValue(headers[HANDOFF_DIR_HEADER]);
  return {
    enabled: true,
    handoffDir: rawDir && path.isAbsolute(rawDir) ? rawDir : null,
  };
}

/**
 * @param {unknown} url
 * @param {string | undefined} contentType
 */
function isMessagesRequest(url, contentType) {
  if (typeof url !== 'string' || !url.includes(MESSAGES_PATH)) return false;
  if (contentType && !/json/i.test(contentType)) return false;
  return true;
}

/**
 * @param {unknown} v
 * @returns {v is Record<string, any>}
 */
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Strip Claude Code's native skill catalog listing from a text string while
 * preserving all surrounding instructions and attachments.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripNativeSkillCatalogText(text) {
  if (typeof text !== 'string' || !text.includes(SKILL_CATALOG_HEADER)) return text;

  let out = text.replace(STANDALONE_REMINDER_RE, '');

  // Strip embedded attachment sections (e.g. Claude Code 2.1.333+ messages[1]
  // role="system" where attachments are joined with "\n\n").
  while (true) {
    const idx = out.indexOf(SKILL_CATALOG_HEADER);
    if (idx === -1) break;

    // Back up over any immediately preceding blank lines that belonged to the
    // separator before this section (keep at most one "\n\n" between neighbors).
    let start = idx;
    while (start > 0 && out[start - 1] === '\n') start--;

    // Advance past the header line.
    let pos = out.indexOf('\n', idx);
    if (pos === -1) {
      out = out.slice(0, start);
      break;
    }
    pos += 1;
    // Skip one optional blank line immediately after the header.
    if (out[pos] === '\n') pos += 1;

    // Consume the skill list until the first blank line ("\n\n"), closing
    // </system-reminder> tag, or end of string.
    let end = out.length;
    const blankIdx = out.indexOf('\n\n', pos);
    const closeIdx = out.indexOf('</system-reminder>', pos);
    if (blankIdx !== -1 && (closeIdx === -1 || blankIdx < closeIdx)) {
      end = blankIdx + 2;
    } else if (closeIdx !== -1) {
      end = closeIdx;
    }

    const before = out.slice(0, start);
    const after = out.slice(end);
    if (before && after) {
      const needSep = !before.endsWith('\n') && !after.startsWith('\n') && !after.startsWith('</system-reminder>');
      out = needSep ? `${before}\n\n${after}` : `${before}${before.endsWith('\n') || after.startsWith('\n') ? '\n' : ''}${after}`;
    } else {
      out = before || after;
    }
  }

  out = out.replace(/\n{3,}/g, '\n\n');
  if (out.trim() === '') return '';
  return out;
}

/**
 * Validate that `handoffDir` is a real directory (not a symlink), owned by
 * this process's UID, with no group/other permissions (`0700` or stricter).
 *
 * @param {string} handoffDir
 * @returns {boolean}
 */
function isValidHandoffDir(handoffDir) {
  if (!handoffDir || !path.isAbsolute(handoffDir)) return false;
  try {
    const st = fs.lstatSync(handoffDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a verified per-turn skill injection payload for `nonce` from
 * `handoffDir`. Returns null on any missing file, symlink, ownership/mode
 * violation, size overflow, or magic-header mismatch.
 *
 * @param {string} handoffDir
 * @param {string} nonce
 * @returns {string | null}
 */
function readVerifiedHandoff(handoffDir, nonce) {
  const filePath = path.join(handoffDir, `skill-inject-${nonce}.txt`);
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if ((st.mode & 0o077) !== 0) return null;
    if (st.size > MAX_HANDOFF_BYTES) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.startsWith(HANDOFF_MAGIC)) return null;
    return raw.slice(HANDOFF_MAGIC.length);
  } catch {
    return null;
  }
}

/**
 * Replace `<!-- tc-zero-ctx-skill-inject:<hex> -->` markers in `text` with
 * verified handoff payloads from `handoffDir`.
 *
 * @param {string} text
 * @param {string | null} handoffDir
 * @returns {string}
 */
export function spliceSkillHandoffMarkers(text, handoffDir) {
  if (typeof text !== 'string' || !text.includes(INJECT_MARKER_PREFIX)) return text;
  const dirOk = handoffDir ? isValidHandoffDir(handoffDir) : false;
  return text.replace(INJECT_MARKER_RE, (_match, nonce) => {
    if (!dirOk || !handoffDir) return '';
    const payload = readVerifiedHandoff(handoffDir, nonce);
    return payload === null ? '' : payload;
  });
}

/**
 * @param {string} text
 * @param {string | null} handoffDir
 * @returns {string}
 */
function transformText(text, handoffDir) {
  let out = stripNativeSkillCatalogText(text);
  out = spliceSkillHandoffMarkers(out, handoffDir);
  if (out !== text && out.trim() === '') return '';
  return out;
}

/**
 * Transform an array of Anthropic content blocks in place, dropping any text
 * blocks that became empty after stripping so Anthropic never rejects the
 * request with a 400 for an empty text block.
 *
 * @param {any[]} blocks
 * @param {string | null} handoffDir
 * @returns {boolean} true if any block changed or was removed
 */
function transformBlocks(blocks, handoffDir) {
  let changed = false;
  /** @type {any[]} */
  const kept = [];
  for (const block of blocks) {
    if (typeof block === 'string') {
      const next = transformText(block, handoffDir);
      if (next !== block) changed = true;
      if (next !== '') kept.push(next);
      continue;
    }
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      const next = transformText(block.text, handoffDir);
      if (next !== block.text) {
        changed = true;
        if (next === '') continue;
        block.text = next;
      }
      kept.push(block);
      continue;
    }
    kept.push(block);
  }
  if (changed) {
    blocks.length = 0;
    for (const b of kept) blocks.push(b);
  }
  return changed;
}

/**
 * Strip Claude Code's native skill catalog & Skill tool schema and splice
 * verified per-turn skill handoff payloads on opted-in `/v1/messages` bodies.
 *
 * Returns the original `Buffer` instance when nothing needed changing (or on
 * any parse / shape surprise), matching TeamClaude's `sendBody !== body`
 * zero-copy hot-path convention.
 *
 * @param {Buffer} body
 * @param {string} url
 * @param {string | undefined} contentType
 * @param {ZeroContextSkillsOptions | null | undefined} opts
 * @returns {Buffer}
 */
export function applyZeroContextSkills(body, url, contentType, opts) {
  if (!opts?.enabled) return body;
  if (!Buffer.isBuffer(body) || body.length === 0) return body;
  if (!isMessagesRequest(url, contentType)) return body;

  // Fast path: if none of the target markers appear anywhere in the raw body,
  // skip JSON.parse completely.
  if (
    !body.includes(SKILL_TOOL_MARKER)
    && !body.includes(SKILL_CATALOG_MARKER)
    && !body.includes(INJECT_MARKER_BUF)
  ) {
    return body;
  }

  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return body;
  }
  if (!isPlainObject(payload)) return body;

  let changed = false;
  const handoffDir = opts.handoffDir || null;

  try {
    // 1. Strip the `Skill` tool schema from `tools[]`.
    if (Array.isArray(payload.tools)) {
      const beforeLen = payload.tools.length;
      payload.tools = payload.tools.filter((t) => !(isPlainObject(t) && t.name === 'Skill'));
      if (payload.tools.length !== beforeLen) changed = true;
    }

    // 2. Strip native skill catalog blocks & splice handoffs in `system`.
    if (typeof payload.system === 'string') {
      const next = transformText(payload.system, handoffDir);
      if (next !== payload.system) {
        changed = true;
        if (next === '') delete payload.system;
        else payload.system = next;
      }
    } else if (Array.isArray(payload.system)) {
      if (transformBlocks(payload.system, handoffDir)) {
        changed = true;
        if (payload.system.length === 0) delete payload.system;
      }
    }

    // 3. Strip native skill catalog blocks & splice handoffs in `messages[]`.
    if (Array.isArray(payload.messages)) {
      /** @type {any[]} */
      const keptMessages = [];
      for (const msg of payload.messages) {
        if (!isPlainObject(msg)) {
          keptMessages.push(msg);
          continue;
        }
        if (typeof msg.content === 'string') {
          const next = transformText(msg.content, handoffDir);
          if (next !== msg.content) {
            changed = true;
            if (next === '' && msg.role === 'system') continue;
            msg.content = next;
          }
          keptMessages.push(msg);
          continue;
        }
        if (Array.isArray(msg.content)) {
          if (transformBlocks(msg.content, handoffDir)) {
            changed = true;
            if (msg.content.length === 0 && msg.role === 'system') continue;
          }
          keptMessages.push(msg);
          continue;
        }
        keptMessages.push(msg);
      }
      if (changed) payload.messages = keptMessages;
    }

    if (!changed) return body;
    return Buffer.from(JSON.stringify(payload), 'utf8');
  } catch {
    return body;
  }
}
