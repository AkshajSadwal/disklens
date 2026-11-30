import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalScanPath, isScanDescendant } from "./scanPaths.mjs";

export function pathError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function fileIdentity(stat) {
  return stat.ino ? `${stat.dev}:${stat.ino}` : null;
}

export function assertSafeFilesystemPath(target, platform = process.platform) {
  const api = platform === "win32" ? path.win32 : path.posix;
  const key = (value) => canonicalScanPath(value, platform);
  const absolute = api.resolve(target);
  const home = os.homedir();
  const win = process.env;
  const protectedTrees = platform === "win32"
    ? [win.WINDIR || "C:\\Windows", win.ProgramFiles || "C:\\Program Files",
      win["ProgramFiles(x86)"] || "C:\\Program Files (x86)", win.ProgramData || "C:\\ProgramData",
      win.LOCALAPPDATA, win.APPDATA]
    : platform === "darwin"
      ? ["/System", "/Library", "/bin", "/sbin", "/usr", "/etc", "/private", api.join(home, "Library")]
      : ["/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin",
        "/sys", "/usr", "/var", api.join(home, ".config"), api.join(home, ".local")];
  protectedTrees.push(win.DISKLENS_DATA_DIR, win.DISKLENS_CONFIG_DIR);
  const contains = (parent, child) => key(parent) === key(child) || isScanDescendant(parent, child, platform);
  if (key(absolute) === key(api.parse(absolute).root) ||
      (api.isAbsolute(home) && contains(absolute, home)) ||
      protectedTrees.filter((entry) => entry && api.isAbsolute(entry))
        .some((entry) => contains(entry, absolute) || contains(absolute, entry))) {
    throw pathError("PROTECTED_PATH", "System, profile and application storage are protected.");
  }
}

export async function resolveIndexedPath(item, { destructive = false } = {}) {
  if (!item || !path.isAbsolute(item.root) || !isScanDescendant(item.root, item.path) ||
      !["file", "directory"].includes(item.type) || item.accessStatus !== "accessible") {
    throw pathError("STALE_INDEX", "This item is outside the available indexed scope. Rescan the location.");
  }
  if (destructive) assertSafeFilesystemPath(item.path);
  const chain = [];
  const volume = path.parse(item.path).root;
  let entry = volume;
  const pieces = item.path.slice(volume.length).split(path.sep);
  try {
    for (const name of ["", ...pieces]) {
      if (name) entry = path.join(entry, name);
      const stat = await fs.lstat(entry, { bigint: true });
      if (stat.isSymbolicLink() || !stat.ino) throw pathError("UNSAFE_PATH", "A filesystem alias or unknown identity blocks this action.");
      const identity = fileIdentity(stat);
      const previous = chain.at(-1);
      if (previous && previous.stat.dev !== stat.dev &&
          (canonicalScanPath(entry) === canonicalScanPath(item.root) || isScanDescendant(item.root, entry))) {
        throw pathError("UNSAFE_PATH", "This action crosses a mount or volume boundary.");
      }
      chain.push({ path: entry, identity, stat });
    }
    if (canonicalScanPath(await fs.realpath(item.path)) !== canonicalScanPath(item.path)) {
      throw pathError("UNSAFE_PATH", "A filesystem alias blocks this action.");
    }
  } catch (error) {
    if (error.code === "UNSAFE_PATH") throw error;
    throw pathError("STALE_INDEX", "The indexed item is unavailable. Rescan the location.");
  }
  const current = chain.at(-1);
  const { stat } = current;
  const indexedTime = Date.parse(item.modifiedAt);
  if ((item.type === "file" ? !stat.isFile() : !stat.isDirectory()) ||
      !item.fileIdentity || item.fileIdentity !== current.identity ||
      !Number.isFinite(indexedTime) || stat.mtime.getTime() !== indexedTime ||
      (item.type === "file" && stat.size !== BigInt(item.size))) {
    throw pathError("STALE_INDEX", "This item changed or lacks a verified scan identity. Rescan and review it again.");
  }
  if (destructive && item.type === "file" && stat.nlink !== 1n) {
    throw pathError("UNSAFE_PATH", "Files with multiple hard links cannot be deleted here.");
  }
  return { chain, stat, identity: current.identity };
}

export function sameIndexedSnapshot(first, second) {
  return first.chain.length === second.chain.length && first.chain.every((entry, index) =>
    entry.path === second.chain[index].path && entry.identity === second.chain[index].identity) &&
    first.stat.mtimeNs === second.stat.mtimeNs && first.stat.ctimeNs === second.stat.ctimeNs &&
    first.stat.size === second.stat.size;
}

export async function openIndexedFile(item) {
  const snapshot = await resolveIndexedPath(item);
  const handle = await fs.open(item.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || fileIdentity(stat) !== snapshot.identity || stat.mtimeNs !== snapshot.stat.mtimeNs ||
        !sameIndexedSnapshot(snapshot, await resolveIndexedPath(item))) {
      throw pathError("STALE_INDEX", "The indexed file changed before analysis. Rescan the location.");
    }
    return { handle, snapshot, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
