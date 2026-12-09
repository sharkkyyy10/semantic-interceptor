import type { BuiltinName } from "@semantic-interceptor/core";
import type { Exchange } from "./har.js";
import { listParam, normalizePath } from "./normalize.js";

/** Share identical in-flight GETs on a route. */
export interface DedupeCandidate {
  readonly kind: "dedupe";
  readonly match: string;
  /** Pairs of identical GETs seen within the window. */
  readonly evidence: number;
  readonly endpoints: readonly string[];
}

/** Merge list requests on a route through a query parameter. */
export interface BatchCandidate {
  readonly kind: "batch";
  readonly match: string;
  readonly param: string;
  readonly idField: string;
  readonly encode: "comma" | "repeat";
  /** Requests whose response matched the requested ids. */
  readonly evidence: number;
  readonly endpoints: readonly string[];
}

/** Fold telemetry events of one type. */
export interface FoldCandidate {
  readonly kind: "fold";
  readonly event: string;
  readonly fold: Readonly<Record<string, BuiltinName>>;
  /** Events seen. */
  readonly evidence: number;
  readonly endpoints: readonly string[];
  /** The recorded events, for verification by replay. */
  readonly samples: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export type Candidate = DedupeCandidate | BatchCandidate | FoldCandidate;

export interface ProposeOptions {
  /** Identical GETs closer than this are dedupe evidence. Default 50 ms. */
  readonly dedupeWindowMs?: number;
}

/** "/api/users/:id" -> a match pattern the compiler understands (":id" is already a parameter). */
const matchOf = (method: string, url: URL): string => `${method} ${normalizePath(url.pathname)}`;

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const ID_FIELDS = ["id", "key", "uuid", "slug", "code"];

/** The field of each object in `items` whose string values are exactly `ids` (as a set), if any. */
function idFieldFor(items: unknown, ids: readonly string[]): string | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  if (!items.every((i) => i !== null && typeof i === "object" && !Array.isArray(i))) return undefined;
  const objs = items as Array<Record<string, unknown>>;
  const want = [...new Set(ids)].sort().join("\u0000");
  const fields = [...ID_FIELDS, ...Object.keys(objs[0] ?? {}).filter((k) => !ID_FIELDS.includes(k))];
  for (const f of fields) {
    if (!objs.every((o) => Object.hasOwn(o, f) && (typeof o[f] === "string" || typeof o[f] === "number")))
      continue;
    const got = [...new Set(objs.map((o) => String(o[f])))].sort().join("\u0000");
    if (got === want) return f;
  }
  return undefined;
}

/** Pick an operator for a numeric telemetry field from its name and values. */
function opForField(name: string, values: readonly number[]): BuiltinName {
  const n = name.toLowerCase();
  if (/(max|peak|depth|highest)/.test(n)) return "max";
  if (/(min|lowest)/.test(n)) return "min";
  if (/(ms|time|duration|dwell|latency|delay|ttfb|lcp|fid|inp)$/.test(n) || /dur|latency|dwell/.test(n))
    return "tdigest";
  return values.every((v) => Number.isInteger(v)) ? "sum" : "mean";
}

const ID_LIKE_FIELD = /^(user|session|visitor|device|client|account)(_?id)?$/i;

/**
 * Propose rules from recorded traffic:
 * - dedupe: GETs to the same URL that start within `dedupeWindowMs` of each other;
 * - batch: a query parameter carrying a comma list or repeated keys, where the response is a JSON
 *   array of objects whose id field holds exactly the requested ids;
 * - fold: POSTed JSON events with a type and numeric fields.
 * Proposals are only hypotheses: shadow verification decides which ones are kept.
 */
