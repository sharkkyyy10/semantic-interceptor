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
  const entries = (har as { log?: { entries?: HarEntry[] } })?.log?.entries;
  if (!Array.isArray(entries)) throw new TypeError("not a HAR document: log.entries is missing");
  const out: Exchange[] = [];
  for (const e of entries) {
    const method = e.request?.method?.toUpperCase();
    const raw = e.request?.url;
    if (!method || !raw) continue;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const content = e.response?.content;
    let responseText = content?.text;
    if (responseText !== undefined && content?.encoding === "base64") {
      responseText = new TextDecoder().decode(Uint8Array.from(atob(responseText), (c) => c.charCodeAt(0)));
    }
    out.push({
      method,
      url,
      startedMs: e.startedDateTime ? Date.parse(e.startedDateTime) : 0,
      status: e.response?.status ?? 0,
      ...(e.request?.postData?.text !== undefined ? { requestText: e.request.postData.text } : {}),
      ...(responseText !== undefined ? { responseText } : {}),
      ...(content?.mimeType ? { mimeType: content.mimeType } : {}),
    });
  }
  return out.sort((a, b) => a.startedMs - b.startedMs);
}

/** Records traffic through a fetch in development, for `si learn` or `proposeRules`. */
export function createRecorder(
  base: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  now = () => Date.now(),
) {
  const entries: HarEntry[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const url = isRequest ? input.url : String(input);
    const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
    const started = now();
    const res = await base(input, init);
    const text = await res.clone().text();
    entries.push({
      startedDateTime: new Date(started).toISOString(),
      request: { method, url, ...(typeof init?.body === "string" ? { postData: { text: init.body } } : {}) },
      response: { status: res.status, content: { text, mimeType: res.headers.get("content-type") ?? "" } },
    });
    return res;
  };
  return {
    fetch,
    /** The recording as a HAR 1.2 document. */
    toHar: () => ({
      log: {
        version: "1.2",
        creator: { name: "semantic-interceptor", version: "0.1.0" },
        entries: [...entries],
      },
    }),
  };
}
