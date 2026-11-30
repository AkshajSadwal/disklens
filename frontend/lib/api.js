// API requests use the same origin as the UI. The Next.js local proxy forwards
// them to the private Fastify port chosen by the launcher at runtime.
export const API = "";

let launchCredential;

export function fetchLocalApi(url, options = {}) {
  if (!url.startsWith("/api/") || url.includes("\\")) throw new TypeError("Expected a local API path.");
  if (launchCredential === undefined) {
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const issued = fragment.get("disklens-session");
    if (issued !== null) {
      fragment.delete("disklens-session");
      const remaining = fragment.toString();
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search +
        (remaining ? `#${remaining}` : ""));
    }
    launchCredential = /^[a-f0-9]{64}$/.test(issued || "") ? issued : window.sessionStorage.getItem("disklens-session");
    if (launchCredential) window.sessionStorage.setItem("disklens-session", launchCredential);
  }
  const headers = new Headers(options.headers);
  if (launchCredential) headers.set("x-disklens-session", launchCredential);
  return fetch(url, { ...options, headers, redirect: "error", cache: "no-store" });
}
