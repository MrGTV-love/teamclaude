import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  applyZeroContextSkills,
  resolveZeroContextSkillsOptions,
  stripNativeSkillCatalogText,
  spliceSkillHandoffMarkers,
  HANDOFF_MAGIC,
  ZERO_CTX_HEADER,
  HANDOFF_DIR_HEADER,
} from '../src/zero-context-skills.js';
import { createProxyServer, rewriteRequestBody } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';

const buf = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');
const parse = (b) => JSON.parse(b.toString('utf8'));

function mkHandoffDir() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-zcs-'));
  const dir = path.join(base, 'handoff');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return { base, dir };
}

function writeHandoff(dir, payload, { mode = 0o600, magic = HANDOFF_MAGIC } = {}) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const filePath = path.join(dir, `skill-inject-${nonce}.txt`);
  fs.writeFileSync(filePath, `${magic}${payload}`, { mode });
  fs.chmodSync(filePath, mode);
  return { nonce, filePath, marker: `<!-- tc-zero-ctx-skill-inject:${nonce} -->` };
}

test('resolveZeroContextSkillsOptions requires loopback and explicit opt-in', () => {
  assert.deepEqual(
    resolveZeroContextSkillsOptions({ [ZERO_CTX_HEADER]: '1', [HANDOFF_DIR_HEADER]: '/tmp/x' }, { loopback: false }),
    { enabled: false, handoffDir: null },
  );
  assert.deepEqual(
    resolveZeroContextSkillsOptions({ [ZERO_CTX_HEADER]: '0', [HANDOFF_DIR_HEADER]: '/tmp/x' }, { loopback: true }),
    { enabled: false, handoffDir: null },
  );
  assert.deepEqual(
    resolveZeroContextSkillsOptions({ [ZERO_CTX_HEADER]: '1', [HANDOFF_DIR_HEADER]: 'relative/path' }, { loopback: true }),
    { enabled: true, handoffDir: null },
  );
  assert.deepEqual(
    resolveZeroContextSkillsOptions({ [ZERO_CTX_HEADER]: 'true', [HANDOFF_DIR_HEADER]: '/tmp/handoff' }, { loopback: true }),
    { enabled: true, handoffDir: '/tmp/handoff' },
  );
});

test('non-opted-in requests return the exact same Buffer instance untouched', () => {
  const body = buf({
    model: 'claude-sonnet-5-5',
    tools: [{ name: 'Skill', description: 'Run a skill' }, { name: 'Bash', description: 'Run shell' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  });
  const out = applyZeroContextSkills(body, '/v1/messages', 'application/json', { enabled: false, handoffDir: null });
  assert.equal(out, body);
});

test('strips Skill tool and both standalone and embedded Claude Code 2.1.333+ skill catalogs', () => {
  const embeddedSystemMsg = [
    'SessionStart:startup hook success: ready',
    '',
    'The following skills are available for use with the Skill tool:',
    '',
    '- dataviz: Create charts and plots.',
    '- claude-api: Reference for the Claude API.',
    'TRIGGER — read FIRST whenever the prompt names Claude/Anthropic.',
    'SKIP only when another provider is named.',
    '- anthropic-skills:xlsx',
    '',
    'ELI5 output style is active.',
    '',
    '# Advisor Tool',
  ].join('\n');

  const standaloneReminder = '<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n- tdd: Test driven dev\n</system-reminder>';

  const body = buf({
    model: 'claude-sonnet-5-5',
    system: [{ type: 'text', text: 'You are Claude.' }],
    tools: [
      { name: 'Bash', description: 'Run bash' },
      { name: 'Skill', description: 'Invoke a skill' },
      { name: 'Read', description: 'Read file' },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: standaloneReminder },
          { type: 'text', text: 'Please fix the bug.' },
        ],
      },
      {
        role: 'system',
        content: [{ type: 'text', text: embeddedSystemMsg }],
      },
    ],
  });

  const out = applyZeroContextSkills(body, '/v1/messages', 'application/json', { enabled: true, handoffDir: null });
  const parsed = parse(out);

  assert.deepEqual(parsed.tools.map((t) => t.name), ['Bash', 'Read']);
  assert.deepEqual(parsed.system, [{ type: 'text', text: 'You are Claude.' }]);
  // Standalone reminder block became empty and was dropped so no empty text block remains.
  assert.deepEqual(parsed.messages[0].content, [{ type: 'text', text: 'Please fix the bug.' }]);

  const sysText = parsed.messages[1].content[0].text;
  assert.equal(sysText.includes('The following skills are available'), false);
  assert.equal(sysText.includes('dataviz'), false);
  assert.equal(sysText.includes('claude-api'), false);
  assert.equal(sysText.includes('TRIGGER — read FIRST'), false);
  assert.equal(sysText.includes('anthropic-skills:xlsx'), false);
  assert.equal(sysText.includes('SessionStart:startup hook success: ready'), true);
  assert.equal(sysText.includes('ELI5 output style is active.'), true);
  assert.equal(sysText.includes('# Advisor Tool'), true);
});

