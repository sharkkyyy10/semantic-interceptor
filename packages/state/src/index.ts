/** Package version, kept in step with package.json. */
export const VERSION = "0.1.0";

export { frame, microtask, type Scheduler, sync } from "./frame";
export { createStore, type Store, type StoreOptions, type StoreStats } from "./store";
