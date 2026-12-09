/** One recorded request and its response. */
export interface Exchange {
  readonly method: string;
  readonly url: URL;
  /** Start time in milliseconds since the epoch. */
  readonly startedMs: number;
  readonly status: number;
  readonly requestText?: string;
  readonly responseText?: string;
  readonly mimeType?: string;
}

interface HarEntry {
  startedDateTime?: string;
  request?: { method?: string; url?: string; postData?: { text?: string } };
  response?: { status?: number; content?: { text?: string; mimeType?: string; encoding?: string } };
}

/**
 * Read a HAR 1.2 document (as exported by browser devtools) into exchanges, sorted by start time.
 * Base64-encoded bodies are decoded; entries without a method or URL are skipped.
 */
export function parseHar(har: unknown): Exchange[] {
  const entries = (har as { log?: { entries?: unknown } } | null)?.log?.entries;
  if (!Array.isArray(entries)) throw new TypeError("not a HAR document: log.entries is missing");
  const out: Exchange[] = [];
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  for (const entry of entries) {
    // HAR files come from anywhere: skip entries that are not well-formed instead of failing.
    if (entry === null || typeof entry !== "object") continue;
    const e = entry as HarEntry;
    const method = str(e.request?.method)?.toUpperCase();
    const raw = str(e.request?.url);
    if (!method || !raw) continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const content = e.response?.content;
    let responseText = str(content?.text);
    if (responseText !== undefined && content?.encoding === "base64") {
      try {
        responseText = new TextDecoder().decode(Uint8Array.from(atob(responseText), (c) => c.charCodeAt(0)));
      } catch {
        responseText = undefined;
      }
    }
    const started = str(e.startedDateTime) ? Date.parse(e.startedDateTime as string) : 0;
    const status = e.response?.status;
    const requestText = str(e.request?.postData?.text);
    const mimeType = str(content?.mimeType);
    out.push({
      method,
      url,
      startedMs: Number.isFinite(started) ? started : 0,
      status: typeof status === "number" && Number.isFinite(status) ? status : 0,
      ...(requestText !== undefined ? { requestText } : {}),
      ...(responseText !== undefined ? { responseText } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
  }
  return out.sort((a, b) => a.startedMs - b.startedMs);
}

/** Read at most `cap` bytes of a body as text; undefined when it is longer (or unreadable). */
async function readCapped(res: Response, cap: number): Promise<string | undefined> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      // Do not await: cancelling one branch of a cloned (teed) body settles only once the other
      // branch, the application's, is cancelled too, which may be never.
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export interface RecorderOptions {
  /** Clock for start times. Default Date.now. */
  readonly now?: () => number;
  /** Largest response body kept, in bytes; longer bodies are recorded without text. Default 1 MB. */
  readonly maxBodyBytes?: number;
  /** Most entries kept; later traffic is not recorded. Default 10,000. */
  readonly maxEntries?: number;
}

/**
 * Records traffic through a fetch in development, for `si learn` or `proposeRules`. The caller gets
 * its response at once: bodies are captured in the background (capped in size), so a streaming or
 * very large response never delays or bloats the application. Await `settled()` before `toHar()`.
 */
export function createRecorder(
  base: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  options: RecorderOptions | (() => number) = {},
) {
  const opts = typeof options === "function" ? { now: options } : options;
  const now = opts.now ?? (() => Date.now());
  const maxBody = opts.maxBodyBytes ?? 1_000_000;
  const maxEntries = opts.maxEntries ?? 10_000;
  const entries: Array<{ seq: number; entry: HarEntry }> = [];
  const pending = new Set<Promise<void>>();
  let seq = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const url = isRequest ? input.url : String(input);
    const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
    const started = now();
    const res = await base(input, init);
    if (seq >= maxEntries) return res;
    const mine = seq++;
    let copy: Response | undefined;
    try {
      copy = res.clone();
    } catch {
      copy = undefined;
    }
    const job = (copy ? readCapped(copy, maxBody) : Promise.resolve(undefined))
      .catch(() => undefined)
      .then((text) => {
        const when = Number.isFinite(started) ? new Date(started) : new Date(0);
        entries.push({
          seq: mine,
          entry: {
            startedDateTime: when.toISOString(),
            request: {
              method,
              url,
              ...(typeof init?.body === "string" ? { postData: { text: init.body } } : {}),
            },
            response: {
              status: res.status,
              content: {
                ...(text !== undefined ? { text } : {}),
                mimeType: res.headers.get("content-type") ?? "",
              },
            },
          },
        });
      });
    pending.add(job);
    void job.finally(() => pending.delete(job));
    return res;
  };
  return {
    fetch,
    /** Resolves once every response seen so far has been captured. */
    async settled(): Promise<void> {
      while (pending.size > 0) await Promise.all([...pending]);
    },
    /** The recording as a HAR 1.2 document, in request order. */
    toHar: () => ({
      log: {
        version: "1.2",
        creator: { name: "semantic-interceptor", version: "0.1.0" },
        entries: [...entries].sort((a, b) => a.seq - b.seq).map((e) => e.entry),
      },
    }),
  };
}
