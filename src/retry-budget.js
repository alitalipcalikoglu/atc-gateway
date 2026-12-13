/**
 * Per-route retry budget: within each one-minute window, retries may be at most `budgetPercent` of
 * the requests the route received (rounded up, so a route with any traffic may retry at least once
 * a minute). Keeps a failing upstream from being hit with a multiple of its normal load by retries.
 */
export class RetryBudget {
  static WINDOW_MS = 60_000;

  /** @param {() => number} [now] */
  constructor(now = Date.now) {
    this.now = now;
    /** @type {Map<string, { start: number, requests: number, retries: number }>} */
    this.windows = new Map();
  }

  /** @param {string} routeId */
  #window(routeId) {
    const now = this.now();
    let w = this.windows.get(routeId);
    if (!w || now - w.start >= RetryBudget.WINDOW_MS) {
      w = { start: now, requests: 0, retries: 0 };
      this.windows.set(routeId, w);
    }
    return w;
  }

  /** A request arrived on a route with a retry policy. @param {string} routeId */
  request(routeId) {
    this.#window(routeId).requests += 1;
  }

  /**
   * Whether one more retry fits the budget right now.
   * @param {string} routeId
   * @param {number} percent
   */
  allows(routeId, percent) {
    const w = this.#window(routeId);
    return w.retries < Math.ceil((w.requests * percent) / 100);
  }

  /** A retry is being sent. @param {string} routeId */
  spend(routeId) {
    this.#window(routeId).retries += 1;
  }

  /** Forget windows of routes that no longer exist (after a reload). @param {Set<string>} ids */
  retain(ids) {
    for (const k of this.windows.keys()) if (!ids.has(k)) this.windows.delete(k);
  }
}
