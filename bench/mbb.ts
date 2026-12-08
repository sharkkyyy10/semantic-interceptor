export interface MbbPoint {
  budget: number;
  quality: number;
  ci_low: number;
  ci_high: number;
  n: number;
  [extra: string]: number;
}
export interface MbbRun {
  method: string;
  points: MbbPoint[];
}
export interface MbbDoc {
  mbb_version: 1;
  protocol: string;
  protocol_version: string;
  task: string;
  quality_metric: string;
  budget_unit: "bytes";
  runs: MbbRun[];
  environment: { node: string; platform: string; seed: number; mode: string };
  generated_by: string;
  [extra: string]: unknown;
}

/** Round to a fixed number of decimals so result files are stable across platforms. */
export function round(x: number, d = 4): number {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}
