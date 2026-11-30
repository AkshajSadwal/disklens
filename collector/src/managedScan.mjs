import { setTimeout as delay } from "node:timers/promises";

export async function requestManagedScan({ server, token, roots, signal, onProgress = () => {} }) {
  const origin = new URL(server);
  if (origin.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
      origin.username || origin.password || !/^[a-f0-9]{64}$/.test(token || "")) {
    throw new Error("Set DISKLENS_API_TOKEN and use a loopback DiskLens API.");
  }
  async function call(route, body, requestSignal) {
    const response = await fetch(new URL(route, origin), {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", "x-disklens-token": token },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "DiskLens rejected the scan.");
    return result;
  }
  const job = await call("/api/scans/run", { roots, addNewRoot: true }, signal);
  const remaining = new Set(job.roots);
  try {
    while (remaining.size) {
      for (const root of remaining) {
        const { scan } = await call(`/api/scans/status?root=${encodeURIComponent(root)}`, null, signal);
        if (!scan) continue;
        onProgress(scan);
        if (["failed", "interrupted", "aborted"].includes(scan.status)) throw new Error(`Scan ${scan.status}.`);
        if (scan.status === "completed") remaining.delete(root);
      }
      if (remaining.size) await delay(400, undefined, { signal });
    }
  } catch (error) {
    if (signal?.aborted) await call("/api/scans/cancel", { roots: [...remaining] }).catch(() => {});
    throw error;
  }
}
