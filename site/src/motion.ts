/** Reflect the reduced-motion preference on <html data-motion> and report whether motion may autoplay. */
export function initMotion(doc: Document = document, win: Window = window): boolean {
  const query = win.matchMedia("(prefers-reduced-motion: reduce)");
  const apply = (): void => {
    doc.documentElement.dataset.motion = query.matches ? "off" : "on";
  };
  apply();
  query.addEventListener("change", apply);
  return !query.matches;
}
