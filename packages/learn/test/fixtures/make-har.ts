// Rebuild fixtures/traffic.har: npx tsx --conditions=source packages/learn/test/fixtures/make-har.ts
import { writeFileSync } from "node:fs";
import { createRecorder } from "../../src/index";
import { fixtureApi } from "./api";

let t = Date.parse("2026-12-01T10:00:00.000Z");
const rec = createRecorder(fixtureApi().fetch, () => t);
const O = "https://app.example";
const get = async (path: string, at: number) => {
  t += at;
  await rec.fetch(`${O}${path}`);
};
for (let i = 0; i < 12; i++) {
  await get(`/api/items?ids=${i + 1},${i + 3}`, 500);
  await get(`/api/items?ids=${i + 2}`, 5);
  await get(`/api/rank?ids=${i + 1},${i + 2}`, 7);
  await get("/api/search?q=shoes", 9);
}
await get("/api/users/42", 500);
await get("/api/users/42", 12);
await get("/api/users/7", 500);
await get("/api/users/7", 20);
for (let i = 0; i < 3; i++) {
  t += 1000;
  const events = Array.from({ length: 20 }, (_, k) => ({
    type: "scroll",
    depth: (k * 7 + i) % 100,
    dwell: 100 + k * 13 + i,
    user: `u${k % 9}`,
  }));
  await rec.fetch(`${O}/t`, { method: "POST", body: JSON.stringify(events) });
}
await rec.settled();
writeFileSync(new URL("./traffic.har", import.meta.url), `${JSON.stringify(rec.toHar(), null, 1)}\n`);
console.log("wrote traffic.har");
