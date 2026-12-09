/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Mount {
  at: number;
  ids: number[];
}

/** A burst of component mounts: each asks for 1-3 items with Zipf popularity over `catalogue` items. */
export function storm(seed: number, mounts: number, spreadMs: number, catalogue = 40): Mount[] {
  const r = rng(seed);
  const w = Array.from({ length: catalogue }, (_, i) => 1 / (i + 1) ** 1.1);
  const total = w.reduce((a, b) => a + b, 0);
  const draw = (): number => {
    let u = r() * total;
    for (let i = 0; i < catalogue; i++) {
      u -= w[i] ?? 0;
      if (u <= 0) return i + 1;
    }
    return catalogue;
  };
  const out: Mount[] = [];
  for (let i = 0; i < mounts; i++) {
    const k = 1 + Math.floor(r() * 3);
    const ids: number[] = [];
    while (ids.length < k) {
      const id = draw();
      if (!ids.includes(id)) ids.push(id);
    }
    out.push({ at: Math.floor(r() * spreadMs), ids });
  }
  return out.sort((a, b) => a.at - b.at);
}
