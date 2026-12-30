import {
  type AnyOperator,
  count,
  first,
  last,
  listConcat,
  max,
  mean,
  min,
  patch,
  setUnion,
  sum,
} from "./algebra.js";
import { assertLawful } from "./laws.js";
import type {
  BatchSpec,
  BuiltinName,
  FetchRule,
  OpRef,
  RulesConfig,
  StateRule,
  TelemetryRule,
} from "./rules.js";
import { hll } from "./sketch/hll.js";
import { tdigest } from "./sketch/tdigest.js";

/**
 * Where rules are compiled: `dev` and `ci` run the 200-case law check on every operator and
 * refuse unlawful ones; `prod` trusts operators that were checked before shipping.
 */
export type CompileMode = "dev" | "ci" | "prod";

const registry = new Map<string, () => AnyOperator>([
  ["sum", () => sum],
  ["count", () => count],
  ["min", () => min],
  ["max", () => max],
  ["last", () => last],
  ["first", () => first],
  ["setUnion", () => setUnion],
  ["mean", () => mean],
  ["listConcat", () => listConcat],
  ["patch", () => patch],
  ["hll", () => hll()],
  ["tdigest", () => tdigest()],
]);

/** Register a named operator factory (used by the sketch modules for "hll" and "tdigest"). */
export function registerOperator(name: string, factory: () => AnyOperator): void {
  registry.set(name, factory);
}

/** Resolve an operator reference to an operator object. */
export function resolveOp(ref: OpRef): AnyOperator {
  if (typeof ref !== "string") return ref;
  const f = registry.get(ref);
  if (!f) throw new RuleError(`unknown operator "${ref}"`);
  return f();
}

/** A rule that cannot be compiled. */
export class RuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleError";
  }
}

/** A positive, finite number, or a RuleError. */
function positive(v: number, what: string): number {
  if (!(typeof v === "number" && Number.isFinite(v) && v > 0))
    throw new RuleError(`${what} must be a positive number`);
  return v;
}

/** Default mode: `ci` when CI=true, `prod` when NODE_ENV=production, otherwise `dev`. */
export function defaultMode(): CompileMode {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (env?.CI === "true") return "ci";
  if (env?.NODE_ENV === "production") return "prod";
  return "dev";
}

export interface CompiledMatcher {
  readonly method: string;
  readonly test: (pathname: string) => boolean;
}

/** Parse `"GET /api/items/:id"` into a method and a path matcher. */
export function compileMatch(match: string): CompiledMatcher {
  const m = /^([A-Za-z]+)\s+(\/\S*)$/.exec(match.trim());
  if (!m) throw new RuleError(`match must look like "GET /path", got "${match}"`);
  const method = (m[1] ?? "").toUpperCase();
  const parts = (m[2] ?? "/").split("/").filter(Boolean);
  const test = (pathname: string): boolean => {
    const segs = pathname.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i] as string;
      if (p === "*") return true;
      const s = segs[i];
      if (s === undefined) return false;
      if (p.startsWith(":")) continue;
      if (p !== s) return false;
    }
    return segs.length === parts.length;
  };
  return { method, test };
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

export interface CompiledBatch extends Omit<BatchSpec, "op"> {
  readonly op: AnyOperator;
  readonly maxSize: number;
  readonly encode: "comma" | "repeat";
  readonly maxResponseBytes: number;
  /** The rule's timeout, applied to the whole merged request including reading its body. */
  readonly timeoutMs?: number;
}

export interface CompiledFetchRule {
  readonly rule: FetchRule;
  readonly name: string;
  readonly matcher: CompiledMatcher;
  readonly dedupe: boolean;
  readonly timeoutMs?: number;
  /** Headers that distinguish requests, or "*" for all of them (the default). */
  readonly vary: readonly string[] | "*";
  readonly batch?: CompiledBatch;
}

export interface CompiledTelemetryRule {
  readonly rule: TelemetryRule;
  readonly fields: ReadonlyArray<readonly [string, AnyOperator]>;
  readonly flushMs: number;
}

export interface CompiledStateRule {
  readonly rule: StateRule;
  readonly path: readonly string[];
  readonly op: AnyOperator;
}

