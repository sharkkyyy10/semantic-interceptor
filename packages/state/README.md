# @semantic-interceptor/state

Framework-agnostic store that folds updates per frame through declared operators.

```ts
import { createStore, frame } from "@semantic-interceptor/state";

const store = createStore({ counter: 0 }, { state: [{ path: "counter", op: "sum" }] }, { schedule: frame });
store.update("counter", 1);
```

Part of [Semantic Interceptor](https://github.com/sharkkyyy10/semantic-interceptor): one merge algebra for API proxies, telemetry and UI state. MIT licensed.
