import { mountOverlay } from "./overlay.js";
import { MergeRecorder } from "./recorder.js";

/** Package version, kept in step with package.json. */
export const VERSION = "0.1.0";

export { mountOverlay } from "./overlay.js";
export { type MergeEntry, MergeRecorder, type ReplayResult } from "./recorder.js";
export { Ring } from "./ring.js";

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** What `window.__SI__` exposes in development builds. */
export interface DevtoolsHandle {
  readonly recorder: MergeRecorder;
  records(): ReturnType<MergeRecorder["entries"]>;
  replay(groupId: string): ReturnType<MergeRecorder["replay"]>;
  toggle(): void;
}

/**
 * Install the devtools: a merge recorder, the Shift+Alt+S overlay and `window.__SI__`. Import it
 * only behind a development check (for example `if (import.meta.env.DEV) await import(...)`) so
 * production bundles drop it entirely.
 */
export function installDevtools(
  win: Window & { __SI__?: DevtoolsHandle },
  base: Fetch,
  capacity = 200,
): DevtoolsHandle {
  const recorder = new MergeRecorder(capacity);
  const overlay = mountOverlay(win.document, recorder, base);
  const handle: DevtoolsHandle = {
    recorder,
    records: () => recorder.entries(),
    replay: (id) => recorder.replay(id, base),
    toggle: overlay.toggle,
  };
  win.__SI__ = handle;
  return handle;
}
