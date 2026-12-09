/** Required element by id (throws a clear error when the page markup is missing it). */
export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
}

/** Append one dot to a dot field, up to `cap` dots, then keep an overflow count. */
export function addDot(field: HTMLElement, cap = 120, cls = ""): void {
  const n = Number(field.dataset.n ?? "0") + 1;
  field.dataset.n = String(n);
  if (n <= cap) {
    const d = document.createElement("span");
    d.className = `dot ${cls}`.trim();
    field.appendChild(d);
  } else {
    let more = field.querySelector<HTMLElement>(".more");
    if (!more) {
      more = document.createElement("span");
      more.className = "more mono";
      field.appendChild(more);
    }
    more.textContent = `+${n - cap}`;
  }
}

export function clearField(field: HTMLElement): void {
  field.replaceChildren();
  field.dataset.n = "0";
}

/** Set the lane's equivalence badge from a real comparison. */
export function setBadge(el: HTMLElement, same: number, total: number, note = ""): void {
  const ok = same === total;
  el.dataset.ok = String(ok);
  el.textContent = ok
    ? `results identical ✓ (${same}/${total} checked)${note ? ` ${note}` : ""}`
    : `results differ ✗ (${total - same} of ${total})${note ? ` ${note}` : ""}`;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
