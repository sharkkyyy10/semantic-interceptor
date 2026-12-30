/** Carries replica messages between tabs or processes. */
export interface Transport {
  post(message: unknown): void;
  subscribe(listener: (message: unknown) => void): () => void;
}

/** Same-origin tabs and workers, through BroadcastChannel (browsers, Node 18+). */
export function broadcastChannelTransport(name: string): Transport & { close(): void } {
  const ch = new BroadcastChannel(name);
  return {
    post: (m) => ch.postMessage(m),
    subscribe(listener) {
      const fn = (e: MessageEvent) => listener(e.data);
      ch.addEventListener("message", fn);
      return () => ch.removeEventListener("message", fn);
    },
    close: () => ch.close(),
  };
}

export interface DeliveryPolicy {
  /** "fifo" keeps order; "random" shuffles the pending messages. Default "fifo". */
  readonly order?: "fifo" | "random";
  /** Probability that a message is lost. Default 0. */
  readonly drop?: number;
  /** Probability that a message is delivered twice. Default 0. */
  readonly duplicate?: number;
  /** Uniform random source in [0, 1). Default Math.random. */
  readonly random?: () => number;
}

/**
 * An in-memory network for tests and demos, as hostile as asked: messages wait until `deliver`,
 * which can reorder, duplicate and drop them. Every message is copied through JSON, as on a wire.
 */
export function memoryNetwork() {
  const inboxes = new Map<string, { listeners: Set<(m: unknown) => void>; queue: string[] }>();
  return {
    connect(id: string): Transport {
      const box = { listeners: new Set<(m: unknown) => void>(), queue: [] as string[] };
      inboxes.set(id, box);
      return {
        post(m) {
          const wire = JSON.stringify(m);
          for (const [other, b] of inboxes) if (other !== id) b.queue.push(wire);
        },
        subscribe(listener) {
          box.listeners.add(listener);
          return () => box.listeners.delete(listener);
        },
      };
    },
    /** Messages waiting to be delivered. */
    pending(): number {
      let n = 0;
      for (const b of inboxes.values()) n += b.queue.length;
      return n;
    },
    /** Deliver every pending message under a policy; returns how many were handed over. */
    deliver(policy: DeliveryPolicy = {}): number {
      const rnd = policy.random ?? Math.random;
      let handed = 0;
      for (const b of inboxes.values()) {
        const batch = b.queue.splice(0);
        if (policy.order === "random") {
          for (let i = batch.length - 1; i > 0; i--) {
            const j = Math.floor(rnd() * (i + 1));
            [batch[i], batch[j]] = [batch[j] as string, batch[i] as string];
          }
        }
        for (const wire of batch) {
          if (rnd() < (policy.drop ?? 0)) continue;
          const copies = rnd() < (policy.duplicate ?? 0) ? 2 : 1;
          for (let c = 0; c < copies; c++) {
            handed += 1;
            for (const l of b.listeners) l(JSON.parse(wire));
          }
        }
      }
      return handed;
    },
  };
}
