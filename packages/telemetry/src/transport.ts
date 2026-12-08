/** Sends one serialized payload. */
export interface Transport {
  send(body: string): void | Promise<void>;
}

interface BeaconEnv {
  readonly navigator?: { sendBeacon?: (url: string, data: Blob) => boolean };
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

/**
 * POST payloads to `url` with navigator.sendBeacon when it is available and accepts the payload,
 * otherwise with fetch and `keepalive: true` (both survive page unload).
 */
export function beaconTransport(url: string, env: BeaconEnv = globalThis as BeaconEnv): Transport {
  return {
    send(body: string) {
      const beacon = env.navigator?.sendBeacon;
      if (beacon) {
        const ok = beacon.call(env.navigator, url, new Blob([body], { type: "application/json" }));
        if (ok) return;
      }
      if (!env.fetch) throw new Error("no sendBeacon and no fetch available");
      return env
        .fetch(url, {
          method: "POST",
          body,
          keepalive: true,
          headers: { "content-type": "application/json" },
        })
        .then(() => undefined);
    },
  };
}

/** Keeps payloads in memory (tests, benchmarks, the site's demo). */
export function memoryTransport(): Transport & { readonly sent: string[]; readonly bytes: number } {
  const sent: string[] = [];
  return {
    sent,
    get bytes() {
      return sent.reduce((acc, s) => acc + new TextEncoder().encode(s).length, 0);
    },
    send(body: string) {
      sent.push(body);
    },
  };
}
