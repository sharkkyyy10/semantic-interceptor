/** Package version, kept in step with package.json. */
export const VERSION = "0.1.0";

export { type BatchObserver, BatchSplitError } from "./batch";
export type { InterceptorStats } from "./dedupe";
export { createInterceptor, type InterceptedFetch, type InterceptorOptions } from "./middleware";
export { type ProvenanceRecord, provenanceOf } from "./provenance";
export { listParam, splitById, splitByKey, withoutParam, withParam } from "./split";
