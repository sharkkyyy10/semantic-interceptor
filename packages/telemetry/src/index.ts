/** Package version, kept in step with package.json. */
export const VERSION = "0.1.0";

export {
  type BatcherOptions,
  type BatcherStats,
  createBatcher,
  type FlushReason,
  type TelemetryBatcher,
  type TelemetryEvent,
} from "./batcher.js";
export {
  decodeField,
  encodeField,
  finalizeSummary,
  type InvalidBatch,
  mergePayloads,
  type Payload,
  type PayloadBatch,
  type Summary,
} from "./flush.js";
export { beaconTransport, memoryTransport, type Transport } from "./transport.js";
