import "@fontsource/newsreader/400.css";
import "@fontsource/newsreader/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";
import { initMotion } from "./motion";

initMotion();
const main = document.getElementById("main");
if (main) {
  main.innerHTML = `
    <header class="hero">
      <h1>Semantic Interceptor</h1>
      <p class="claim">One merge algebra for API proxies, telemetry and UI state, with coalescing proven not to change results.</p>
    </header>
    <section aria-labelledby="fig-h" class="figure">
      <h2 id="fig-h">Interactive figure</h2>
      <button type="button" id="toggle" aria-pressed="false">Turn rules on</button>
      <p id="count" class="mono">requests: 12</p>
    </section>`;
  const toggle = document.getElementById("toggle");
  const count = document.getElementById("count");
  toggle?.addEventListener("click", () => {
    const on = toggle.getAttribute("aria-pressed") !== "true";
    toggle.setAttribute("aria-pressed", String(on));
    toggle.textContent = on ? "Turn rules off" : "Turn rules on";
    if (count) count.textContent = `requests: ${on ? 3 : 12}`;
  });
}
