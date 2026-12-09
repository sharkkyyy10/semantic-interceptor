import type { MergeRecorder, ReplayResult } from "./recorder.js";

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const CSS = `
.si-devtools{position:fixed;right:12px;bottom:12px;width:min(420px,calc(100vw - 24px));max-height:60vh;overflow:auto;
background:#1f2328;color:#fbfaf6;font:12px/1.5 ui-monospace,monospace;border-radius:8px;padding:12px;z-index:2147483647;
box-shadow:0 8px 32px rgba(0,0,0,.3)}
.si-devtools h2{font-size:13px;margin:0 0 8px}.si-devtools ol{list-style:none;margin:0;padding:0}
.si-devtools li{border-top:1px solid #3d444d;padding:6px 0}.si-devtools .bar{display:inline-block;height:6px;background:#c2410c;border-radius:3px;vertical-align:middle;margin-right:6px}
.si-devtools button{font:inherit;background:#fbfaf6;color:#1f2328;border:0;border-radius:4px;padding:2px 8px;cursor:pointer}
.si-devtools .ok{color:#7ee2a8}.si-devtools .bad{color:#ff9b8f}`;

/**
 * Mount the in-page overlay, toggled with Shift+Alt+S. It shows merges as a grouped timeline and
 * offers "replay unmerged" per merge, with the structural diff of the results.
 */
export function mountOverlay(
  doc: Document,
  recorder: MergeRecorder,
  base: Fetch,
): { toggle: () => void; destroy: () => void } {
  const style = doc.createElement("style");
  style.textContent = CSS;
  const panel = doc.createElement("aside");
  panel.className = "si-devtools";
  panel.setAttribute("aria-label", "Semantic Interceptor devtools");
  panel.hidden = true;
  doc.head.append(style);
  doc.body.append(panel);
  const results = new Map<string, ReplayResult>();

  const render = (): void => {
    if (panel.hidden) return;
    const entries = recorder.entries();
    const t0 = entries[0]?.record.at ?? 0;
    panel.replaceChildren();
    const h = doc.createElement("h2");
    h.textContent = `Merges (${entries.length}) · Shift+Alt+S to close`;
    const ol = doc.createElement("ol");
    for (const e of entries) {
      const li = doc.createElement("li");
      const r = e.record;
      const bar = doc.createElement("span");
      bar.className = "bar";
      bar.style.width = `${Math.min(120, 8 * r.members.length)}px`;
      const label = doc.createElement("span");
      label.textContent = `+${Math.round(r.at - t0)} ms ${r.kind} ${r.rule}: ${r.members.length} requests → 1 `;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.textContent = "replay unmerged";
      const out = doc.createElement("div");
      const res = results.get(r.groupId);
      if (res) {
        const n = res.members.reduce((a, m) => a + m.diff.length, 0);
        out.className = res.identical ? "ok" : "bad";
        out.textContent = res.identical
          ? "identical ✓ (empty diff)"
          : `${n} differences: ${JSON.stringify(res.members.find((m) => m.diff.length)?.diff[0])}`;
      }
      btn.addEventListener("click", async () => {
        results.set(r.groupId, await recorder.replay(r.groupId, base));
        render();
      });
      li.append(bar, label, btn, out);
      ol.append(li);
    }
    panel.append(h, ol);
  };

  const toggle = (): void => {
    panel.hidden = !panel.hidden;
    render();
  };
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.shiftKey && ev.altKey && (ev.code === "KeyS" || ev.key.toLowerCase() === "s")) toggle();
  };
  doc.addEventListener("keydown", onKey);
  const off = recorder.onChange(render);
  return {
    toggle,
    destroy() {
      off();
      doc.removeEventListener("keydown", onKey);
      panel.remove();
      style.remove();
    },
  };
}
