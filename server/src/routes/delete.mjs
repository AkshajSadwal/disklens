import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { checkFilesystemActivity } from "../services/fileActivity.mjs";
import { fileIdentity, pathError } from "../services/indexedPath.mjs";
import { pathsOverlap } from "../services/scanPaths.mjs";
import { deleteExactWindowsTree, supportsExactDelete } from "../services/windowsFileDelete.mjs";
import { collectDeleteManifest, MAX_DELETE_OBJECTS, sameDeleteManifest } from "../services/deleteManifest.mjs";

const confirmationLifetime = 2 * 60 * 1000;
const projection = `id, root, path, name, type, size, modified_at AS modifiedAt,
  access_status AS accessStatus, file_identity AS fileIdentity`;
const clientErrors = new Set([
  "INVALID_SELECTION", "UNSUPPORTED_DELETE", "NOT_FOUND", "DELETE_NEEDS_REVIEW", "STALE_INDEX",
  "PROTECTED_PATH", "UNSAFE_PATH", "SELECTION_LIMIT", "FILE_IN_USE", "ACTIVITY_UNVERIFIED",
  "CONFIRMATION_REQUIRED", "DELETE_IN_PROGRESS",
]);

function selection(body) {
  const { ids, mode } = body || {};
  if (!Array.isArray(ids) || !ids.length || ids.length > 2000 ||
      ids.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      !["recycle", "permanent"].includes(mode)) {
    throw pathError("INVALID_SELECTION", "Provide indexed item IDs and a valid deletion mode.");
  }
  return { ids: [...new Set(ids)].sort((a, b) => a - b), mode };
}

function replyError(reply, error) {
  if (!clientErrors.has(error.code)) return reply.code(500).send({ error: "The cleanup request could not be completed.", code: "DELETE_FAILED" });
  const status = error.code === "INVALID_SELECTION" ? 400 :
    error.code === "UNSUPPORTED_DELETE" ? 422 :
    error.code === "NOT_FOUND" ? 404 : 409;
  return reply.code(status).send({ error: error.message, code: error.code });
}

