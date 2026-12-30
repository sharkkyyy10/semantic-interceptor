# Semantic Interceptor

> Coalescing you can prove is correct.

One merge algebra for API proxies, telemetry and UI state. Every rule names an operator that must be
associative (and commutative or idempotent where it says so), and the same rules file compiles to a
`fetch` middleware, a telemetry batcher and a frame-folded store. The compiler refuses operators whose
declared laws fail, and property tests check that a merged update equals the updates applied one by one.

**Live:** https://semantic-interceptor.shantpaulchanditala.workers.dev

![The four lanes of the live figure: network storm, telemetry folding, UI updates and learned rules, each with a results-identical badge](docs/screenshot.png)

## Quickstart

```ts
import { defineRules } from "@semantic-interceptor/core";
import { createInterceptor, splitById } from "@semantic-interceptor/fetch";
import { beaconTransport, createBatcher } from "@semantic-interceptor/telemetry";
import { createStore, frame } from "@semantic-interceptor/state";

const rules = defineRules({
  fetch: [
    { match: "GET /api/items", batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById("id") } },
  ],
  telemetry: [{ event: "scroll", fold: { count: "count", depth: "max", dwell: "tdigest" }, flushMs: 5000 }],
  state: [
    { path: "cursor", op: "last" },
    { path: "selection", op: "setUnion" },
    { path: "counter", op: "sum" },
  ],
});

const api = createInterceptor(rules); // a drop-in fetch
const telemetry = createBatcher(rules, { transport: beaconTransport("/t") });
const store = createStore({ cursor: 0, selection: [], counter: 0 }, rules, { schedule: frame });
```

`useStore(selector)` from `@semantic-interceptor/react` reads the store with `useSyncExternalStore`.
`npx si learn --har traffic.har` (from `@semantic-interceptor/learn`) proposes rules from recorded traffic.

## How it works

- **Algebra (`core`).** An operator is `{ name, identity, combine, props, lift, act }`. Built-ins: `sum`,
  `count`, `min`, `max`, `last`, `first`, `setUnion`, `mapMerge(op)`, `mean`, `hll(p = 12)`,
  `tdigest(δ = 100)`, `listConcat` and `patch` (JSON merge patch, RFC 7396). The one property the library
  relies on is `act(act(s, a), b) = act(s, combine(a, b))`. Plain RFC 7396 patches are not closed under
  composition, so `patch` uses a tree with explicit replace, delete and keep nodes.
- **Laws.** `checkLaws` tests associativity, identity and the declared commutativity, idempotence and
  action laws. `compile()` runs a seeded 200-case check at startup in dev and CI, with no runtime
  dependencies. The test suite runs every law 1,000 times with fast-check.