export function proposeRules(exchanges: readonly Exchange[], options: ProposeOptions = {}): Candidate[] {
  const windowMs = options.dedupeWindowMs ?? 50;
  const gets = exchanges.filter((e) => e.method === "GET" && e.status >= 200 && e.status < 300);

  // dedupe
  const dedupe = new Map<string, { evidence: number; endpoints: Set<string> }>();
  const lastByUrl = new Map<string, number>();
  for (const e of gets) {
    const prev = lastByUrl.get(e.url.href);
    if (prev !== undefined && e.startedMs - prev <= windowMs) {
      const match = matchOf("GET", e.url);
      const d = dedupe.get(match) ?? { evidence: 0, endpoints: new Set<string>() };
      d.evidence += 1;
      d.endpoints.add(e.url.pathname);
      dedupe.set(match, d);
    }
    lastByUrl.set(e.url.href, e.startedMs);
  }

  // batch
  const batch = new Map<
    string,
    {
      param: string;
      idField: string;
      encode: "comma" | "repeat";
      evidence: number;
      listSeen: boolean;
      endpoints: Set<string>;
      bad: boolean;
    }
  >();
  for (const e of gets) {
    const body = parseJson(e.responseText);
    for (const param of new Set(e.url.searchParams.keys())) {
      const ids = listParam(e.url, param);
      if (ids.length === 0) continue;
      const key = `${matchOf("GET", e.url)}\u0000${param}`;
      const field = idFieldFor(body, ids);
      const cur = batch.get(key);
      if (!field) {
        if (cur) cur.bad = true;
        continue;
      }
      const repeated = e.url.searchParams.getAll(param).length > 1;
      const listed = ids.length > 1;
      const b = cur ?? {
        param,
        idField: field,
        encode: repeated ? "repeat" : "comma",
        evidence: 0,
        listSeen: false,
        endpoints: new Set<string>(),
        bad: false,
      };
      if (b.idField !== field) b.bad = true;
      b.evidence += 1;
      b.listSeen ||= listed;
      b.endpoints.add(e.url.pathname);
      batch.set(key, b);
    }
  }

  // fold
  const fold = new Map<string, { samples: Array<Record<string, unknown>>; endpoints: Set<string> }>();
  for (const e of exchanges) {
    if (e.method !== "POST") continue;
    const body = parseJson(e.requestText);
    const events = Array.isArray(body) ? body : [body];
    for (const ev of events) {
      if (ev === null || typeof ev !== "object" || Array.isArray(ev)) continue;
      const rec = ev as Record<string, unknown>;
      const type =
        typeof rec.type === "string" ? rec.type : typeof rec.event === "string" ? rec.event : undefined;
      if (!type) continue;
      const f = fold.get(type) ?? { samples: [], endpoints: new Set<string>() };
      f.samples.push(rec);
      f.endpoints.add(e.url.pathname);
      fold.set(type, f);
    }
  }

  const out: Candidate[] = [];
  for (const [match, d] of dedupe)
    out.push({ kind: "dedupe", match, evidence: d.evidence, endpoints: [...d.endpoints].sort() });
  for (const [key, b] of batch) {
    // A batch rule needs at least one real list request, and every response must have matched.
    if (b.bad || !b.listSeen) continue;
    out.push({
      kind: "batch",
      match: key.split("\u0000")[0] as string,
      param: b.param,
      idField: b.idField,
      encode: b.encode,
      evidence: b.evidence,
      endpoints: [...b.endpoints].sort(),
    });
  }
  for (const [event, f] of fold) {
    const foldSpec: Record<string, BuiltinName> = { count: "count" };
    const keys = new Set(f.samples.flatMap((s) => Object.keys(s)));
    for (const k of [...keys].sort()) {
      if (k === "type" || k === "event" || k === "count") continue;
      const vals = f.samples.map((s) => s[k]).filter((v) => v !== undefined && v !== null);
      if (vals.length === 0) continue;
      if (vals.every((v) => typeof v === "number" && Number.isFinite(v)))
        foldSpec[k] = opForField(k, vals as number[]);
      else if (ID_LIKE_FIELD.test(k) && vals.every((v) => typeof v === "string" || typeof v === "number"))
        foldSpec[k] = "hll";
    }
    if (Object.keys(foldSpec).length < 2) continue;
    out.push({
      kind: "fold",
      event,
      fold: foldSpec,
      evidence: f.samples.length,
      endpoints: [...f.endpoints].sort(),
      samples: f.samples,
    });
  }
  const order = { dedupe: 0, batch: 1, fold: 2 };
  return out.sort((a, b) => order[a.kind] - order[b.kind] || nameOf(a).localeCompare(nameOf(b)));
}

/** A stable display name for a candidate. */
export function nameOf(c: Candidate): string {
  if (c.kind === "fold") return `fold ${c.event}`;
  if (c.kind === "batch") return `batch ${c.match} ?${c.param}`;
  return `dedupe ${c.match}`;
}
