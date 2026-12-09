import { type DiffEntry, structuralDiff } from "@semantic-interceptor/core";
import { type ProvenanceRecord, provenanceOf } from "@semantic-interceptor/fetch";
import { Ring } from "./ring.js";

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A merge as seen by the devtools: its provenance plus what each caller received. */
export interface MergeEntry {
  readonly record: ProvenanceRecord;
  /** Parsed body each member received, by member URL. */
  readonly received: Map<string, unknown>;
}

export interface ReplayResult {
  readonly groupId: string;
  readonly members: ReadonlyArray<{ readonly url: string; readonly diff: readonly DiffEntry[] }>;
  /** True when every replayed original equals what the caller received through the merge. */
  readonly identical: boolean;
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Keeps provenance for every merged response in a ring buffer and can replay a merge unmerged:
 * re-issue each original request through the unwrapped fetch and diff it against what the caller
 * received. Equivalence is checked on demand, not claimed.
 */
export class MergeRecorder {
  private readonly ring: Ring<MergeEntry>;
  private readonly byGroup = new Map<string, MergeEntry>();
  private readonly listeners = new Set<() => void>();

  constructor(capacity = 200) {
    this.ring = new Ring(capacity);
  }

  /** Wrap an intercepted fetch: merged responses are recorded (the caller still gets its own body). */
  wrap(f: Fetch): Fetch {
    return async (input, init) => {
      const res = await f(input, init);
      const rec = provenanceOf(res);
      if (rec) {
        const url = new URL(input instanceof Request ? input.url : String(input), rec.sent.url).href;
        const body = await bodyOf(res.clone());
        let entry = this.byGroup.get(rec.groupId);
        if (!entry) {
          entry = { record: rec, received: new Map() };
          this.byGroup.set(rec.groupId, entry);
          this.ring.push(entry);
          // Forget groups the ring has dropped.
          const live = new Set(this.ring.toArray().map((e) => e.record.groupId));
          for (const id of this.byGroup.keys()) if (!live.has(id)) this.byGroup.delete(id);
        }
        entry.received.set(url, body);
        for (const l of this.listeners) l();
      }
      return res;
    };
  }

  entries(): MergeEntry[] {
    return this.ring.toArray();
  }

  clear(): void {
    this.ring.clear();
    this.byGroup.clear();
    for (const l of this.listeners) l();
  }

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Re-issue the group's original requests through `base` (no merging) and diff the results. */
  async replay(groupId: string, base: Fetch): Promise<ReplayResult> {
    const entry = this.byGroup.get(groupId);
    if (!entry) throw new Error(`no merge recorded with group id ${groupId}`);
    const members = await Promise.all(
      [...entry.received.entries()].map(async ([url, got]) => ({
        url,
        diff: structuralDiff(got, await bodyOf(await base(url))),
      })),
    );
    return { groupId, members, identical: members.every((m) => m.diff.length === 0) };
  }
}
