import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const officialBases = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
};
const localNames = new Set(["localhost", "127.0.0.1", "[::1]"]);
const forbidden = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) forbidden.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  forbidden.addSubnet(address, bits, "ipv6");
}
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function networkError(code, message) {
  return Object.assign(new Error(message), { code });
}

function hostAddress(hostname) {
  return hostname.replace(/^\[|\]$/g, "");
}

function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !forbidden.check(address, "ipv4");
  return family === 6 && publicV6.check(address, "ipv6") && !forbidden.check(address, "ipv6");
}

export function validateProviderEndpoint(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.length > 2048 || /[\\\u0000-\u001f\u007f]/.test(raw)) throw new Error("Enter a valid provider URL.");
  let url;
  try { url = new URL(raw); } catch { throw new Error("Enter a valid provider URL."); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localNames.has(url.hostname))) {
    throw new Error("Provider URLs must use HTTPS. HTTP is allowed only for loopback endpoints.");
  }
  if (url.username || url.password || raw.includes("?") || raw.includes("#")) {
    throw new Error("Provider URLs cannot contain credentials, a query, or a fragment.");
  }
  if (/%(?:00|2e|2f|5c)/i.test(url.pathname)) throw new Error("Use an unambiguous provider base path.");
  const address = hostAddress(url.hostname);
  if (isIP(address) && !localNames.has(url.hostname) && !publicAddress(address)) {
    throw networkError("AI_DESTINATION_BLOCKED", "Provider URLs cannot target a private or reserved network.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function providerBase(provider, endpoint) {
  const base = validateProviderEndpoint(endpoint) || officialBases[provider];
  if (!base) throw new Error("Enter the provider base URL.");
  return provider === "azure-openai" && !base.endsWith("/openai/v1") ? `${base}/openai/v1` : base;
}

export function requiresDestinationApproval(provider, base) {
  if (base === officialBases[provider]) return false;
  if (provider === "azure-openai") {
    const url = new URL(base);
    if (url.protocol === "https:" && !url.port && /^[a-z0-9-]+\.openai\.azure\.com$/.test(url.hostname) &&
        url.pathname === "/openai/v1") return false;
  }
  return true;
}

function lookupWithinDeadline(resolve, hostname, signal) {
  if (!signal) return resolve(hostname, { all: true });
  return new Promise((done, fail) => {
    const onAbort = () => fail(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    // The OS DNS lookup itself cannot be cancelled. Its result cannot start
    // a connection after the request has timed out.
    Promise.resolve().then(() => resolve(hostname, { all: true })).then(done, fail)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function sendProviderRequest(url, { headers, body, method = "GET", signal, readBody = true },
  { resolve = lookup, connect } = {}) {
  const target = new URL(url);
  const hostname = hostAddress(target.hostname);
  const local = localNames.has(target.hostname);
  const protocolOk = target.protocol === "https:" || (local && target.protocol === "http:");
  if (!protocolOk || target.username || target.password || target.hash) {
    throw networkError("AI_DESTINATION_BLOCKED", "Invalid provider destination.");
  }
  signal?.throwIfAborted();
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] :
    await lookupWithinDeadline(resolve, hostname, signal);
  signal?.throwIfAborted();
  if (!addresses.length || addresses.some(({ address, family }) => isIP(address) !== family ||
      !(local ? loopback.check(address, family === 6 ? "ipv6" : "ipv4") : publicAddress(address)))) {
    throw networkError("AI_DESTINATION_BLOCKED", "The provider does not resolve exclusively to an approved network.");
  }

  // Use only the addresses checked above. Keep the original hostname for
  // the HTTP Host header and TLS certificate verification.
  const request = connect || (target.protocol === "https:" ? https.request : http.request);
  return new Promise((resolve, reject) => {
    const outgoing = request(target, {
      method, signal, agent: false, rejectUnauthorized: true, autoSelectFamily: true,
      headers: body === undefined ? headers : { ...headers, "content-length": Buffer.byteLength(body) },
      lookup(_host, options, callback) {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, (response) => {
      const status = response.statusCode;
      response.on("error", reject);
      if (status >= 300 && status < 400) {
        response.destroy();
        reject(networkError("AI_REDIRECT_BLOCKED", "Provider redirects are disabled. Configure the final base URL."));
        return;
      }
      const ok = status >= 200 && status < 300;
      if (!ok || !readBody) {
        response.destroy();
        resolve({ ok, status });
        return;
      }
      let bytes = 0;
      const chunks = [];
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) {
          response.destroy(networkError("AI_RESPONSE_TOO_LARGE", "The provider response exceeded the size limit."));
        } else chunks.push(chunk);
      });
      response.once("aborted", () => reject(networkError("AI_RESPONSE_ABORTED", "The provider closed its response early.")));
      response.once("end", () => {
        let payload = null;
        try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ ok, status, payload });
      });
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}
