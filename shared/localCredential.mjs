import { timingSafeEqual } from "node:crypto";

export function matchesLocalCredential(value, expected) {
  if (typeof value !== "string" || typeof expected !== "string" ||
      !/^[a-f0-9]{64}$/.test(value) || !/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(expected, "hex"));
}