export interface CompiledRules {
  readonly mode: CompileMode;
  readonly fetch: readonly CompiledFetchRule[];
  readonly telemetry: readonly CompiledTelemetryRule[];
  readonly state: readonly CompiledStateRule[];
}

/**
 * Compile a rules file: resolve operators, check their laws (dev and CI), and validate that each
 * rule only asks for merges the algebra makes safe.
 */
export function compile(rules: RulesConfig, options: { mode?: CompileMode } = {}): CompiledRules {
  const mode = options.mode ?? defaultMode();
  const lawful = (op: AnyOperator): AnyOperator => {
    if (mode !== "prod") assertLawful(op, 200);
    return op;
  };

  const fetch = (rules.fetch ?? []).map((rule): CompiledFetchRule => {
    const matcher = compileMatch(rule.match);
    const unsafe = !SAFE.has(matcher.method);
    let batch: CompiledBatch | undefined;
    if (rule.batch) {
      const op = lawful(resolveOp(rule.batch.op));
      if (!(op.props.comm && op.props.idem)) {
        throw new RuleError(
          `${rule.match}: batch operator "${op.name}" must be commutative and idempotent, because a batch window has no order and may repeat items`,
        );
      }
      if (!Array.isArray(op.lift(["1"]))) {
        throw new RuleError(`${rule.match}: batch operator "${op.name}" must merge into a list of ids`);
      }
      if (
        rule.batch.maxSize !== undefined &&
        !(Number.isInteger(rule.batch.maxSize) && rule.batch.maxSize >= 1)
      ) {
        throw new RuleError(`${rule.match}: maxSize must be a whole number >= 1`);
      }
      if (rule.batch.maxResponseBytes !== undefined)
        positive(rule.batch.maxResponseBytes, `${rule.match}: maxResponseBytes`);
      if (
        rule.batch.windowMs !== "auto" &&
        !(typeof rule.batch.windowMs === "number" && rule.batch.windowMs >= 0)
      ) {
        throw new RuleError(`${rule.match}: windowMs must be >= 0 or "auto"`);
      }
      if (rule.batch.autoMaxMs !== undefined) positive(rule.batch.autoMaxMs, `${rule.match}: autoMaxMs`);
      batch = {
        ...rule.batch,
        op,
        maxSize: rule.batch.maxSize ?? 100,
        maxResponseBytes: rule.batch.maxResponseBytes ?? 10_000_000,
        ...(rule.timeoutMs !== undefined ? { timeoutMs: rule.timeoutMs } : {}),
        encode: rule.batch.encode ?? "comma",
      };
    }
    if (unsafe) {
      if (!rule.allowUnsafe) {
        throw new RuleError(
          `${rule.match}: ${matcher.method} is not idempotent; set allowUnsafe to merge it`,
        );
      }
      if (!batch?.op.props.idem) {
        throw new RuleError(`${rule.match}: allowUnsafe needs a batch operator declared idempotent`);
      }
    }
    return {
      rule,
      name: rule.match,
      matcher,
      dedupe: rule.dedupe ?? !unsafe,
      ...(rule.timeoutMs !== undefined
        ? { timeoutMs: positive(rule.timeoutMs, `${rule.match}: timeoutMs`) }
        : {}),
      vary: rule.vary ? rule.vary.map((h) => h.toLowerCase()) : "*",
      ...(batch ? { batch } : {}),
    };
  });

  const telemetry = (rules.telemetry ?? []).map((rule): CompiledTelemetryRule => {
    const fields = Object.keys(rule.fold).map((f) => [f, lawful(resolveOp(rule.fold[f] as OpRef))] as const);
    if (fields.length === 0) throw new RuleError(`telemetry "${rule.event}": fold has no fields`);
    return { rule, fields, flushMs: rule.flushMs ?? 5000 };
  });

  const seen = new Set<string>();
  const state = (rules.state ?? []).map((rule): CompiledStateRule => {
    if (seen.has(rule.path)) throw new RuleError(`state path "${rule.path}" has two rules`);
    seen.add(rule.path);
    const path = rule.path.split(".").filter(Boolean);
    if (path.length === 0) throw new RuleError("state rule path is empty");
    return { rule, path, op: lawful(resolveOp(rule.op)) };
  });

  return { mode, fetch, telemetry, state };
}

export type { BuiltinName };
