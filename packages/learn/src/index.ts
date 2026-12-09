/** Package version, kept in step with package.json. */
export const VERSION = "0.1.0";

export { type EmitOptions, emitRules } from "./emit.js";
export { createRecorder, type Exchange, parseHar } from "./har.js";
export { listParam, normalizePath, queryShape, routeKey } from "./normalize.js";
export {
  type BatchCandidate,
  type Candidate,
  type DedupeCandidate,
  type FoldCandidate,
  nameOf,
  type ProposeOptions,
  proposeRules,
} from "./propose.js";
export {
  type ShadowOptions,
  type Status,
  shadowBatch,
  shadowDedupe,
  shadowFold,
  type Verdict,
  verifyAll,
} from "./shadow.js";