- **fetch.** A batch window can be a number of milliseconds or `"auto"` (see Results). Identical in-flight GETs (same URL, request options and, by default, every request header,
  so different users' cookies or API keys never share a response) share one request,
  and each caller gets its own clone. List requests in a window merge their ids through a commutative,
  idempotent operator, and the JSON response is split back per caller in the caller's order. Aborting one
  caller never aborts the others. Non-idempotent methods are never merged unless a rule opts in with an
  idempotent operator.
- **Telemetry.** Events fold per type into mergeable summaries and flush on an interval, on a size limit,
  on `visibilitychange` and on `pagehide`, through `sendBeacon` or a keepalive fetch. A failing transport
  is counted and reported, never thrown into the code that calls `track()`. On the server,
  `mergePayloads` treats client payloads as untrusted: sketches and built-in carriers are validated, and a
  malformed batch is skipped whole and reported through `onInvalid`.
- **State.** Updates queue per path, fold through the path's operator and notify once per microtask or
  frame.
- **Learned rules (`learn`).** `si learn` proposes dedupe, batch and fold rules from a HAR file. Shadow
  mode sends both merged and original requests and promotes a rule only after 200 identical comparisons
  with zero mismatches. The emitted `interceptor.rules.ts` keeps only verified rules active, each with a
  provenance comment.
- **Devtools (`devtools`, development only).** A ring buffer of merge provenance, `window.__SI__`, a
  Shift+Alt+S overlay with grouped timelines, and one-click "replay unmerged" with a structural diff. A
  test asserts that the production bundle contains none of it.

## Results

The measured numbers in this section come from `results/mbb.json` and `results/bench.json`, produced by
`npm run bench -- --full --out results/mbb.json` (seed 1234, 10 workload seeds; 82 s on the machine that
produced the committed files). Workload descriptions (event types, list size) are the benchmark's setup.

**Fetch: 1,000 component mounts, simulated HTTP/1.1 API (6 connections, 30 ms RTT).**
Every method returned results identical to the unmerged answer for all 10,000 mounts (`quality` 1.0,
95% CI 1.0 to 1.0).

| Method                            | Requests / 1,000 mounts | Bytes / 1,000 mounts | p50 latency | p95 latency |
| --------------------------------- | ----------------------: | -------------------: | ----------: | ----------: |
| No interceptor                    |                   1,000 |               833 kB |    257.7 ms |    458.7 ms |
| Dedupe only                       |                   922.6 |               776 kB |    227.4 ms |    426.6 ms |
| Batch, 1 ms window                |                   193.2 |               262 kB |     51.7 ms |     83.6 ms |
| Batch, 2 ms window                |                   132.3 |               213 kB |     44.8 ms |     58.4 ms |
| Batch, 4 ms window                |                      80 |               167 kB |     35.5 ms |     38.8 ms |
| Batch, 8 ms window                |                    49.9 |               135 kB |     38.3 ms |     42.3 ms |
| Batch, 16 ms window               |                      30 |               109 kB |     45.1 ms |     51.8 ms |
| Batch, 32 ms window               |                      20 |                90 kB |     58.9 ms |     70.1 ms |
| **Self-tuning window (`"auto"`)** |                    51.3 |               129 kB |     43.5 ms |     51.3 ms |

Latency is U-shaped in the window: very short windows still queue many requests behind the 6
connections (1 ms has the worst batched p95, 83.6 ms), and long windows add their own delay. Bytes and
requests fall monotonically as the window grows. Dedupe alone saves little here (7.7% of requests),
because identical URLs are rare when each mount asks for a different set of ids.

**On the HTTP/2 model, batching is a negative result for latency.** With an 8 ms window, p50 goes from
30.4 ms to 37.9 ms and p95 from 30.5 ms to 41.9 ms, because the window adds delay and there is no
connection queue to save. Bytes still drop from 303 kB to 108 kB and requests from 1,000 to 49.9 per
1,000 mounts. Dedupe alone saves 7.6% of requests and 5.3% of bytes on this model with no latency change.
Results stayed identical to the unmerged answers for every method.

**A self-tuning window removes the need to know the server.** With `windowMs: "auto"`, a controller
fits response time against requests in flight (r = a + b·k) from the interceptor's own traffic,
estimates the current arrival rate, and picks the window that Little's law predicts is fastest. The
same setting lands near the best fixed window on both models, and each model's best fixed window is a
poor choice on the other:

| p95 latency                         | HTTP/1.1 |  HTTP/2 |
| ----------------------------------- | -------: | ------: |
| No batching                         | 458.7 ms | 30.5 ms |
| Fixed 4 ms (best fixed on HTTP/1.1) |  38.8 ms | 36.9 ms |
| Fixed 8 ms                          |  42.3 ms | 41.9 ms |
| Self-tuning (`"auto"`)              |  51.3 ms | 33.0 ms |

On HTTP/2 it learns that nothing queues (fitted b = 0) and mostly stops waiting, so it keeps the
latency of no batching while sending 38% fewer bytes (188 kB vs 303 kB). On HTTP/1.1 it is 12.6 ms
behind the best fixed window, because the first calls of each burst arrive before the rate estimate has
caught up, so it opens a few tiny windows. That gap is reported as measured. The controller minimises
latency; for minimum bytes, use a large fixed window.

**Telemetry: 100,000 scroll events, flushed every 5,000.**

| Measure                                       | Value                          |
| --------------------------------------------- | ------------------------------ |
| Bytes, one beacon per event                   | 41.6 MB (100,000 requests)     |
| Bytes, raw events batched                     | 6.7 MB (20 requests)           |
| Bytes, folded summaries                       | 146 kB (20 requests)           |
| Count, sum, max                               | exact                          |
| t-digest rank error, p50 / p90 / p99 / p99.9  | 0.05% / 0.09% / 0.08% / 0.04%  |
| t-digest value error, p50 / p90 / p99 / p99.9 | 0.19% / 0.71% / 3.99% / 16.7%  |
| HyperLogLog distinct users                    | 20,080 vs 19,864 exact (1.09%) |

Folding is exact for count, sum and max and approximate for the sketches, as the last three rows show.

**State: an offered load of 10,000 updates per second for 3 s on a 200-row list, headless Chromium.**
These figures depend on the machine. Every run's final state equalled one-by-one application.

| Scheduler         | Updates / s achieved | Renders | Dropped frames | Longest frame |
| ----------------- | -------------------: | ------: | -------------: | ------------: |
| sync (no folding) |                3,071 |   9,212 |            176 |      2,079 ms |
| microtask         |                9,998 |   2,282 |              0 |       16.8 ms |
| frame             |                9,999 |     181 |              0 |       16.8 ms |

Without folding, rendering every update starves the main thread: only 3,071 of the offered 10,000
updates per second get through. In the deterministic simulation (`state.simulated`), 10,000 updates
produce 60 renders with the frame scheduler, and the final state equals one-by-one application.

## Cross-tab sync with derived CRDTs

`@semantic-interceptor/sync` replicates a store across tabs (BroadcastChannel) or any transport. You
write no CRDT code: each path's replication strategy is read off the algebraic properties its
operator declares, which the compiler has already law-checked.

| Operator properties         | Strategy                                                                                 | Examples                               |
| --------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| commutative and idempotent  | join-semilattice: merge by `combine` (delta-state)                                       | `setUnion`, `max`, `min`, `hll`        |
| commutative, not idempotent | per-replica versioned contributions: a G-counter generalised to any commutative monoid   | `sum`, `count`, `mean`, `tdigest`      |
| not commutative             | grow-only log ordered by a hybrid logical clock; `last` and `first` compact to registers | `listConcat`, `patch`, `last`, `first` |

A property test (300 random histories) runs three replicas with skewed clocks over a network that
reorders, duplicates and drops 30% of messages, then does one anti-entropy round. Every replica must
reach the same state, and the state must be right: the counter equals the sum of every increment, sets
equal the union, and the log holds each entry exactly once. Mutation checks confirm the test fails if
duplicate deliveries double-count or the log is folded in arrival order. Peers are untrusted:
malformed deltas, wrong strategies, oversized state and clock stamps more than 60 s in the future are
refused and reported.

Limits: replicas must start from the same initial state; logs grow with every update (capped at
100,000 entries per path), and there is no garbage collection of old log entries yet.

## Prior art

Novelty status: close prior art exists. This project **builds on** it, and what is new is the
combination: one law-checked algebra for all three layers, plus rules learned from traffic and verified
in shadow mode before they are trusted.

- Request coalescing in CDNs and proxies: [bunny.net request coalescing](https://docs.bunny.net/cdn/request-coalescing)
  and the coalescing middleware of the [mcp-proxy](https://docs.rs/crate/mcp-proxy/0.4.1) gateway.
- Engine-level transparent batching: [Roblox's networking batches remote events](https://devforum.roblox.com/t/what-is-batching-and-how-it-can-be-useful/2028786).
- Monoid aggregation libraries: [Algebird](https://twitter.github.io/algebird) and [Summingbird](https://github.com/twitter/summingbird).
- Traffic-based API discovery: Cloudflare API Shield's [API discovery](https://developers.cloudflare.com/api-shield/security/api-discovery/)
  and [schema learning](https://developers.cloudflare.com/api-shield/management-and-monitoring/endpoint-management/schema-learning/).
- Merge provenance devtools build on browser devtools network panels and request-coalescing middleware.
- Cross-tab sync builds on conflict-free replicated data types ([Shapiro et al., 2011](https://inria.hal.science/inria-00609399)),
  delta-state CRDTs ([Almeida et al., 2018](https://arxiv.org/abs/1603.01529)) and hybrid logical clocks
  ([Kulkarni et al., 2014](https://cse.buffalo.edu/tech-reports/2014-04.pdf)). What is new here is deriving the
  strategy automatically from law-checked operator properties, including the generalised G-counter for any
  commutative monoid.
- The self-tuning window applies Little's law and an online least-squares latency model, standard
  queueing tools, to choosing a batching delay.

## Honest limits

- The fetch numbers come from a simulated API (a connection pool, fixed round trips and header sizes),
  not production traffic. On HTTP/2, batching costs latency (see above).
- Batching is only correct when an endpoint returns one item per id, independent of the other ids in the
  request. Endpoints whose answers depend on the batch (ranks, totals, pagination) must not get a batch
  rule. Shadow verification exists to reject them, and the test suite checks that it does.
- HyperLogLog at p = 12 has a 1.6% standard error, so a single estimate can be several percent off. The
  test bounds the relative standard error over 60 independent sets of 100,000 items instead of trusting
  one set.
- The t-digest bounds rank error. Its value error grows in heavy tails (16.7% at p99.9 above). Merging is
  associative only up to a rank tolerance of 2π/δ, and the law tests check it that way.
- Integer sums are exact; floating-point sums are only approximately associative.
- Batched responses are new `Response` objects: their `url` and `redirected` fields are not preserved.
  Dedupe hands out real clones.

## Privacy

The library sends nothing on its own: requests go only through the `fetch` and transport you pass in. The
site runs every lane against in-page mocks and loads only its own files.

## Deployment security

The site is served through a worker that adds a strict Content-Security-Policy header (no inline
styles or scripts, `frame-ancestors 'none'`, `form-action 'none'`), HSTS, `nosniff`, `DENY` framing,
a restrictive Permissions-Policy and COOP. An e2e test uses every lane under these exact headers and
expects no CSP violation, and the deploy smoke test fails if the headers go missing.

## Development

```bash
bash scripts/setup.sh                              # Node 22+, npm ci, Chromium for Playwright
bash scripts/check.sh                              # the quality gate: lint, types, tests, bench, e2e, deploy dry run
npm run bench -- --full --out results/mbb.json     # then copy results/*.json to site/public/data/
npm run dev -w site                                # the site, with the devtools overlay (Shift+Alt+S)
```

Packages: `@semantic-interceptor/core`, `fetch`, `telemetry`, `state`, `react`, `learn`, `devtools` and `sync`
(npm workspaces under `packages/`). See `CONTRIBUTING.md` and `SECURITY.md`. Cite with `CITATION.cff`.

MIT licensed.
