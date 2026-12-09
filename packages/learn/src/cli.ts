import { readFileSync, writeFileSync } from "node:fs";
import { emitRules } from "./emit.js";
import { parseHar } from "./har.js";
import { nameOf, proposeRules } from "./propose.js";
import { verifyAll } from "./shadow.js";

const USAGE = `usage: si learn --har <traffic.har> [--out interceptor.rules.ts] [--shadow-base <url>]
                [--required 200] [--date YYYY-MM-DD]

  --har          HAR 1.2 file exported from browser devtools (or createRecorder().toHar())
  --out          where to write the reviewed rules file (default: print to stdout)
  --shadow-base  dev or staging origin to replay recorded GETs against for shadow verification;
                 without it, fetch rules stay commented out as not verified
  --required     identical comparisons needed before a rule is verified (default 200)
  --date         date written into provenance comments (default: today)`;

/**
 * Move recorded URLs onto the shadow-base origin by setting their parts, so a recorded path such as
 * "//attacker.example/x" can never resolve to another host. Anything that would leave it is dropped.
 */
export function onOrigin(urls: readonly URL[], base: string): URL[] {
  const origin = new URL(base).origin;
  return urls
    .map((u) => {
      const r = new URL(base);
      r.pathname = u.pathname;
      r.search = u.search;
      return r;
    })
    .filter((r) => r.origin === origin);
}

/** Entry point of the `si` binary. Returns the process exit code. */
export async function main(argv: readonly string[], log: (s: string) => void = console.log): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd !== "learn") {
    log(USAGE);
    return cmd === "--help" || cmd === "-h" ? 0 : 2;
  }
  const opts: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (!a.startsWith("--") || i + 1 >= rest.length) {
      log(`unknown or incomplete argument: ${a}\n${USAGE}`);
      return 2;
    }
    opts[a.slice(2)] = rest[++i] as string;
  }
  for (const k of Object.keys(opts)) {
    if (!["har", "out", "shadow-base", "required", "date"].includes(k)) {
      log(`unknown argument: --${k}\n${USAGE}`);
      return 2;
    }
  }
  if (!opts.har) {
    log(USAGE);
    return 2;
  }
  let exchanges: ReturnType<typeof parseHar>;
  try {
    exchanges = parseHar(JSON.parse(readFileSync(opts.har, "utf8")));
  } catch (err) {
    log(`cannot read HAR file ${opts.har}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const candidates = proposeRules(exchanges);
  const required = Number(opts.required ?? 200);
  if (!Number.isInteger(required) || required < 1 || required > 1_000_000) {
    log(`--required must be a whole number from 1 to 1,000,000, got ${opts.required}`);
    return 2;
  }
  if (opts.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
    log(`--date must look like YYYY-MM-DD, got ${opts.date}`);
    return 2;
  }
  let requests = exchanges.filter((e) => e.method === "GET").map((e) => e.url);
  const base = opts["shadow-base"];
  if (base !== undefined) {
    let u: URL | undefined;
    try {
      u = new URL(base);
    } catch {
      u = undefined;
    }
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) {
      log(`--shadow-base must be an http(s) origin, got ${base}`);
      return 2;
    }
  }
  if (base) requests = onOrigin(requests, base);
  const f = base
    ? (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)
    : () => Promise.reject(new Error("no --shadow-base"));
  const verdicts = await verifyAll(
    base ? candidates : candidates.filter((c) => c.kind === "fold"),
    f,
    requests,
    { required },
  );
  if (!base)
    for (const c of candidates)
      if (c.kind !== "fold")
        verdicts.push({ candidate: c, status: "proposed", comparisons: 0, mismatches: 0 });
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const src = emitRules(verdicts, { date, required });
  if (opts.out) writeFileSync(opts.out, src);
  else log(src);
  for (const v of verdicts)
    log(
      `${v.status.padEnd(8)} ${nameOf(v.candidate)} (${v.comparisons} comparisons, ${v.mismatches} mismatches)`,
    );
  return 0;
}
