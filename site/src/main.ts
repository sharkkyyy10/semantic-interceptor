import "@fontsource/newsreader/400.css";
import "@fontsource/newsreader/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";
import { type Mbb, renderResults } from "./charts";
import { mockApi } from "./lab/api";
import { initLearned } from "./lanes/learned";
import { initNetwork, setFetchWrapper } from "./lanes/network";
import { initReplicas } from "./lanes/replicas";
import { initTelemetry } from "./lanes/telemetry";
import { initUi } from "./lanes/ui";
import { initMotion } from "./motion";
import { renderBench } from "./results";

const motion = initMotion();
const runNetwork = initNetwork();
initTelemetry();
initUi();
initLearned();
initReplicas();

async function loadResults(): Promise<void> {
  const [mbb, bench] = await Promise.all([
    fetch("/data/mbb.json").then((r) => r.json() as Promise<Mbb>),
    fetch("/data/bench.json").then((r) => r.json()),
  ]);
  renderResults(mbb);
  renderBench(bench);
}

void loadResults();

// Merge provenance (moonshot): the replay panel is on unless the site was built with MOONSHOT=0.
if (__MOONSHOT__) document.getElementById("net-provenance")?.removeAttribute("hidden");
// The devtools overlay and window.__SI__ exist only in development builds; production drops this code.
if (import.meta.env.DEV) {
  void import("@semantic-interceptor/devtools").then(({ installDevtools }) => {
    // Replays go to the same in-page mock API the lane uses, never the network.
    const handle = installDevtools(window, mockApi(0).fetch);
    setFetchWrapper((f) => handle.recorder.wrap(f));
  });
}
// Autoplay one storm when motion is welcome; with reduced motion, nothing runs until asked.
if (motion) setTimeout(() => void runNetwork(), 400);
