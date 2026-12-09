import {
  createRecorder,
  nameOf,
  parseHar,
  proposeRules,
  type Verdict,
  verifyAll,
} from "@semantic-interceptor/learn";
import { mockApi } from "../lab/api";
import { rng } from "../lab/storm";
import { $, sleep } from "./dom";

const ORIGIN = "https://api.demo";
const REQUIRED = 200;

/** Record a little traffic, propose rules, then verify them in shadow mode against the mock API. */
export async function runLearned(onRow: (v: Verdict) => void, seed = 9): Promise<Verdict[]> {
  const api = mockApi(1);
  let t = Date.parse("2026-12-09T10:00:00Z");
  const rec = createRecorder(api.fetch, () => t);
  const r = rng(seed);
  for (let i = 0; i < 16; i++) {
    const a = 1 + Math.floor(r() * 30);
    const b = a + 1 + Math.floor(r() * 5);
    t += 400;
    await rec.fetch(`${ORIGIN}/api/items?ids=${a},${b}`);
    t += 6;
    await rec.fetch(`${ORIGIN}/api/rank?ids=${a},${b}`);
  }
  t += 300;
  await rec.fetch(`${ORIGIN}/api/users/42`);
  t += 15;
  await rec.fetch(`${ORIGIN}/api/users/42`);
  await rec.settled();
  const exchanges = parseHar(rec.toHar());
  const candidates = proposeRules(exchanges);
  for (const c of candidates) onRow({ candidate: c, status: "proposed", comparisons: 0, mismatches: 0 });
  await sleep(300);
  let tick = 0;
  return verifyAll(
    candidates,
    api.fetch,
    exchanges.filter((e) => e.method === "GET").map((e) => e.url),
    {
      required: REQUIRED,
      onProgress: (v) => {
        tick += 1;
        if (tick % 4 === 0 || v.status !== "proposed") onRow(v);
      },
    },
  );
}

function row(list: HTMLElement, v: Verdict): void {
  const id = `rule-${nameOf(v.candidate).replace(/[^a-z0-9]+/gi, "-")}`;
  let li = document.getElementById(id);
  if (!li) {
    li = document.createElement("li");
    li.id = id;
    li.innerHTML = `<span class="rule-name mono"></span><span class="bar" aria-hidden="true"><span></span></span><span class="rule-status mono"></span>`;
    list.append(li);
  }
  li.dataset.status = v.status;
  const name = li.querySelector(".rule-name");
  if (name) name.textContent = nameOf(v.candidate);
  const fill = li.querySelector<HTMLElement>(".bar > span");
  if (fill) fill.style.width = `${Math.min(100, (v.comparisons / REQUIRED) * 100)}%`;
  const status = li.querySelector(".rule-status");
  if (status) {
    status.textContent =
      v.status === "verified"
        ? `verified ✓ ${v.comparisons} identical comparisons (≥ ${REQUIRED}), 0 mismatches`
        : v.status === "rejected"
          ? `rejected ✗ after ${v.comparisons} matches: ${v.firstMismatch?.detail.slice(0, 60) ?? "mismatch"}`
          : `proposed · ${v.comparisons}/${REQUIRED}`;
  }
}

export function initLearned(): void {
  const btn = $<HTMLButtonElement>("learn-run");
  const list = $("learn-list");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    list.replaceChildren();
    const verdicts = await runLearned((v) => row(list, v));
    for (const v of verdicts) row(list, v);
    btn.disabled = false;
  });
}
