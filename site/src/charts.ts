import { formatBytes, logTicks, scale, ticks } from "./lab/scale";

export interface MbbPoint {
  budget: number;
  quality: number;
  ci_low: number;
  ci_high: number;
  n: number;
  window_ms?: number;
  requests_per_1000?: number;
  p50_ms?: number;
  p95_ms?: number;
}
export interface Mbb {
  task: string;
  quality_metric: string;
  budget_unit: string;
  runs: Array<{ method: string; points: MbbPoint[] }>;
  generated_by: string;
  environment: { seed: number };
}

/** Validated categorical palette (paper surface): identity also carried by marker shape and direct labels. */
export const SERIES: Record<
  string,
  { color: string; shape: "circle" | "square" | "triangle" | "diamond"; label: string }
> = {
  ours: { color: "#C2410C", shape: "circle", label: "Semantic Interceptor (batch windows)" },
  "baseline:no-interceptor": { color: "#2B6CB0", shape: "square", label: "No interceptor" },
  "baseline:dedupe-only": { color: "#4D7C0F", shape: "triangle", label: "Dedupe only" },
  "ours:auto-window": { color: "#7C3AED", shape: "diamond", label: "Self-tuning window" },
};

const NS = "http://www.w3.org/2000/svg";
const el = (name: string, attrs: Record<string, string | number>, text?: string): SVGElement => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (text !== undefined) e.textContent = text;
  return e;
};

function marker(shape: string, x: number, y: number, color: string): SVGElement {
  const common = { fill: color, stroke: "#FBFAF6", "stroke-width": 2 };
  if (shape === "square") return el("rect", { x: x - 5, y: y - 5, width: 10, height: 10, rx: 2, ...common });
  if (shape === "diamond")
    return el("path", { d: `M${x} ${y - 7} L${x + 7} ${y} L${x} ${y + 7} L${x - 7} ${y} Z`, ...common });
  if (shape === "triangle")
    return el("path", { d: `M${x} ${y - 6} L${x + 6} ${y + 5} L${x - 6} ${y + 5} Z`, ...common });
  return el("circle", { cx: x, cy: y, r: 5.5, ...common });
}

interface ChartSpec {
  host: HTMLElement;
  title: string;
  x: (p: MbbPoint) => number;
  y: (p: MbbPoint) => number;
  yDomain: [number, number];
  yLabel: string;
  yFormat: (v: number) => string;
  xLabel: string;
  source: string;
  describe: (method: string, p: MbbPoint) => string;
  height?: number;
}

/** Draw a dot/line chart of the MBB runs with a log x axis, hover/focus tooltips and direct labels. */
export function drawChart(mbb: Mbb, spec: ChartSpec): void {
  const W = 640;
  const H = spec.height ?? 340;
  const m = { l: 64, r: 24, t: 16, b: 56 };
  const pts = mbb.runs.flatMap((r) => r.points);
  const xs = pts.map(spec.x);
  const xmin = Math.min(...xs) * 0.7;
  const xmax = Math.max(...xs) * 1.4;
  const sx = scale(xmin, xmax, m.l, W - m.r, true);
  const sy = scale(spec.yDomain[0], spec.yDomain[1], H - m.b, m.t);
  const svg = el("svg", {
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": spec.title,
    class: "chart",
  }) as SVGSVGElement;
  for (const t of ticks(spec.yDomain[0], spec.yDomain[1], 4)) {
    svg.append(el("line", { x1: m.l, x2: W - m.r, y1: sy(t), y2: sy(t), class: "grid" }));
    svg.append(
      el("text", { x: m.l - 8, y: sy(t) + 4, "text-anchor": "end", class: "tick" }, spec.yFormat(t)),
    );
  }
  for (const t of logTicks(xmin, xmax)) {
    svg.append(el("line", { x1: sx(t), x2: sx(t), y1: H - m.b, y2: H - m.b + 4, class: "axis" }));
    svg.append(
      el("text", { x: sx(t), y: H - m.b + 18, "text-anchor": "middle", class: "tick" }, formatBytes(t)),
    );
  }
  svg.append(el("line", { x1: m.l, x2: W - m.r, y1: H - m.b, y2: H - m.b, class: "axis" }));
  svg.append(
    el("text", { x: (m.l + W - m.r) / 2, y: H - 12, "text-anchor": "middle", class: "label" }, spec.xLabel),
  );
  svg.append(
    el(
      "text",
      {
        x: 14,
        y: (m.t + H - m.b) / 2,
        transform: `rotate(-90 14 ${(m.t + H - m.b) / 2})`,
        "text-anchor": "middle",
        class: "label",
      },
      spec.yLabel,
    ),
  );
  const tip = document.createElement("div");
  tip.className = "tooltip mono";
  tip.hidden = true;
  mbb.runs.forEach((run, runIndex) => {
    const s = SERIES[run.method] ?? { color: "#57606A", shape: "circle" as const, label: run.method };
    const sorted = [...run.points].sort((a, b) => spec.x(a) - spec.x(b));
    if (sorted.length > 1) {
      const d = sorted
        .map((p, i) => `${i ? "L" : "M"}${sx(spec.x(p)).toFixed(1)} ${sy(spec.y(p)).toFixed(1)}`)
        .join(" ");
      svg.append(el("path", { d, fill: "none", stroke: s.color, "stroke-width": 2 }));
    }
    for (const p of sorted) {
      const g = el("g", { tabindex: 0, role: "img", "aria-label": spec.describe(s.label, p), class: "pt" });
      g.append(el("circle", { cx: sx(spec.x(p)), cy: sy(spec.y(p)), r: 12, fill: "transparent" }));
      g.append(marker(s.shape, sx(spec.x(p)), sy(spec.y(p)), s.color));
      const show = (): void => {
        tip.textContent = spec.describe(s.label, p);
        tip.hidden = false;
        tip.style.left = `${(sx(spec.x(p)) / W) * 100}%`;
        tip.style.top = `${(sy(spec.y(p)) / H) * 100}%`;
      };
      g.addEventListener("pointerenter", show);
      g.addEventListener("focus", show);
      g.addEventListener("pointerleave", () => {
        tip.hidden = true;
      });
      g.addEventListener("blur", () => {
        tip.hidden = true;
      });
      svg.append(g);
    }
    // Direct label: the cheapest point of our curve, the single point of each baseline.
    const anchorP = run.method === "ours" ? sorted[0] : sorted[sorted.length - 1];
    if (anchorP) {
      const ax = sx(spec.x(anchorP));
      const right = ax < W / 2;
      svg.append(
        el(
          "text",
          {
            x: ax + (right ? 10 : -10),
            // Baselines sit close together: alternate their labels above and below the point.
            y: sy(spec.y(anchorP)) + (runIndex === 2 ? 20 : -10),
            "text-anchor": right ? "start" : "end",
            class: "dlabel",
          },
          s.label,
        ),
      );
    }
  });
  const fig = document.createElement("figure");
  fig.className = "chart-fig";
  const wrap = document.createElement("div");
  wrap.className = "chart-wrap";
  wrap.append(svg, tip);
  const legend = document.createElement("ul");
  legend.className = "legend";
  for (const run of mbb.runs) {
    const s = SERIES[run.method];
    if (!s) continue;
    const li = document.createElement("li");
    li.innerHTML = `<svg width="14" height="14" aria-hidden="true" viewBox="0 0 14 14"></svg>${s.label}`;
    li.querySelector("svg")?.append(marker(s.shape, 7, 7, s.color));
    legend.append(li);
  }
  const cap = document.createElement("figcaption");
  cap.innerHTML = `<strong>${spec.title}</strong> ${spec.source}`;
  fig.append(legend, wrap, cap);
  spec.host.replaceChildren(fig);
}

