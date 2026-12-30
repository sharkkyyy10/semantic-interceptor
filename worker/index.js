// Edge entry point: serves the static site and a health check.
// Every response carries security headers: the CSP meta tag cannot express frame-ancestors, and
// headers such as nosniff and HSTS only exist as headers. Browsers enforce every policy present, so
// this header CSP tightens the meta tag's (no inline styles: the built site has none).
export const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "cross-origin-opener-policy": "same-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

function secure(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return secure(
        new Response("ok", { headers: { "content-type": "text/plain", "cache-control": "no-store" } }),
      );
    }
    const res = await env.ASSETS.fetch(request);
    if (res.status === 404 && (request.headers.get("accept") || "").includes("text/html")) {
      return secure(await env.ASSETS.fetch(new Request(new URL("/index.html", url), request)));
    }
    return secure(res);
  },
};
