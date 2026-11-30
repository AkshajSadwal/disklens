import fs from "node:fs/promises";
import path from "node:path";
import { pathError, resolveIndexedPath, sameIndexedSnapshot } from "./indexedPath.mjs";
import { isScanDescendant } from "./scanPaths.mjs";

export const MAX_DELETE_OBJECTS = 100;

function rejectTree() {
  return pathError("STALE_INDEX", "The folder differs from its complete indexed contents. Rescan it before deletion.");
}

export async function collectDeleteManifest(db, item, budget = MAX_DELETE_OBJECTS) {
  if (budget < 1) throw pathError("SELECTION_LIMIT", "Choose a smaller deletion selection.");
  const snapshot = await resolveIndexedPath(item, { destructive: true });
  if (item.type === "file") return [{ item, snapshot }];

  const prefix = item.path + path.sep;
  const upper = prefix.slice(0, -1) + String.fromCharCode(path.sep.charCodeAt(0) + 1);
  const indexed = db.prepare(`
    SELECT id, root, path, name, type, size, modified_at AS modifiedAt,
      access_status AS accessStatus, file_identity AS fileIdentity
    FROM items WHERE root = ? AND path >= ? AND path < ? ORDER BY path LIMIT ?
  `).all(item.root, prefix, upper, budget);
  if (indexed.length >= budget) {
    throw pathError("SELECTION_LIMIT", "The folder exceeds the supported size for a single verified deletion.");
  }
  const remaining = new Map();
  for (const child of indexed) {
    if (!isScanDescendant(item.path, child.path) || remaining.has(child.path)) throw rejectTree();
    remaining.set(child.path, child);
  }
  const manifest = [{ item, snapshot }];
  // Every on-disk entry must match an indexed path, and every indexed path
  // must be visited. Omitted private files and partially readable trees fail closed.
  for (const entry of manifest) {
    if (entry.item.type !== "directory") continue;
    const directory = await fs.opendir(entry.item.path).catch(() => { throw rejectTree(); });
    try {
      for await (const file of directory) {
        const childPath = path.join(entry.item.path, file.name);
        const child = remaining.get(childPath);
        if (!child || file.isSymbolicLink()) throw rejectTree();
        remaining.delete(childPath);
        manifest.push({ item: child, snapshot: await resolveIndexedPath(child, { destructive: true }) });
      }
    } catch (error) {
      if (error.code === "PROTECTED_PATH" || error.code === "UNSAFE_PATH") throw error;
      throw rejectTree();
    }
  }
  if (remaining.size) throw rejectTree();
  return manifest;
}

export function sameDeleteManifest(first, second) {
  if (first.length !== second.length) return false;
  const byPath = new Map(second.map((entry) => [entry.item.path, entry]));
  return first.every(({ item, snapshot }) => {
    const current = byPath.get(item.path);
    return current && item.id === current.item.id && item.type === current.item.type &&
      sameIndexedSnapshot(snapshot, current.snapshot);
  });
}
