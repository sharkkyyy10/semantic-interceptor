import type { Candidate } from "./propose.js";
import type { Verdict } from "./shadow.js";

export interface EmitOptions {
  /** Date recorded in provenance comments (YYYY-MM-DD). */
  readonly date: string;
  /** Batch window for emitted batch rules. Default 8 ms. */
  readonly windowMs?: number;
  /** Comparisons that were required for "verified". Default 200. */
  readonly required?: number;
}

const q = (s: string): string => JSON.stringify(s);

function provenance(v: Verdict, o: EmitOptions): string {
  const c = v.candidate;
  const how = c.kind === "fold" ? "replay comparisons" : "shadow comparisons";
  return `${c.evidence} samples · ${v.comparisons} ${how}, ${v.mismatches} mismatches · ${o.date} · endpoints: ${c.endpoints.join(", ")}`;
}

function ruleSource(c: Candidate, o: EmitOptions, prov: string): string {
  if (c.kind === "dedupe") return `{ match: ${q(c.match)}, provenance: ${q(prov)} }`;
  if (c.kind === "batch") {
    const enc = c.encode === "repeat" ? `, encode: "repeat"` : "";
    return `{\n      match: ${q(c.match)},\n      batch: { param: ${q(c.param)}, op: "setUnion", windowMs: ${o.windowMs ?? 8}${enc}, split: splitById(${q(c.idField)}) },\n      provenance: ${q(prov)},\n    }`;
  }
  const fold = Object.entries(c.fold)
    .map(([k, op]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : q(k)}: ${q(op)}`)
    .join(", ");
  return `{ event: ${q(c.event)}, fold: { ${fold} } }`;
}

/**
 * Write an `interceptor.rules.ts` for review. Verified rules are active; proposed and rejected
 * ones stay as comments with the reason, so nothing unverified can merge traffic. Every rule
 * carries a provenance comment (samples, comparisons, date, endpoints).
 */
export function emitRules(verdicts: readonly Verdict[], options: EmitOptions): string {
  const sections: Record<"fetch" | "telemetry", string[]> = { fetch: [], telemetry: [] };
  for (const v of verdicts) {
    const c = v.candidate;
    const prov = provenance(v, options);
    const src = ruleSource(c, options, prov);
    const where = c.kind === "fold" ? "telemetry" : "fetch";
    const label = `${c.kind}${c.kind === "batch" ? ` on "${c.param}"` : ""}`;
    if (v.status === "verified") {
      sections[where].push(`    // learned ${label}: ${prov}\n    ${src},`);
    } else {
      const why =
        v.status === "rejected"
          ? `REJECTED by shadow verification: ${v.firstMismatch?.detail ?? "mismatch"}`
          : `NOT VERIFIED (${v.comparisons}/${options.required ?? 200} comparisons): run si learn with --shadow-base against a dev or staging API`;
      const commented = src
        .split("\n")
        .map((l) => `    // ${l.trimStart()}`)
        .join("\n");
      sections[where].push(`    // ${why}\n    // ${label}: ${prov}\n${commented}`);
    }
  }
  const usesSplit = verdicts.some((v) => v.candidate.kind === "batch" && v.status === "verified");
  return [
    "// Rules learned from recorded traffic by `si learn`. Review before use.",
    "// Only rules that passed shadow verification are active; the compiler still checks every operator's laws.",
    'import { defineRules } from "@semantic-interceptor/core";',
    usesSplit ? 'import { splitById } from "@semantic-interceptor/fetch";' : "",
    "",
    "export default defineRules({",
    "  fetch: [",
    ...sections.fetch,
    "  ],",
    "  telemetry: [",
    ...sections.telemetry,
    "  ],",
    "});",
    "",
  ]
    .filter((l, i) => l !== "" || i > 3)
    .join("\n");
}
