/** How a response was produced from a merge. */
export interface ProvenanceRecord {
  readonly groupId: string;
  readonly kind: "dedupe" | "batch";
  readonly rule: string;
  /** The requests the callers made. */
  readonly members: ReadonlyArray<{
    readonly method: string;
    readonly url: string;
    readonly ids?: readonly string[];
  }>;
  /** The request that actually went to the network. */
  readonly sent: { readonly method: string; readonly url: string };
  readonly at: number;
}

const byResponse = new WeakMap<Response, ProvenanceRecord>();

/** The merge a response came from, if it came from one. */
export function provenanceOf(res: Response): ProvenanceRecord | undefined {
  return byResponse.get(res);
}

export function tagResponse(res: Response, rec: ProvenanceRecord): Response {
  byResponse.set(res, rec);
  return res;
}

let seq = 0;
export function nextGroupId(): string {
  seq += 1;
  return `g${seq.toString(36)}`;
}
