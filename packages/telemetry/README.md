# @semantic-interceptor/telemetry

Telemetry batcher that folds events into mergeable summaries.

```ts
import { beaconTransport, createBatcher } from "@semantic-interceptor/telemetry";

const t = createBatcher(
  { telemetry: [{ event: "scroll", fold: { count: "count", depth: "max", dwell: "tdigest" } }] },
  { transport: beaconTransport("/t") },
);
t.track({ type: "scroll", depth: 40, dwell: 1200 });
```

Part of [Semantic Interceptor](https://github.com/sharkkyyy10/semantic-interceptor): one merge algebra for API proxies, telemetry and UI state. MIT licensed.
