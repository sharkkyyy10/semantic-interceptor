import "@fontsource/newsreader/400.css";
import "@fontsource/newsreader/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";
import { type Mbb, renderResults } from "./charts";
import { initLearned } from "./lanes/learned";
import { initNetwork } from "./lanes/network";
import { initTelemetry } from "./lanes/telemetry";
import { initUi } from "./lanes/ui";
import { initMotion } from "./motion";
import { renderBench } from "./results";

const motion = initMotion();
const runNetwork = initNetwork();
initTelemetry();
initUi();
initLearned();

async function loadResults(): Promise<void> {
  const [mbb, bench] = await Promise.all([
    fetch("/data/mbb.json").then((r) => r.json() as Promise<Mbb>),
    fetch("/data/bench.json").then((r) => r.json()),
  ]);
  renderResults(mbb);
  renderBench(bench);
}

void loadResults();
// Autoplay one storm when motion is welcome; with reduced motion, nothing runs until asked.
if (motion) setTimeout(() => void runNetwork(), 400);
