/**
 * Forward chain events to the API at least once.
 *
 * An event counts as handled only after the API answers 2xx. Before this, the order id was remembered before the POST,
 * so one failed POST meant the event was never sent again, not even by backfill.
 */
class EventForwarder {
  constructor({ post, maxAttempts = 60, baseDelayMs = 1000, maxDelayMs = 30000, remember = 50000, sleep, log = console }) {
    this.post = post;
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.remember = remember;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = log;
    this.done = new Set();
    this.inFlight = new Map();
    this.failed = 0;
    this.sent = 0;
  }

  /** Resolves true when delivered (now or earlier), 'rejected' on a permanent 4xx, false when every attempt failed (about 30 minutes). */
  forward(kind, orderId, path, payload) {
    const key = `${kind}:${orderId}:${payload.transactionHash || ''}`;
    if (this.done.has(key)) return Promise.resolve(true);
    if (this.inFlight.has(key)) return this.inFlight.get(key);
    const run = this._deliver(key, path, payload).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  async _deliver(key, path, payload) {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        await this.post(path, payload);
        this.done.add(key);
        if (this.done.size > this.remember) this.done.delete(this.done.values().next().value);
        this.sent += 1;
        return true;
      } catch (err) {
        const status = err.response?.status;
        // A 4xx other than 408, 425 and 429 will not change on retry. 401 can: each attempt is signed again with a new timestamp.
        const permanent = status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status);
        this.log.error(`forward failed ${key} attempt=${attempt} status=${status || err.code || err.message}`);
        if (permanent) { this.failed += 1; return 'rejected'; }
        if (attempt === this.maxAttempts) break;
        await this.sleep(Math.min(this.baseDelayMs * 2 ** (attempt - 1), this.maxDelayMs));
      }
    }
    this.failed += 1;
    return false;
  }
}

module.exports = EventForwarder;
