# @semantic-interceptor/core

Merge algebra, law checks, sketches (HyperLogLog, t-digest) and the rules compiler.

```ts
import { compile, defineRules } from "@semantic-interceptor/core";

const rules = defineRules({ state: [{ path: "counter", op: "sum" }] });
compile(rules); // throws if an operator breaks its declared laws
```

Part of [Semantic Interceptor](https://github.com/sharkkyyy10/semantic-interceptor): one merge algebra for API proxies, telemetry and UI state. MIT licensed.
