/** Package version, kept in step with package.json. */
export const VERSION = "0.1.0";

export { type AdaptiveOptions, WindowController, type WindowModel } from "./adaptive.js";
export { type BatchObserver, BatchSplitError } from "./batch.js";
export type { InterceptorStats } from "./dedupe.js";
export { createInterceptor, type InterceptedFetch, type InterceptorOptions } from "./middleware.js";
export { type ProvenanceRecord, provenanceOf } from "./provenance.js";
export { listParam, splitById, splitByKey, withoutParam, withParam } from "./split.js";
