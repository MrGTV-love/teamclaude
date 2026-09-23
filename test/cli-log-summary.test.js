import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same shape as cli-distribute.test.js: the real CLI against a throwaway
// TEAMCLAUDE_CONFIG. `log summary` only reads, so no server is involved.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const REQUEST_LOG = 'teamclaude-requests.jsonl';

async function writeConfig(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-logsum-cli-'));
  const path = join(dir, 'config.json');
  const config = {
    proxy: { port: 3, apiKey: 'tc-test' },
    upstream: 'https://api.anthropic.com',
    upstreamProxy: false,
    accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
    ...extra,
  };
  await writeFile(path, JSON.stringify(config));
  return { dir, path };
}

function runCli(configPath, cliArgs) {
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' };
  const child = spawn(process.execPath, [cliPath, ...cliArgs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 10_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function rec({ minutesAgo = 5, mode = 'baseline', account = 'a@example.com', hash = null, kinds = {}, inflight = 0, read = null, create = null, input = null } = {}) {
  const at = Date.now() - minutesAgo * 60_000;
  return {
    ts: new Date(at).toISOString(),
    startedAt: new Date(at - 200).toISOString(),
    durationMs: 200,
    forkVersion: '1.1.21-affinity.0',
    routingMode: mode,
    pathClass: 'messages',
    model: 'claude-test',
    conversationKeyHash: hash,
    account,
    accountUuid: null,
    status: 200,
    clientAbort: false,
    attempts: 1,
    hopCount: 0,
    retryCount: 0,
    queueWaitMs: 0,
    backoffStep: null,
    switchReason: null,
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

const jsonl = (records) => records.map(r => `${JSON.stringify(r)}\n`).join('');

// The 429 fixture from the plan's U3 scenarios: 2 throttle 429s sent after a
// pause, 1 in flight when it began, 4 headerless — on one account of three.
function fixture429() {
  return [
    rec({ account: 'a@example.com', kinds: { throttle: 1 } }),
    rec({ account: 'a@example.com', kinds: { throttle: 1 } }),
    rec({ account: 'a@example.com', kinds: { throttle: 1 }, inflight: 1 }),
    rec({ account: 'a@example.com', kinds: { request_scoped: 4 } }),
    rec({ account: 'b@example.com' }),
    rec({ account: 'c@example.com' }),
  ];
}

test('log summary reads the default log beside the config and prints the figures', async () => {
  const { dir, path } = await writeConfig();
  await writeFile(join(dir, REQUEST_LOG), jsonl([
    ...fixture429(),
    rec({ mode: 'affinity', hash: 'k1', account: 'a@example.com', read: 900, create: 100, input: 0 }),
    rec({ mode: 'affinity', hash: 'k1', account: 'b@example.com', read: 0, create: 1000, input: 0 }),
  ]));
  const res = await runCli(path, ['log', 'summary']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /baseline\s+affinity/);
  assert.match(res.stdout, /429s gated\s+2\s+0/);
  assert.match(res.stdout, /429s not gated\s+5\s+0/);
  assert.match(res.stdout, /request_scoped\s+4\s+0/);
  assert.match(res.stdout, /in flight at pause\s+1\s+0/);
  assert.match(res.stdout, /Switches\s+0\s+1/);
  assert.match(res.stdout, /Cache-read share\s+—\s+45\.0%/);
  // Per account: five on a, none on b or c.
  assert.match(res.stdout, /a@example\.com[\s\S]*?429s\s+7\s+0/);
  assert.match(res.stdout, /b@example\.com[\s\S]*?429s\s+0\s+0/);
});

test('log summary --json prints the machine-readable object', async () => {
  const { dir, path } = await writeConfig();
  await writeFile(join(dir, REQUEST_LOG), jsonl(fixture429()));
  const res = await runCli(path, ['log', 'summary', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.records, 6);
  assert.equal(out.skipped, 0);
  assert.deepEqual(Object.keys(out.modes).sort(), ['affinity', 'baseline']);
  const base = out.modes.baseline;
  assert.equal(base.requests, 6);
  assert.deepEqual(base.totals429, {
    count429: 7, gated: 2, notGated: 5, requestScoped: 4, inflightAtPause: 1,
    byKind: { quota_5h: 0, quota_7d: 0, throttle: 3, request_scoped: 4 },
  });
  assert.equal(base.accounts['a@example.com'].count429, 7);
  assert.equal(base.accounts['b@example.com'].count429, 0);
  assert.equal(base.accounts['c@example.com'].count429, 0);
  for (const key of ['count', 'switches', 'detours', 'withSwitch', 'maxSwitches', 'meanSwitches', 'stayed', 'stayedShare']) {
    assert.ok(key in base.conversations, `conversations.${key}`);
  }
  for (const key of ['requests', 'read', 'create', 'input', 'share']) {
    assert.ok(key in base.cache, `cache.${key}`);
  }
  assert.equal(out.modes.affinity.requests, 0);
});

test('log summary --path reads rotated files oldest first and counts skipped lines', async () => {
  const { dir, path } = await writeConfig();
  const log = join(dir, 'elsewhere.jsonl');
  await writeFile(`${log}.2`, jsonl([rec({ account: 'a@example.com', kinds: { throttle: 1 } })]));
  await writeFile(`${log}.1`, `${jsonl([rec({ account: 'a@example.com' })])}garbage\n`);
  await writeFile(log, `${jsonl([rec({ account: 'b@example.com' })])}{"ts":"trunc`);
  const res = await runCli(path, ['log', 'summary', '--path', log, '--json']);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.records, 3);
  assert.equal(out.skipped, 2);
  assert.deepEqual(out.files, [`${log}.2`, `${log}.1`, log]);

  const text = await runCli(path, ['log', 'summary', '--path', log]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /skipped 2 unreadable lines/);
});

test('log summary --since 1h leaves out a record from two hours ago', async () => {
  const { dir, path } = await writeConfig();
  await writeFile(join(dir, REQUEST_LOG), jsonl([
    rec({ minutesAgo: 120, account: 'old@example.com' }),
    rec({ minutesAgo: 10, account: 'new@example.com' }),
  ]));
  const res = await runCli(path, ['log', 'summary', '--since', '1h', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.records, 1);
  assert.deepEqual(Object.keys(out.modes.baseline.accounts), ['new@example.com']);
});

test('log summary honours affinity.requestLog.path from the config', async () => {
  const { dir } = await writeConfig();
  const log = join(dir, 'configured.jsonl');
  const { path } = await writeConfig({ affinity: { requestLog: { path: log } } });
  await writeFile(log, jsonl([rec({ account: 'z@example.com' })]));
  const res = await runCli(path, ['log', 'summary', '--json']);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(Object.keys(JSON.parse(res.stdout).modes.baseline.accounts), ['z@example.com']);
});

test('a missing log prints "no records" and exits 0', async () => {
  const { path } = await writeConfig();
  const res = await runCli(path, ['log', 'summary']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'no records');
});

test('an empty log prints "no records" and exits 0', async () => {
  const { dir, path } = await writeConfig();
  await writeFile(join(dir, REQUEST_LOG), '');
  const res = await runCli(path, ['log', 'summary']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'no records');
});

test('a bad --since and an unknown subcommand are refused with usage', async () => {
  const { path } = await writeConfig();
  const bad = await runCli(path, ['log', 'summary', '--since', 'yesterday']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /Usage: teamclaude log summary/);
  const unknown = await runCli(path, ['log', 'tail']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Usage: teamclaude log summary/);
});
