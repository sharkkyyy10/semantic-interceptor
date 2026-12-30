# @semantic-interceptor/sync

Cross-tab state sync where each path's CRDT is derived from its merge operator's algebra:
lattices (commutative and idempotent) merge directly, commutative monoids become per-replica
versioned contributions (a generalised G-counter), and other operators become a hybrid-logical-clock
ordered log (`last` and `first` compact to registers).

```ts
import { createStore } from "@semantic-interceptor/state";
import { broadcastChannelTransport, createReplica } from "@semantic-interceptor/sync";

const store = createStore(
  { counter: 0, tags: [] },
  {
    state: [
      { path: "counter", op: "sum" },
      { path: "tags", op: "setUnion" },
    ],
  },
);
const replica = createReplica(store, {
  id: crypto.randomUUID(),
  transport: broadcastChannelTransport("app"),
});
replica.update("counter", 1); // every tab converges to the same total
replica.sync(); // anti-entropy, e.g. on visibilitychange
```

Part of [Semantic Interceptor](https://github.com/sharkkyyy10/semantic-interceptor). MIT licensed.
