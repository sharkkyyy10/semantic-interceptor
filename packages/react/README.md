# @semantic-interceptor/react

React hook for the Semantic Interceptor store.

```tsx
import { StoreProvider, useStore } from "@semantic-interceptor/react";

function Counter() {
  const n = useStore((s: { counter: number }) => s.counter);
  return <p>{n}</p>;
}
```

Part of [Semantic Interceptor](https://github.com/sharkkyyy10/semantic-interceptor): one merge algebra for API proxies, telemetry and UI state. MIT licensed.
