import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { StreamGate, DEFAULT_STREAM_CAP, DEFAULT_QUEUE_WAIT_MS } from '../src/stream-gate.js';

// U5: the per-account stream gate (R5, KTD5, KTD15). A FIFO semaphore whose
// slot is held from admission until the stream ends, released through a handle
// that ignores a second release.

test('KTD11 production defaults: 3 streams per account, a 20 s queue wait', () => {
  assert.equal(DEFAULT_STREAM_CAP, 3);
  assert.equal(DEFAULT_QUEUE_WAIT_MS, 20_000);
  assert.equal(new StreamGate().cap, 3);
});

test('with cap 2, three acquires grant two and queue the third; one release grants the third', async () => {
  const gate = new StreamGate(2);
  const a = await gate.acquire({ timeoutMs: 1000 });
  const b = await gate.acquire({ timeoutMs: 1000 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  let settled = false;
  const third = gate.acquire({ timeoutMs: 1000 }).then(r => { settled = true; return r; });
  await delay(10);
  assert.equal(settled, false, 'the third waits');
  assert.deepEqual(gate.status(), { active: 2, queued: 1, cap: 2 });
  a.handle.release();
  const c = await third;
  assert.equal(c.ok, true);
  assert.deepEqual(gate.status(), { active: 2, queued: 0, cap: 2 });
  b.handle.release();
  c.handle.release();
  assert.equal(gate.active, 0);
});

test('a waiter past its deadline gets a timeout result, and the queue drops it', async () => {
  const gate = new StreamGate(1);
  const held = await gate.acquire({ timeoutMs: 1000 });
  const t0 = Date.now();
  const r = await gate.acquire({ timeoutMs: 40 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'timeout');
  assert.ok(Date.now() - t0 >= 35, 'it waited for its bound');
  assert.ok(r.waitedMs >= 35);
  assert.equal(gate.status().queued, 0, 'the timed-out waiter left the queue');
  held.handle.release();
  assert.equal(gate.active, 0, 'the release went nowhere: nobody was left waiting');
});

test('a zero or negative wait on a full gate times out at once; a free slot is granted regardless', async () => {
  const gate = new StreamGate(1);
  const first = await gate.acquire({ timeoutMs: 0 });
  assert.equal(first.ok, true, 'a free slot needs no wait budget');
  const r = await gate.acquire({ timeoutMs: -5 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'timeout');
  first.handle.release();
});

test('a waiter whose client aborts is removed and never granted', async () => {
  const gate = new StreamGate(1);
  const held = await gate.acquire({ timeoutMs: 1000 });
  const ac = new AbortController();
  const waiting = gate.acquire({ signal: ac.signal, timeoutMs: 1000 });
  ac.abort();
  const r = await waiting;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'aborted');
  assert.equal(gate.status().queued, 0);
  held.handle.release();
  assert.equal(gate.active, 0, 'the aborted waiter was not handed the slot');
  // An already-aborted signal never queues at all.
  const again = await gate.acquire({ signal: ac.signal, timeoutMs: 1000 });
  assert.equal(again.reason, 'aborted');
  assert.equal(gate.active, 0);
});

test('calling release twice on one handle frees one slot only', async () => {
  const gate = new StreamGate(2);
  const a = await gate.acquire({ timeoutMs: 1000 });
  const b = await gate.acquire({ timeoutMs: 1000 });
  a.handle.release();
  a.handle.release();
  assert.equal(gate.active, 1, 'the second release of a did not take b\'s slot');
  const waiting = [];
  const c = await gate.acquire({ timeoutMs: 1000 });
  assert.equal(c.ok, true);
  // Full again: a stale release must not hand b's or c's slot to a waiter.
  waiting.push(gate.acquire({ timeoutMs: 30 }));
  a.handle.release();
  const r = await waiting[0];
  assert.equal(r.reason, 'timeout');
  b.handle.release();
  c.handle.release();
  assert.equal(gate.active, 0);
});

test('drain releases every waiter at once with reason unavailable; held slots stay held', async () => {
  const gate = new StreamGate(1);
  const held = await gate.acquire({ timeoutMs: 1000 });
  const w1 = gate.acquire({ timeoutMs: 5000 });
  const w2 = gate.acquire({ timeoutMs: 5000 });
  const t0 = Date.now();
  gate.drain();
  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(r1.reason, 'unavailable');
  assert.equal(r2.reason, 'unavailable');
  assert.ok(Date.now() - t0 < 1000, 'released at once, not at the timeout');
  assert.deepEqual(gate.status(), { active: 1, queued: 0, cap: 1 });
  held.handle.release();
  assert.equal(gate.active, 0);
});

test('raising the cap grants queued waiters; lowering it holds new ones until streams end', async () => {
  const gate = new StreamGate(1);
  const a = await gate.acquire({ timeoutMs: 1000 });
  const waiting = gate.acquire({ timeoutMs: 1000 });
  gate.setCap(2);
  const b = await waiting;
  assert.equal(b.ok, true);
  gate.setCap(1);
  const late = gate.acquire({ timeoutMs: 1000 });
  a.handle.release();
  await delay(10);
  assert.equal(gate.status().queued, 1, 'one stream still runs, at the lowered cap of 1');
  b.handle.release();
  const c = await late;
  assert.equal(c.ok, true);
  c.handle.release();
  assert.equal(gate.active, 0);
});

test('invariant: the count returns to 0 after every mix of grant, timeout, abort, drain and double release', async () => {
  const gate = new StreamGate(2);
  const handles = [];
  const ac = new AbortController();
  const results = await Promise.all([
    gate.acquire({ timeoutMs: 200 }),
    gate.acquire({ timeoutMs: 200 }),
    gate.acquire({ timeoutMs: 20 }),                    // times out
    gate.acquire({ timeoutMs: 200, signal: ac.signal }), // aborted below
    (async () => { await delay(5); ac.abort(); return null; })(),
  ].map(p => p));
  for (const r of results) if (r?.ok) handles.push(r.handle);
  assert.equal(handles.length, 2);
  const queued = gate.acquire({ timeoutMs: 500 });
  gate.drain();
  assert.equal((await queued).reason, 'unavailable');
  for (const h of handles) { h.release(); h.release(); }
  assert.deepEqual(gate.status(), { active: 0, queued: 0, cap: 2 });
});
