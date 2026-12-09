# @semantic-interceptor/devtools

Development overlay: merge provenance timelines and one-click replay of unmerged requests.

```ts
if (import.meta.env.DEV) {
  const { installDevtools } = await import("@semantic-interceptor/devtools");
  installDevtools(window, fetch); // Shift+Alt+S, window.__SI__
}
```

Part of [Semantic Interceptor](https://github.com/sharkkyyy10/semantic-interceptor): one merge algebra for API proxies, telemetry and UI state. MIT licensed.