test('splices oversized >14 KB handoff payload inline while keeping system[] byte-identical', () => {
  const { base, dir } = mkHandoffDir();
  try {
    const bigSkill = `<active-skill name="big-skill">\n${'X'.repeat(14500)}\n</active-skill>`;
    const { marker } = writeHandoff(dir, bigSkill);

    const payload = {
      model: 'claude-sonnet-5-5',
      system: [{ type: 'text', text: 'STATIC_SYSTEM_PROMPT', cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 'Skill' }, { name: 'Read' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: `<system-reminder>\n${marker}\n</system-reminder>` },
            { type: 'text', text: 'Use big-skill' },
          ],
        },
      ],
    };

    const out1 = applyZeroContextSkills(buf(payload), '/v1/messages', 'application/json', { enabled: true, handoffDir: dir });
    const parsed1 = parse(out1);
    assert.deepEqual(parsed1.system, payload.system);
    assert.deepEqual(parsed1.tools, [{ name: 'Read' }]);
    assert.equal(parsed1.messages[0].content[0].text.includes(bigSkill), true);
    assert.equal(parsed1.messages[0].content[0].text.includes('tc-zero-ctx-skill-inject'), false);

    // Turn 2 replays Turn 1's message with the same marker -> byte-identical prefix.
    const turn2 = {
      ...payload,
      messages: [
        ...payload.messages,
        { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Follow up' }] },
      ],
    };
    const out2 = applyZeroContextSkills(buf(turn2), '/v1/messages', 'application/json', { enabled: true, handoffDir: dir });
    const parsed2 = parse(out2);
    assert.equal(parsed2.messages[0].content[0].text, parsed1.messages[0].content[0].text);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('handoff splice fails closed on bad permissions, symlinks, missing magic, or oversized files', () => {
  const { base, dir } = mkHandoffDir();
  try {
    // 1. Bad file mode (0644)
    const badMode = writeHandoff(dir, 'SECRET_BAD_MODE', { mode: 0o644 });
    assert.equal(spliceSkillHandoffMarkers(`A${badMode.marker}B`, dir), 'AB');

    // 2. Missing magic header
    const badMagic = writeHandoff(dir, 'SECRET_NO_MAGIC', { magic: '' });
    assert.equal(spliceSkillHandoffMarkers(`A${badMagic.marker}B`, dir), 'AB');

    // 3. Symlinked file
    const outside = path.join(base, 'outside.txt');
    fs.writeFileSync(outside, `${HANDOFF_MAGIC}SECRET_SYMLINK`, { mode: 0o600 });
    const symNonce = crypto.randomBytes(16).toString('hex');
    fs.symlinkSync(outside, path.join(dir, `skill-inject-${symNonce}.txt`));
    assert.equal(spliceSkillHandoffMarkers(`A<!-- tc-zero-ctx-skill-inject:${symNonce} -->B`, dir), 'AB');

    // 4. Oversized (> 512 KB)
    const huge = writeHandoff(dir, 'H'.repeat(520 * 1024));
    assert.equal(spliceSkillHandoffMarkers(`A${huge.marker}B`, dir), 'AB');

    // 5. Symlinked handoffDir
    const good = writeHandoff(dir, 'GOOD_PAYLOAD');
    const symDir = path.join(base, 'sym-handoff');
    fs.symlinkSync(dir, symDir);
    assert.equal(spliceSkillHandoffMarkers(`A${good.marker}B`, symDir), 'AB');

    // 6. Group-readable handoffDir (0750)
    fs.chmodSync(dir, 0o750);
    assert.equal(spliceSkillHandoffMarkers(`A${good.marker}B`, dir), 'AB');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('stripNativeSkillCatalogText leaves unrelated text untouched', () => {
  const plain = 'Hello world\n\nNo skill listing here.';
  assert.equal(stripNativeSkillCatalogText(plain), plain);
});

test('rewriteRequestBody applies zeroContextSkills only for Anthropic-shaped accounts when enabled', () => {
  const body = buf({
    model: 'claude-sonnet-5-5',
    tools: [{ name: 'Skill' }, { name: 'Bash' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  const anthropicAcct = { name: 'a', type: 'apikey', apiKey: 'k' };
  const codexAcct = { name: 'c', type: 'codex', provider: 'codex' };

  const untouched = rewriteRequestBody(body, anthropicAcct, '/v1/messages', 'application/json');
  assert.equal(untouched, body);

  const stripped = rewriteRequestBody(body, anthropicAcct, '/v1/messages', 'application/json', {
    zeroContextSkills: { enabled: true, handoffDir: null },
  });
  assert.deepEqual(parse(stripped).tools, [{ name: 'Bash' }]);

  const codexUntouched = rewriteRequestBody(body, codexAcct, '/v1/messages', 'application/json', {
    zeroContextSkills: { enabled: true, handoffDir: null },
  });
  assert.equal(codexUntouched, body);
});

test('live proxy advertises capability, strips control headers, rewrites opted-in requests, and leaves default requests untouched', async () => {
  const { base, dir } = mkHandoffDir();
  const captured = [];

  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      captured.push({ url: req.url, headers: { ...req.headers }, body: JSON.parse(raw.toString('utf8')), length: raw.length });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 2 } }));
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = /** @type {import('node:net').AddressInfo} */ (upstream.address()).port;

  const am = new AccountManager([{ name: 'test-acct', type: 'apikey', apiKey: 'sk-test-123', upstream: `http://127.0.0.1:${upstreamPort}` }], 0.98);
  const proxy = createProxyServer(am, {
    proxy: { port: 0, host: '127.0.0.1', apiKey: 'tc-key', upstream: `http://127.0.0.1:${upstreamPort}` },
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = /** @type {import('node:net').AddressInfo} */ (proxy.address()).port;

  try {
    // 1. /teamclaude/status advertises capabilities.zeroContextSkills: true
    const statusRes = await fetch(`http://127.0.0.1:${proxyPort}/teamclaude/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.capabilities?.zeroContextSkills, true);

    const bigBody = `<active-skill name="tdd">\n${'T'.repeat(13000)}\n</active-skill>`;
    const { marker } = writeHandoff(dir, bigBody);

    const reqPayload = {
      model: 'claude-sonnet-5-5',
      max_tokens: 32,
      tools: [{ name: 'Skill', description: 'Run skill' }, { name: 'Bash', description: 'Run shell' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: `<system-reminder>\n${marker}\n</system-reminder>` },
            { type: 'text', text: 'hello' },
          ],
        },
        {
          role: 'system',
          content: [{ type: 'text', text: 'Prefix\n\nThe following skills are available for use with the Skill tool:\n\n- dataviz: charts\n\nSuffix' }],
        },
      ],
    };

    // 2. Opted-in request: stripped + spliced + control headers removed upstream
    const res1 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [ZERO_CTX_HEADER]: '1',
        [HANDOFF_DIR_HEADER]: dir,
      },
      body: JSON.stringify(reqPayload),
    });
    assert.equal(res1.status, 200);
    assert.equal(captured.length, 1);
    assert.equal(ZERO_CTX_HEADER in captured[0].headers, false);
    assert.equal(HANDOFF_DIR_HEADER in captured[0].headers, false);
    assert.deepEqual(captured[0].body.tools.map((t) => t.name), ['Bash']);
    assert.equal(captured[0].body.messages[0].content[0].text.includes(bigBody), true);
    assert.equal(captured[0].body.messages[1].content[0].text.includes('dataviz'), false);
    assert.equal(captured[0].body.messages[1].content[0].text.includes('Prefix'), true);
    assert.equal(captured[0].body.messages[1].content[0].text.includes('Suffix'), true);

    // 3. Default (non-opted-in) request: untouched
    const res2 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reqPayload),
    });
    assert.equal(res2.status, 200);
    assert.equal(captured.length, 2);
    assert.deepEqual(captured[1].body.tools.map((t) => t.name), ['Skill', 'Bash']);
    assert.equal(captured[1].body.messages[1].content[0].text.includes('dataviz'), true);
    assert.equal(captured[1].body.messages[0].content[0].text.includes(marker), true);
  } finally {
    proxy.close();
    upstream.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('/teamclaude/status advertises zeroContextSkills: false when trustLoopback is false', async () => {
  const am = new AccountManager([{ name: 'test-acct', type: 'apikey', apiKey: 'sk-test-123' }], 0.98);
  const proxy = createProxyServer(am, {
    proxy: { port: 0, host: '127.0.0.1', apiKey: 'tc-key', trustLoopback: false },
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = /** @type {import('node:net').AddressInfo} */ (proxy.address()).port;
  try {
    const statusRes = await fetch(`http://127.0.0.1:${proxyPort}/teamclaude/status`, {
      headers: { 'x-api-key': 'tc-key' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.capabilities?.zeroContextSkills, false);
  } finally {
    proxy.close();
  }
});
