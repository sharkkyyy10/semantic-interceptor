/** A hybrid logical clock stamp: physical milliseconds, a counter, and the replica id (tie-breaker). */
export type Stamp = readonly [l: number, c: number, id: string];

/** Largest clock counter (peers' stamps beyond it are refused when decoded). */
export const MAX_COUNTER = 2 ** 31;

/** Total order on stamps: time, then counter, then replica id. */
export function compareStamps(a: Stamp, b: Stamp): number {
  return a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
}

/**
 * Hybrid logical clock (Kulkarni et al.): stamps follow physical time when clocks agree and stay
 * monotone and causally ordered when they do not. Stamps from peers too far in the future are
 * refused, so one bad clock cannot drag every replica forward.
 */
export class Hlc {
  private l = 0;
  private c = 0;

  constructor(
    readonly id: string,
    private readonly now: () => number,
    readonly maxDriftMs = 60_000,
  ) {}

  /** A stamp for a local event. */
  tick(): Stamp {
    const pt = Math.floor(this.now());
    if (pt > this.l) {
      this.l = pt;
      this.c = 0;
    } else {
      this.c += 1;
    }
    this.carry();
    return [this.l, this.c, this.id];
  }

  /** Keep the counter bounded: past the limit, logical time moves on by a millisecond instead. */
  private carry(): void {
    if (this.c > MAX_COUNTER) {
      this.l += 1;
      this.c = 0;
    }
  }

  /** Whether a peer's stamp is within the allowed drift. */
  acceptable(s: Stamp): boolean {
    return s[0] <= Math.floor(this.now()) + this.maxDriftMs;
  }

  /** Advance past a peer's stamp (call only for acceptable stamps). */
  observe(s: Stamp): void {
    const pt = Math.floor(this.now());
    const l = Math.max(this.l, s[0], pt);
    if (l === this.l && l === s[0]) this.c = Math.max(this.c, s[1]) + 1;
    else if (l === this.l) this.c += 1;
    else if (l === s[0]) this.c = s[1] + 1;
    else this.c = 0;
    this.l = l;
    this.carry();
  }
}
