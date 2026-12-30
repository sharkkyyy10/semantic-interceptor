/**
 * A self-tuning batch window.
 *
 * Batching trades waiting (the window) for fewer requests. Whether that pays depends on the server:
 * behind a connection pool (HTTP/1.1) every extra request in flight queues, so merging cuts latency;
 * with multiplexing (HTTP/2) nothing queues and the window is pure delay. The controller learns which
 * case it is in from its own traffic and picks the window that minimises the predicted latency:
 *
 * - Server model: response time r = a + b * k, where k is the number of requests in flight when one is
 *   sent. Fitted online by exponentially weighted least squares; b ~ 0 means "nothing queues".
 * - Arrival rate lambda: calls per millisecond over a short recent horizon (traffic is bursty).
 * - For a window w, a request carries n = 1 + lambda * w calls, so requests arrive at mu = lambda / n.
 *   Little's law gives k = mu * r, so k = mu * a / (1 - mu * b) (unstable if mu * b >= 1).
 *   A caller waits w * (1 + lambda * w / 2) / (1 + lambda * w) on average in the window (the first
 *   waits w, the rest w / 2), then r = a + b * k. The cheapest candidate wins.
 */
export interface WindowModel {
  /** Base response time (ms) and queueing slope (ms per request in flight). */
  readonly a: number;
  readonly b: number;
  /** Calls per millisecond. */
  readonly lambda: number;
  readonly samples: number;
}

export interface AdaptiveOptions {
  /** Largest window considered. Default 32 ms. */
  readonly maxMs?: number;
  /** Window used until the model has enough data. Default 2 ms. */
  readonly warmupMs?: number;
  /** Forgetting factor per sample for the server model. Default 0.97. */
  readonly forget?: number;
}

const GRID = [0, 1, 2, 4, 8, 16, 32, 64, 128];

export class WindowController {
  private s0 = 0;
  private sk = 0;
  private sr = 0;
  private skk = 0;
  private skr = 0;
  private n = 0;
  private readonly arrivals: number[] = [];
  private readonly grid: number[];
  private readonly warmup: number;
  private readonly forget: number;
  private readonly horizon: number;
  /** The last window chosen. */
  last: number;

  constructor(options: AdaptiveOptions = {}) {
    const max = options.maxMs ?? 32;
    this.grid = GRID.filter((w) => w <= max);
    this.warmup = Math.min(options.warmupMs ?? 2, max);
    this.forget = options.forget ?? 0.97;
    this.horizon = Math.max(32, 4 * max);
    this.last = this.warmup;
  }

  /** Record a call arriving at time t (ms). */
  observeArrival(t: number): void {
    this.arrivals.push(t);
    if (this.arrivals.length > 256) this.arrivals.shift();
  }

  /** Record a network request: k requests were in flight when it was sent, and it took r ms. */
  observeResponse(k: number, r: number): void {
    if (!(Number.isFinite(k) && Number.isFinite(r) && r >= 0 && k >= 0)) return;
    const f = this.forget;
    this.s0 = this.s0 * f + 1;
    this.sk = this.sk * f + k;
    this.sr = this.sr * f + r;
    this.skk = this.skk * f + k * k;
    this.skr = this.skr * f + k * r;
    this.n += 1;
  }

  /** The current model (a, b, lambda). */
  model(): WindowModel {
    const den = this.s0 * this.skk - this.sk * this.sk;
    let b = den > 1e-9 * Math.max(1, this.s0 * this.skk) ? (this.s0 * this.skr - this.sk * this.sr) / den : 0;
    b = Math.max(0, b);
    const a = this.s0 > 0 ? Math.max(0, (this.sr - b * this.sk) / this.s0) : 0;
    return { a, b, lambda: this.rate(), samples: this.n };
  }

  /**
   * Current arrival rate (calls per ms) over a short recent horizon. Traffic comes in bursts (a
   * route change mounts many components at once): a long average would mix the burst with the quiet
   * time around it and badly underestimate the load the window has to absorb.
   */
  private rate(): number {
    const xs = this.arrivals;
    const t = xs[xs.length - 1];
    if (t === undefined) return 0;
    let i = xs.length - 1;
    while (i > 0 && t - (xs[i - 1] as number) <= this.horizon) i--;
    const count = xs.length - i;
    const span = t - (xs[i] as number);
    // Continuous in the span (no jump at a threshold); a single call gives one per horizon.
    return count >= 2 ? (count - 1) / Math.max(span, 1) : 1 / this.horizon;
  }

  /** Predicted latency per caller for window w under a model; Infinity when the queue is unstable. */
  static predict(m: WindowModel, w: number): number {
    const perRequest = 1 + m.lambda * w;
    const mu = m.lambda / perRequest;
    if (mu * m.b >= 1) return Number.POSITIVE_INFINITY;
    const k = (mu * m.a) / (1 - mu * m.b);
    const wait = (w * (1 + (m.lambda * w) / 2)) / perRequest;
    return wait + m.a + m.b * k;
  }

  /** Choose the window for the next batch. */
  choose(): number {
    const m = this.model();
    if (m.samples < 8 || this.arrivals.length < 2) {
      this.last = this.warmup;
      return this.last;
    }
    let best = this.grid[0] ?? 0;
    let bestCost = Number.POSITIVE_INFINITY;
    for (const w of this.grid) {
      const c = WindowController.predict(m, w);
      // Prefer the smaller window on ties (strictly better is required to wait longer).
      if (c < bestCost - 1e-9) {
        best = w;
        bestCost = c;
      }
    }
    // Every window predicts an unstable queue: wait as long as allowed, which cuts the request rate most.
    if (!Number.isFinite(bestCost)) best = this.grid[this.grid.length - 1] ?? 0;
    this.last = best;
    return best;
  }
}
