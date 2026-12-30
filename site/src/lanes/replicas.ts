import { createStore, type Store } from "@semantic-interceptor/state";
import { createReplica, memoryNetwork, type Replica } from "@semantic-interceptor/sync";
import { rng } from "../lab/storm";
import { $ } from "./dom";

const rules = {
  state: [
    { path: "counter", op: "sum" as const },
    { path: "tags", op: "setUnion" as const },
    { path: "cursor", op: "last" as const },
    { path: "log", op: "listConcat" as const },
  ],
};
interface S {
  counter: number;
  tags: string[];
  cursor: number;
  log: string[];
}
const initial: S = { counter: 0, tags: [], cursor: 0, log: [] };

/** Three replicas on a hostile in-page network (30% loss, reordering, duplicates). */
export function createLab(seed = 21) {
  const net = memoryNetwork();
  const random = rng(seed);
  let clock = 1_000_000;
  const stores: Array<Store<S>> = [];
  const replicas: Replica[] = [];
  for (let i = 0; i < 3; i++) {
    const store = createStore<S>(initial, rules, { mode: "dev", schedule: () => undefined });
    stores.push(store);
    replicas.push(
      createReplica(store, {
        id: `tab${i + 1}`,
        transport: net.connect(`tab${i + 1}`),
        now: () => clock + i * 3,
      }),
    );
  }
  let increments = 0;
  const allTags = new Set<string>();
  let logItems = 0;
  return {
    stores,
    replicas,
    /** Each replica makes a few random edits; the network then delivers lossily. */
    edit(): void {
      for (const [i, r] of replicas.entries()) {
        for (let k = 0; k < 4; k++) {
          clock += 1 + Math.floor(random() * 3);
          const pick = Math.floor(random() * 4);
          if (pick === 0) {
            const n = 1 + Math.floor(random() * 5);
            increments += n;
            r.update("counter", n);
          } else if (pick === 1) {
            const tag = `#${"abcdefg"[Math.floor(random() * 7)]}`;
            allTags.add(tag);
            r.update("tags", [tag]);
          } else if (pick === 2) {
            r.update("cursor", Math.floor(random() * 100));
          } else {
            logItems += 1;
            r.update("log", `tab${i + 1}·${clock % 1000}`);
          }
        }
      }
      net.deliver({ order: "random", drop: 0.3, duplicate: 0.3, random });
      for (const s of stores) s.flush();
    },
    /** Anti-entropy: every replica broadcasts its full state over a reliable link. */
    sync(): void {
      for (const r of replicas) r.sync();
      net.deliver();
      for (const s of stores) s.flush();
    },
    verdict() {
      const states = stores.map((s) => JSON.stringify(s.getState()));
      const converged = states.every((x) => x === states[0]);
      const st = stores[0]?.getState() ?? initial;
      const correct =
        st.counter === increments && st.tags.length === allTags.size && st.log.length === logItems;
      return { converged, correct, increments, tags: allTags.size, logItems };
    },
  };
}

function render(lab: ReturnType<typeof createLab>): void {
  for (const [i, s] of lab.stores.entries()) {
    const st = s.getState();
    const el = $(`rep-${i + 1}`);
    el.textContent = `counter ${st.counter}\ntags [${st.tags.join(" ")}]\ncursor ${st.cursor}\nlog ${st.log.length} entries`;
  }
  const v = lab.verdict();
  const badge = $("rep-badge");
  badge.dataset.ok = String(v.converged && v.correct);
  badge.dataset.converged = String(v.converged);
  badge.textContent = v.converged
    ? v.correct
      ? `converged ✓ all three replicas identical; counter = ${v.increments} (every increment counted once)`
      : "converged, but not every update has arrived yet"
    : "replicas differ: messages were lost or reordered (run anti-entropy)";
}

export function initReplicas(): void {
  let lab = createLab();
  const strategies = lab.replicas[0]?.strategies() ?? {};
  $("rep-strategies").textContent = Object.entries(strategies)
    .map(([p, s]) => `${p} → ${s}`)
    .join(" · ");
  render(lab);
  $<HTMLButtonElement>("rep-edit").addEventListener("click", () => {
    lab.edit();
    render(lab);
  });
  $<HTMLButtonElement>("rep-sync").addEventListener("click", () => {
    lab.sync();
    render(lab);
  });
  $<HTMLButtonElement>("rep-reset").addEventListener("click", () => {
    lab = createLab(Math.floor(Math.random() * 1e9));
    render(lab);
  });
}
