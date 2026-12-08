// Render the 1200x630 Open Graph card to site/public/og.png. Run: node site/scripts/make-og.mjs
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const out = fileURLToPath(new URL("../public/og.png", import.meta.url));
const lanes = ["Network", "Telemetry", "UI state"]
  .map((name, row) => {
    const y = 300 + row * 90;
    const left = Array.from({ length: 14 }, (_, i) => {
      const x = 80 + (i % 7) * 34;
      const dy = Math.floor(i / 7) * 26 - 13;
      return `<circle cx="${x}" cy="${y + dy}" r="9" fill="#1F2328" opacity="0.75"/>`;
    }).join("");
    return `${left}<text x="60" y="${y - 34}" font-family="monospace" font-size="20" fill="#57606A">${name}</text>
      <path d="M340 ${y} H 760" stroke="#E6E2D8" stroke-width="2"/>
      <path d="M560 ${y - 22} L 600 ${y} L 560 ${y + 22}" fill="none" stroke="#C2410C" stroke-width="4"/>
      <circle cx="900" cy="${y}" r="22" fill="#C2410C"/>`;
  })
  .join("");
const html = `<html><body style="margin:0;background:#FBFAF6">
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<rect width="1200" height="630" fill="#FBFAF6"/>
<text x="60" y="120" font-family="Georgia, serif" font-size="76" fill="#1F2328">Semantic Interceptor</text>
<text x="60" y="180" font-family="Georgia, serif" font-size="32" fill="#57606A">Coalescing you can prove is correct.</text>
${lanes}
<text x="960" y="575" font-family="monospace" font-size="22" fill="#C2410C">results identical ✓</text>
</svg></body></html>`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html);
await page.screenshot({ path: out });
await browser.close();
console.log(`wrote ${out}`);
