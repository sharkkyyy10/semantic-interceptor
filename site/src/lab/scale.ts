/** A linear or log10 scale from a domain to a pixel range. */
export function scale(d0: number, d1: number, r0: number, r1: number, log = false): (v: number) => number {
  const f = log ? Math.log10 : (v: number) => v;
  const a = f(d0);
  const b = f(d1);
  return (v) => r0 + ((f(v) - a) / (b - a || 1)) * (r1 - r0);
}

/** Round tick values for a linear domain. */
export function ticks(d0: number, d1: number, count = 5): number[] {
  const span = d1 - d0;
  if (!(span > 0)) return [d0];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(d0 / step) * step; v <= d1 + step * 1e-9; v += step)
    out.push(Number(v.toPrecision(12)));
  return out;
}

/** Powers of ten (and 2x, 5x) inside a log domain. */
export function logTicks(d0: number, d1: number): number[] {
  const out: number[] = [];
  for (let e = Math.floor(Math.log10(d0)); e <= Math.ceil(Math.log10(d1)); e++) {
    for (const m of [1, 2, 5]) {
      const v = m * 10 ** e;
      if (v >= d0 && v <= d1) out.push(v);
    }
  }
  return out;
}

/** 133000 -> "133 kB", 1200000 -> "1.2 MB". */
export function formatBytes(b: number): string {
  if (b >= 1e6) return `${(b / 1e6).toFixed(b >= 1e7 ? 0 : 1)} MB`;
  if (b >= 1e3) return `${(b / 1e3).toFixed(b >= 1e4 ? 0 : 1)} kB`;
  return `${Math.round(b)} B`;
}
