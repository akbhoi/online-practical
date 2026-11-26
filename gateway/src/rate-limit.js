// Fixed-window counters kept in memory. The gateway is a single process on a
// single VM, so in-memory state is the whole truth; it resets on restart,
// which is acceptable for throttling.
export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.windows = new Map();
    this.sweepTimer = setInterval(() => this.sweep(), windowMs);
    this.sweepTimer.unref();
  }

  // Records one hit for key. Returns 0 if allowed, otherwise the number of
  // seconds until the window resets.
  hit(key) {
    const now = this.now();
    let entry = this.windows.get(key);
    if (!entry || now - entry.start >= this.windowMs) {
      entry = { start: now, count: 0 };
      this.windows.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > this.limit) {
      return Math.max(1, Math.ceil((entry.start + this.windowMs - now) / 1000));
    }
    return 0;
  }

  // True if key is already over the limit, without recording a hit.
  blocked(key) {
    const entry = this.windows.get(key);
    if (!entry || this.now() - entry.start >= this.windowMs) return 0;
    return entry.count >= this.limit
      ? Math.max(1, Math.ceil((entry.start + this.windowMs - this.now()) / 1000))
      : 0;
  }

  reset(key) {
    this.windows.delete(key);
  }

  sweep() {
    const now = this.now();
    for (const [key, entry] of this.windows) {
      if (now - entry.start >= this.windowMs) this.windows.delete(key);
    }
  }

  close() {
    clearInterval(this.sweepTimer);
  }
}

export class TooManyRequestsError extends Error {
  constructor(message, retryAfterSeconds) {
    super(message);
    this.status = 429;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
