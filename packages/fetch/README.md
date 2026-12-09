# @semantic-interceptor/fetch

fetch middleware: in-flight dedupe and lawful request batching.

```ts
import { createInterceptor, splitById } from "@semantic-interceptor/fetch";

const f = createInterceptor({
  fetch: [
    { match: "GET /api/items", batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById() } },
  ],
});
await f("/api/items?ids=1,2");
```

Part of [Semantic Interceptor](https://github.com/sharkkyyy10/semantic-interceptor): one merge algebra for API proxies, telemetry and UI state. MIT licensed.
