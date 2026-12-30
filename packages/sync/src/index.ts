/** Package version, kept in step with package.json. */
export const VERSION = "0.1.0";

export { type Delta, deriveStrategy, LIMITS, type PathState, type Strategy } from "./crdt.js";
export { compareStamps, Hlc, type Stamp } from "./hlc.js";
export { createReplica, type Replica, type ReplicaOptions } from "./replica.js";
export {
  broadcastChannelTransport,
  type DeliveryPolicy,
  memoryNetwork,
  type Transport,
} from "./transport.js";
