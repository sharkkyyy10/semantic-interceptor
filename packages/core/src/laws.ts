import { type AnyOperator, actOn, type Operator, opEq } from "./algebra.js";
import { deepEqual } from "./json.js";
import { mulberry32, type Rng } from "./random.js";

export type LawName = "associativity" | "identity" | "commutativity" | "idempotence" | "action";

export interface LawResult {
  readonly law: LawName;
  readonly ok: boolean;
  readonly runs: number;
  /** The first failing inputs, when the law fails. */
  readonly counterexample?: readonly unknown[];
}

export interface LawReport {
  readonly operator: string;
  readonly ok: boolean;
  readonly results: readonly LawResult[];
}

export interface CheckOptions<T> {
  /** Cases per law. Default 200 (the startup check); tests use 1,000. */
  readonly runs?: number;
  readonly seed?: number;
  /** Carrier generator; defaults to the operator's own `sample`. */
  readonly gen?: (r: Rng) => T;
  /** State generator for the action law; defaults to `sampleState`, then `gen`. */
  readonly genState?: (r: Rng) => unknown;
}

/**
 * Check every law an operator declares: associativity and identity always, commutativity and
 * idempotence when declared, and the action law `act(act(s, a), b) == act(s, combine(a, b))`.
 * Deterministic for a given seed and dependency-free, so it can run at application startup.
 */
export function checkLaws<T>(op: Operator<T, unknown>, options: CheckOptions<T> = {}): LawReport {
  const runs = options.runs ?? 200;
  const r = mulberry32(options.seed ?? 0x5eed);
  const gen = options.gen ?? ((rr: Rng) => op.sample(rr));
  const genState = options.genState ?? op.sampleState ?? gen;
  const eq = (a: T, b: T): boolean => opEq(op, a, b);
  const c = (a: T, b: T): T => op.combine(a, b);

  const law = (name: LawName, arity: number, holds: (xs: T[]) => boolean): LawResult => {
    for (let i = 0; i < runs; i++) {
      const xs = Array.from({ length: arity }, () => gen(r));
      let ok = false;
      try {
        ok = holds(xs);
      } catch {
        ok = false;
      }
      if (!ok) return { law: name, ok: false, runs: i + 1, counterexample: xs };
    }
    return { law: name, ok: true, runs };
  };

  const at = (xs: T[], i: number): T => xs[i] as T;
  const results: LawResult[] = [
    law("associativity", 3, (xs) =>
      eq(c(c(at(xs, 0), at(xs, 1)), at(xs, 2)), c(at(xs, 0), c(at(xs, 1), at(xs, 2)))),
    ),
    law(
      "identity",
      1,
      (xs) => eq(c(op.identity, at(xs, 0)), at(xs, 0)) && eq(c(at(xs, 0), op.identity), at(xs, 0)),
    ),
  ];
  if (op.props.comm)
    results.push(law("commutativity", 2, (xs) => eq(c(at(xs, 0), at(xs, 1)), c(at(xs, 1), at(xs, 0)))));
  if (op.props.idem) results.push(law("idempotence", 1, (xs) => eq(c(at(xs, 0), at(xs, 0)), at(xs, 0))));
  if (op.act) {
    let failure: LawResult | undefined;
    for (let i = 0; i < runs && !failure; i++) {
      const s = genState(r);
      const a = gen(r);
      const b = gen(r);
      let ok = false;
      try {
        ok = deepEqual(actOn(op, actOn(op, s, a), b), actOn(op, s, c(a, b)));
      } catch {
        ok = false;
      }
      if (!ok) failure = { law: "action", ok: false, runs: i + 1, counterexample: [s, a, b] };
    }
    results.push(failure ?? { law: "action", ok: true, runs });
  }
  return { operator: op.name, ok: results.every((x) => x.ok), results };
}

/** Raised when an operator's declared properties do not hold. */
export class LawViolationError extends Error {
  readonly report: LawReport;
  constructor(report: LawReport) {
    const bad = report.results.filter((x) => !x.ok).map((x) => x.law);
    super(`operator "${report.operator}" violates its declared laws: ${bad.join(", ")}`);
    this.name = "LawViolationError";
    this.report = report;
  }
}

const verified = new WeakMap<object, LawReport>();

/** Check an operator once per process (results are cached per operator object). Throws on violation. */
export function assertLawful(op: AnyOperator, runs = 200): LawReport {
  const cached = verified.get(op);
  if (cached?.results.every((x) => x.runs >= runs || !x.ok)) {
    if (!cached.ok) throw new LawViolationError(cached);
    return cached;
  }
  const report = checkLaws(op, { runs });
  verified.set(op, report);
  if (!report.ok) throw new LawViolationError(report);
  return report;
}