export function registerDeleteRoutes(app, db, {
  activityCheck = checkFilesystemActivity,
  canDelete = supportsExactDelete,
  removeExact = deleteExactWindowsTree,
  now = Date.now,
} = {}) {
  const confirmations = new Map();
  const activePaths = new Set();
  let indexRevision = 0;
  const readItem = db.prepare(`SELECT ${projection} FROM items WHERE id = ?`);
  const pending = db.prepare(`INSERT INTO cleanup_actions
    (action_id, item_id, root, path, item_name, mode, outcome, created_at, file_identity, item_type)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`);
  const outcome = db.prepare("UPDATE cleanup_actions SET outcome = ?, error = ? WHERE id = ?");
  const pendingActions = db.prepare("SELECT id, root, path, file_identity, item_type FROM cleanup_actions WHERE outcome = 'pending'");
  const invalidateRoot = db.prepare("UPDATE scan_runs SET root_fingerprint = NULL WHERE root = ? AND root_fingerprint IS NOT NULL");

  // Recovery only observes the filesystem. A missing or replaced name cannot
  // prove whether the previous action, a rename or another process removed it.
  app.addHook("onReady", async () => {
    for (const entry of pendingActions.all()) {
      const stat = await fs.lstat(entry.path, { bigint: true }).catch(() => null);
      const stillPresent = entry.item_type !== "directory" && stat?.isFile() && fileIdentity(stat) === entry.file_identity;
      invalidateRoot.run(entry.root);
      outcome.run(stillPresent ? "interrupted" : "needs-review",
        stillPresent ? "The selected object remains. Review it before trying again." :
          "The selection may have been partially or fully removed. Rescan to reconcile the index.", entry.id);
    }
  });

  const invalidateMatchingRoots = db.prepare(`UPDATE scan_runs SET root_fingerprint = NULL WHERE root IN (
      SELECT root FROM items WHERE path = ? AND file_identity = ?
    ) AND root_fingerprint IS NOT NULL`);
  const removeIndexEntry = db.prepare("DELETE FROM items WHERE path = ? AND file_identity = ?");
  const beginAction = db.transaction((actionId, item, mode, manifest) => {
    for (const { item: entry } of manifest) invalidateMatchingRoots.run(entry.path, entry.fileIdentity);
    return pending.run(actionId, item.id, item.root, item.path, item.name, mode,
      new Date(now()).toISOString(), item.fileIdentity, item.type).lastInsertRowid;
  });
  const markCompleted = db.transaction((historyId, manifest) => {
    for (const { item } of manifest) {
      invalidateMatchingRoots.run(item.path, item.fileIdentity);
      removeIndexEntry.run(item.path, item.fileIdentity);
    }
    outcome.run("completed", null, historyId);
  });

  function resolveSelection(ids) {
    return ids.map((id) => {
      const item = readItem.get(id);
      if (!item) throw pathError("NOT_FOUND", "One selected item is missing. Refresh and review the selection.");
      return item;
    });
  }
  const hasPending = (path) => pendingActions.all().some((entry) => pathsOverlap(path, entry.path));
  const filesIn = (manifest) => manifest.flatMap(({ item }) => item.type === "file" ? [item] : []);
  async function prepareTargets(items, mode) {
    const targets = [];
    let budget = MAX_DELETE_OBJECTS;
    for (const item of items.sort((first, second) => first.path.length - second.path.length)) {
      if (mode && !canDelete(item, mode)) {
        throw pathError("UNSUPPORTED_DELETE", mode === "recycle"
          ? "Safe system Trash access is unavailable for this selection."
          : "Safe permanent deletion is unavailable for this selection.");
      }
      if (hasPending(item.path)) throw pathError("DELETE_NEEDS_REVIEW", "Restart DiskLens and review cleanup history before retrying.");
      const covering = targets.find((target) => pathsOverlap(item.path, target.item.path));
      if (covering) {
        if (!covering.manifest.slice(1).some((entry) => entry.item.id === item.id)) {
          throw pathError("INVALID_SELECTION", "The selection overlaps conflicting indexed paths. Rescan and review it.");
        }
        covering.included.push(item);
        continue;
      }
      const manifest = await collectDeleteManifest(db, item, budget);
      budget -= manifest.length;
      targets.push({ item, manifest, included: [] });
    }
    return targets;
  }
  async function requireClear(targets) {
    const probe = await activityCheck(targets);
    if (probe.status !== "clear") {
      const code = probe.status === "in-use" ? "FILE_IN_USE" : "ACTIVITY_UNVERIFIED";
      throw pathError(code, "Close open files or retry when DiskLens can verify that these files are idle.");
    }
    return probe;
  }
  const caller = (request) => request.headers["x-disklens-token"];

  app.post("/api/delete/activity-check", async (request, reply) => {
    try {
      const { ids } = selection({ ...request.body, mode: "recycle" });
      const targets = await prepareTargets(resolveSelection(ids));
      return { selectedCount: targets.length, ...(await activityCheck(targets.flatMap(({ manifest }) => filesIn(manifest)))) };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get("/api/delete/history", async (request, reply) => {
    const rawLimit = request.query?.limit;
    if (rawLimit !== undefined && !/^\d+$/.test(String(rawLimit))) return reply.code(400).send({ error: "limit must be a positive integer." });
    const limit = Math.min(100, Math.max(1, Number.parseInt(rawLimit, 10) || 20));
    const actions = db.prepare(`
      SELECT id, action_id AS actionId, item_id AS itemId, root, path,
        item_name AS itemName, mode, outcome, error, created_at AS createdAt
      FROM cleanup_actions ORDER BY id DESC LIMIT ?
    `).all(limit);
    return { actions };
  });

  app.post("/api/delete/prepare", async (request, reply) => {
    try {
      const startingRevision = indexRevision;
      const { ids, mode } = selection(request.body);
      const targets = await prepareTargets(resolveSelection(ids), mode);
      const activity = await requireClear(targets.flatMap(({ manifest }) => filesIn(manifest)));
      if (startingRevision !== indexRevision) throw pathError("STALE_INDEX", "The index was cleared. Rescan before reviewing this selection.");
      const instant = now();
      for (const [id, plan] of confirmations) if (plan.expiresAt <= instant) confirmations.delete(id);
      while (confirmations.size >= 20) confirmations.delete(confirmations.keys().next().value);
      const confirmation = randomUUID();
      confirmations.set(confirmation, { ids, mode, targets, expiresAt: instant + confirmationLifetime, caller: caller(request) });
      return { confirmation, mode, activity, items: targets.flatMap(({ item: { id, path, name, size }, manifest, included }) => [
        { id, path, name, size, contents: manifest.slice(1).map(({ item }) => ({ path: item.path, type: item.type, size: item.size })) },
        ...included.map((child) => ({ id: child.id, coveredBy: id })),
      ]) };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.post("/api/delete", async (request, reply) => {
    let chosen;
    try { chosen = selection(request.body); } catch (error) { return replyError(reply, error); }
    const { ids, mode } = chosen;
    const confirmation = request.body.confirmation;
    const plan = confirmations.get(confirmation);
    if (!plan || plan.caller !== caller(request) || plan.expiresAt <= now() ||
        plan.mode !== mode || plan.ids.length !== ids.length || plan.ids.some((id, index) => id !== ids[index])) {
      return replyError(reply, pathError("CONFIRMATION_REQUIRED", "Review the exact selection and request fresh confirmation."));
    }
    confirmations.delete(confirmation);
    const keys = plan.targets.map(({ item }) => item.path);
    if (keys.some((key) => [...activePaths].some((active) => pathsOverlap(active, key)))) {
      return replyError(reply, pathError("DELETE_IN_PROGRESS", "Another deletion already uses this path."));
    }
    for (const key of keys) activePaths.add(key);
    const actionId = randomUUID();
    const results = [];
    try {
      for (const { item, manifest, included } of plan.targets) {
        let historyId;
        const result = { id: item.id, name: item.name, path: item.path, mode };
        try {
          const latest = readItem.get(item.id);
          if (!latest || latest.root !== item.root || latest.path !== item.path ||
              !sameDeleteManifest(manifest, await collectDeleteManifest(db, latest, manifest.length))) {
            throw pathError("STALE_INDEX", "The selected item changed after confirmation.");
          }
          await requireClear(filesIn(manifest));
          const current = await collectDeleteManifest(db, latest, manifest.length);
          if (!sameDeleteManifest(manifest, current)) throw pathError("STALE_INDEX", "The selected item changed after confirmation.");
          if (hasPending(item.path)) throw pathError("DELETE_NEEDS_REVIEW", "Restart DiskLens and review cleanup history before retrying.");
          const sync = db.pragma("synchronous", { simple: true });
          db.pragma("synchronous = FULL");
          try {
            historyId = beginAction(actionId, item, mode, current);
          } finally {
            db.pragma(`synchronous = ${sync}`);
          }
          await removeExact(item, mode, current);
          markCompleted(historyId, manifest);
          results.push({ ...result, ok: true });
          for (const child of included) {
            results.push({ id: child.id, name: child.name, path: child.path, mode: "included-in-selected-folder", ok: true });
          }
        } catch (error) {
          if (historyId) {
            // Keep the persisted intent until startup can classify it. Even
            // an adapter error may have occurred after the filesystem changed.
            request.log?.warn({ code: error.code }, "Deletion outcome needs verification.");
          }
          const publicReason = clientErrors.has(error.code);
          const failure = { ok: false,
            error: historyId ? "Deletion outcome is uncertain. Review cleanup history and rescan before retrying." :
              publicReason ? error.message : "The selected item could not be removed.",
            code: historyId ? "DELETE_NEEDS_REVIEW" : publicReason ? error.code : "DELETE_FAILED" };
          results.push({ ...result, ...failure });
          for (const child of included) {
            results.push({ id: child.id, name: child.name, path: child.path, mode, ...failure });
          }
        }
      }
    } finally {
      for (const key of keys) activePaths.delete(key);
    }
    const failed = results.filter((result) => !result.ok).length;
    const covered = results.filter((result) => result.mode === "included-in-selected-folder").length;
    return { actionId, ok: failed === 0, mode, results,
      summary: { requested: ids.length, deleted: results.length - failed - covered, covered, failed } };
  });
  return { isBusy: () => activePaths.size > 0, clearConfirmations() { indexRevision += 1; confirmations.clear(); } };
}