export function renderResults(mbb: Mbb): void {
  const src = `Source: <code>results/mbb.json</code> (<code>${mbb.generated_by}</code>, seed ${mbb.environment.seed}). Simulated HTTP/1.1 API, 6 connections, 30 ms RTT; x axis is logarithmic.`;
  const host1 = document.getElementById("chart-pareto");
  const host2 = document.getElementById("chart-latency");
  const pct = (v: number) => `${(v * 100).toFixed(v === 1 ? 0 : 1)}%`;
  const describe = (label: string, p: MbbPoint) =>
    `${label}${p.window_ms ? ` (${p.window_ms} ms window)` : ""}: ${formatBytes(p.budget)} per 1,000 mounts, ` +
    `${p.requests_per_1000} requests, p95 ${p.p95_ms} ms, results identical ${pct(p.quality)} (95% CI ${pct(p.ci_low)}–${pct(p.ci_high)}, n = ${p.n})`;
  if (host1) {
    drawChart(mbb, {
      host: host1,
      title: "Quality against network budget.",
      x: (p) => p.budget,
      y: (p) => p.quality,
      yDomain: [0.9, 1],
      height: 240,
      yLabel: "Results identical to unmerged (%)",
      yFormat: pct,
      xLabel: "Bytes on the wire per 1,000 component mounts (log scale)",
      source: src,
      describe,
    });
  }
  if (host2) {
    const p95s = mbb.runs.flatMap((r) => r.points.map((p) => p.p95_ms ?? 0));
    drawChart(mbb, {
      host: host2,
      title: "Latency against network budget.",
      x: (p) => p.budget,
      y: (p) => p.p95_ms ?? 0,
      yDomain: [0, Math.ceil(Math.max(...p95s) / 100) * 100],
      yLabel: "p95 latency per mount (ms)",
      yFormat: (v) => `${v}`,
      xLabel: "Bytes on the wire per 1,000 component mounts (log scale)",
      source: src,
      describe,
    });
  }
  const tbody = document.querySelector("#mbb-table tbody");
  if (tbody) {
    tbody.replaceChildren();
    for (const run of mbb.runs) {
      for (const p of [...run.points].sort((a, b) => a.budget - b.budget)) {
        const tr = document.createElement("tr");
        const name = `${SERIES[run.method]?.label ?? run.method}${p.window_ms ? `, ${p.window_ms} ms` : ""}`;
        for (const c of [
          name,
          formatBytes(p.budget),
          String(p.requests_per_1000),
          `${p.p95_ms}`,
          pct(p.quality),
        ]) {
          const td = document.createElement("td");
          td.textContent = c;
          tr.append(td);
        }
        tbody.append(tr);
      }
    }
  }
}
