// The per-account stream gate (U5; R5, KTD5, KTD15): a FIFO semaphore whose
// slot is held from admission until the stream ends.
//
// It is deliberately separate from upstream's `inFlight` (admit/release in
// account-manager.js): that count is released when the response headers
// arrive, so it cannot limit a stream that runs for minutes, and the storm
// ramp and the adaptive learner read it, so it stays exactly as it is.
//
// `acquire()` resolves `{ ok: true, handle }` once the caller holds a slot, and
// `{ ok: false, reason }` when it will not: its wait bound passed ('timeout'),
// its signal aborted ('aborted'), or the account stopped being usable while it
// waited ('unavailable', from drain()). A waiter that gives up leaves the queue
// at once, so it never takes a slot it no longer wants. Every grant comes with
// a handle whose release() frees the slot the first time and does nothing
// after, so a caller can release early (before a retry) and again on its way
// out without freeing someone else's slot.

// KTD11's starting numbers: one below the 4-5 concurrent streams seen just
// before the 2026-09-22 burst, and a queue wait that keeps the cache for about
// half of queued requests with three ~107 s streams running.
export const DEFAULT_STREAM_CAP = 3;
export const DEFAULT_QUEUE_WAIT_MS = 20_000;

/**
 * @typedef {{ release: () => void }} StreamSlot
 * @typedef {'timeout'|'aborted'|'unavailable'} StreamGateRefusal
 * @typedef {{ ok: true, handle: StreamSlot, waitedMs: number }
 *   | { ok: false, reason: StreamGateRefusal, waitedMs: number }} StreamGateResult
 */

export class StreamGate {
  /** @param {unknown} [cap] */
  constructor(cap = DEFAULT_STREAM_CAP) {
    this.cap = positiveInt(cap, DEFAULT_STREAM_CAP);
    this.active = 0;
    /** @type {Array<{ grant: () => void, refuse: (reason: StreamGateRefusal) => void }>} */
    this.queue = [];
  }

  /**
   * Change the cap (a config reload). Raising it grants waiters at once;
   * lowering it lets running streams finish and holds new ones until the
   * count is under the new cap.
   * @param {unknown} cap
   */
  setCap(cap) {
    this.cap = positiveInt(cap, this.cap);
    this._grantWaiters();
  }

  /**
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<StreamGateResult>}
   */
  acquire({ signal, timeoutMs = DEFAULT_QUEUE_WAIT_MS } = {}) {
    const startedAt = Date.now();
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted', waitedMs: 0 });
    // A free slot is taken whatever the wait bound: the bound limits waiting,
    // and taking a free slot is no wait.
    if (this.active < this.cap && this.queue.length === 0) {
      this.active += 1;
      return Promise.resolve({ ok: true, handle: this._handle(), waitedMs: 0 });
    }
    const bound = Number(timeoutMs);
    if (!Number.isFinite(bound) || bound <= 0) {
      return Promise.resolve({ ok: false, reason: 'timeout', waitedMs: 0 });
    }
    return new Promise(resolve => {
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let timer;
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const index = this.queue.indexOf(waiter);
        if (index !== -1) this.queue.splice(index, 1);
      };
      const waiter = {
        // Called by _grantWaiters with the slot already counted.
        grant: () => { leave(); resolve({ ok: true, handle: this._handle(), waitedMs: Date.now() - startedAt }); },
        refuse: (/** @type {StreamGateRefusal} */ reason) => {
          leave();
          resolve({ ok: false, reason, waitedMs: Date.now() - startedAt });
        },
      };
      const onAbort = () => waiter.refuse('aborted');
      this.queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => waiter.refuse('timeout'), Math.min(bound, 2 ** 31 - 1));
      timer.unref?.();
    });
  }

  /**
   * Refuse every waiter at once with 'unavailable': the account they wait on
   * was disabled, removed, lost its token or was denied entitlement, so no
   * slot here is worth waiting for. Streams already running keep their slots.
   */
  drain() {
    for (const waiter of [...this.queue]) waiter.refuse('unavailable');
  }

  status() {
    return { active: this.active, queued: this.queue.length, cap: this.cap };
  }

  /** @returns {StreamSlot} */
  _handle() {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (this.active > 0) this.active -= 1;
        this._grantWaiters();
      },
    };
  }

  _grantWaiters() {
    while (this.active < this.cap && this.queue.length > 0) {
      const next = this.queue[0];
      this.active += 1;
      next.grant();
    }
  }
}

/**
 * @param {unknown} value
 * @param {number} fallback
 */
function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 2 ** 31 - 1 ? n : fallback;
}
