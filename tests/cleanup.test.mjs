import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../server/src/db/database.mjs";
import { registerCleanupRoutes } from "../server/src/routes/cleanup.mjs";
import { fileIdentity, resolveIndexedPath } from "../server/src/services/indexedPath.mjs";
import { deleteExactWindowsTree, supportsExactDelete } from "../server/src/services/windowsFileDelete.mjs";
import { checkFilesystemActivity } from "../server/src/services/fileActivity.mjs";
import { collectDeleteManifest, MAX_DELETE_OBJECTS } from "../server/src/services/deleteManifest.mjs";
import { registerDeleteRoutes } from "../server/src/routes/delete.mjs";

test("cleanup recommendations stay review-only and duplicate hashing confirms exact matches", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-cleanup-"));
  const db = createDatabase(path.join(directory, "fixture.db"));
  const root = path.join(directory, "indexed-root");
  await fs.mkdir(path.join(root, "Temp"), { recursive: true });
  const first = path.join(root, "same-a.bin");
  const second = path.join(root, "same-b.bin");
  const tempFile = path.join(root, "Temp", "interrupted.tmp");
  await fs.writeFile(first, "same bytes");
  await fs.writeFile(second, "same bytes");
  await fs.writeFile(tempFile, "temporary");
  const insert = db.prepare("INSERT INTO items (scan_id, root, path, name, type, size, created_at, modified_at, file_identity) VALUES (?, ?, ?, ?, 'file', ?, ?, ?, ?)");
  for (const target of [first, second, tempFile]) {
    const stat = await fs.lstat(target, { bigint: true });
    insert.run("fixture", root, target, path.basename(target), Number(stat.size), stat.birthtime.toISOString(), stat.mtime.toISOString(), fileIdentity(stat));
  }

  const handlers = new Map();
  registerCleanupRoutes({ get: (route, handler) => handlers.set(`GET ${route}`, handler), post: (route, handler) => handlers.set(`POST ${route}`, handler) }, db);
  t.after(async () => { db.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const invoke = async (route, request, method = "GET") => {
    const reply = { statusCode: 200, code(value) { this.statusCode = value; return this; }, send(value) { this.payload = value; return value; } };
    const payload = await handlers.get(`${method} ${route}`)(request, reply);
    return { statusCode: reply.statusCode, body: reply.payload || payload };
  };

  const recommendations = await invoke("/api/cleanup/recommendations", { query: { root } });
  assert.equal(recommendations.statusCode, 200);
  assert.ok(recommendations.body.items.some((item) => item.name === "interrupted.tmp" && item.category === "temporary"));
  assert.equal(await fs.readFile(tempFile, "utf8"), "temporary", "recommendation discovery must not modify files");

  const duplicateGroups = await invoke("/api/cleanup/duplicate-groups", { query: { root } });
  assert.equal(duplicateGroups.body.groups.length, 1);
  const hashes = await invoke("/api/cleanup/duplicates/hash", { body: { ids: duplicateGroups.body.groups[0].ids } }, "POST");
  assert.equal(hashes.statusCode, 200);
  assert.equal(hashes.body.duplicates.length, 1);
  assert.equal(hashes.body.duplicates[0].items.length, 2);
  assert.equal(await fs.readFile(first, "utf8"), "same bytes", "hash comparison must not delete or change files");
});

async function deleteFixture(t, options = {}) {
  // Use a new fixture inside the clean test workspace, outside the user's
  // protected AppData tree. The only deletion adapters in these tests target it.
  const temporary = await fs.mkdtemp(path.join(process.cwd(), "disklens-delete-fixture-"));
  const root = path.join(temporary, "scan");
  await fs.mkdir(root);
  const db = createDatabase(path.join(temporary, "fixture.db"));
  const routes = new Map();
  const hooks = new Map();
  let clock = Date.now();
  let activity = "clear";
  const calls = [];
  const app = {
    get: (route, handler) => routes.set(route, handler),
    post: (route, handler) => routes.set(route, handler),
    addHook: (event, handler) => hooks.set(event, handler),
  };
  const register = () => registerDeleteRoutes(app, db, {
    now: () => clock, canDelete: () => true, activityCheck: async () => ({ status: activity }),
    removeExact: async (item) => {
      assert.equal(path.dirname(item.path), root);
      calls.push(item.path);
      await fs.unlink(item.path);
    }, ...options,
  });
  register();
  t.after(async () => { db.close(); await fs.rm(temporary, { recursive: true, force: true }); });
  async function add(name, text = "fixture", type = "file", indexedPath = null) {
    const target = indexedPath || path.join(root, name);
    if (!indexedPath) {
      if (type === "directory") await fs.mkdir(target);
      else await fs.writeFile(target, text);
    }
    const stat = await fs.lstat(target, { bigint: true });
    const item = { root, path: target, name, type, size: Number(stat.size),
      modifiedAt: stat.mtime.toISOString(), fileIdentity: fileIdentity(stat), accessStatus: "accessible" };
    item.id = Number(db.prepare(`INSERT INTO items
      (scan_id, root, path, name, type, size, created_at, modified_at, file_identity)
      VALUES ('test', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      root, target, name, type, item.size, stat.birthtime.toISOString(), item.modifiedAt, item.fileIdentity).lastInsertRowid);
    return item;
  }
  async function invoke(route, body, token = "synthetic-operator") {
    const reply = { status: 200, code(value) { this.status = value; return this; }, send(value) { return value; } };
    const result = await routes.get(route)({ body, query: {}, headers: { "x-disklens-token": token }, log: { warn() {} } }, reply);
    return { status: reply.status, result };
  }
  return { db, root, temporary, hooks, calls, register, add, invoke,
    advance: (ms) => { clock += ms; }, setActivity: (status) => { activity = status; } };
}

test("deletion requires exact, expiring, single-use confirmation and a fresh clear activity result", async (t) => {
  const f = await deleteFixture(t);
  const item = await f.add("selected.txt");
  const neighbor = await f.add("neighbor.txt", "preserve");
  const body = { ids: [item.id], mode: "permanent" };
  const prepare = () => f.invoke("/api/delete/prepare", body);
  assert.equal((await f.invoke("/api/delete", body)).result.code, "CONFIRMATION_REQUIRED");
  let plan = (await prepare()).result;
  assert.deepEqual(plan.items.map(({ id, path }) => ({ id, path })), [{ id: item.id, path: item.path }]);
  assert.equal((await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation }, "other")).status, 409);
  assert.equal((await f.invoke("/api/delete", { ...body, mode: "recycle", confirmation: plan.confirmation })).status, 409);
  assert.equal((await f.invoke("/api/delete", { ...body, ids: [neighbor.id], confirmation: plan.confirmation })).status, 409);
  f.advance(120001);
  assert.equal((await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation })).status, 409);
  plan = (await prepare()).result;
  f.setActivity("in-use");
  assert.equal((await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation })).result.results[0].code, "FILE_IN_USE");
  assert.equal((await prepare()).status, 409);
  f.setActivity("unavailable");
  assert.equal((await prepare()).result.code, "ACTIVITY_UNVERIFIED");
  f.setActivity("clear");
  plan = (await prepare()).result;
  const action = { ...body, confirmation: plan.confirmation };
  const [first, replay] = await Promise.all([f.invoke("/api/delete", action), f.invoke("/api/delete", action)]);
  assert.equal(first.result.summary.deleted, 1);
  assert.equal(replay.status, 409);
  assert.deepEqual(f.calls, [item.path]);
  assert.equal(await fs.readFile(neighbor.path, "utf8"), "preserve");
  assert.equal(f.db.prepare("SELECT outcome FROM cleanup_actions").get().outcome, "completed");
});

test("unindexed folder contents, poisoned paths, legacy rows and same-size replacements stay intact", async (t) => {
  const f = await deleteFixture(t);
  const file = await f.add("same.txt", "before");
  const outside = path.join(f.temporary, "outside.txt");
  await fs.writeFile(outside, "outside");
  const poisoned = await f.add("outside.txt", "", "file", outside);
  const folder = await f.add("folder", "", "directory");
  await fs.writeFile(path.join(folder.path, "extra.txt"), "new child");
  const send = (id) => f.invoke("/api/delete/prepare", { ids: [id], mode: "permanent" });
  assert.equal((await send(poisoned.id)).result.code, "STALE_INDEX");
  assert.equal((await send(folder.id)).result.code, "STALE_INDEX");
  const body = { ids: [file.id], mode: "permanent" };
  const plan = (await send(file.id)).result;
  await fs.rename(file.path, path.join(f.root, "old-object.txt"));
  await fs.writeFile(file.path, "after!");
  await fs.utimes(file.path, new Date(file.modifiedAt), new Date(file.modifiedAt));
  const result = await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation });
  assert.equal(result.result.results[0].code, "STALE_INDEX");
  f.db.prepare("UPDATE items SET modified_at = '', file_identity = NULL WHERE id = ?").run(file.id);
  assert.equal((await send(file.id)).result.code, "STALE_INDEX");
  assert.equal(await fs.readFile(file.path, "utf8"), "after!");
  assert.equal(await fs.readFile(path.join(folder.path, "extra.txt"), "utf8"), "new child");
  assert.equal(await fs.readFile(outside, "utf8"), "outside");
});

test("restart classifies uncertain deletion without replay when the DB fails after filesystem success", async (t) => {
  const f = await deleteFixture(t);
  const item = await f.add("isolated.txt");
  const body = { ids: [item.id], mode: "recycle" };
  f.db.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE ON cleanup_actions
    WHEN NEW.outcome = 'completed' BEGIN SELECT RAISE(ABORT, 'test persistence failure'); END`);
  const plan = (await f.invoke("/api/delete/prepare", body)).result;
  const deleted = await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation });
  assert.equal(deleted.result.results[0].code, "DELETE_NEEDS_REVIEW");
  assert.equal(f.db.prepare("SELECT outcome FROM cleanup_actions").get().outcome, "pending");
  assert.equal((await f.invoke("/api/delete/prepare", body)).result.code, "DELETE_NEEDS_REVIEW");
  f.register();
  await f.hooks.get("onReady")();
  assert.equal(f.db.prepare("SELECT outcome FROM cleanup_actions").get().outcome, "needs-review");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM items").get().count, 1);
  assert.deepEqual(f.calls, [item.path]);
});

test("a switched parent invalidates the reviewed path even when the original file keeps its identity", async (t) => {
  const f = await deleteFixture(t);
  const selected = path.join(f.root, "parent");
  const moved = path.join(f.root, "old-parent");
  await fs.mkdir(selected);
  const target = path.join(selected, "inside.txt");
  await fs.writeFile(target, "keep me");
  const file = await f.add("inside.txt", "", "file", target);
  const body = { ids: [file.id], mode: "permanent" };
  const plan = (await f.invoke("/api/delete/prepare", body)).result;
  assert.ok(plan.confirmation);
  await fs.rename(selected, moved);
  await fs.mkdir(selected);
  await fs.rename(path.join(moved, "inside.txt"), target);
  const action = await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation });
  assert.equal(action.result.results[0].code, "STALE_INDEX");
  assert.equal(await fs.readFile(target, "utf8"), "keep me");
  assert.equal(f.calls.length, 0);
});

test("Windows deletes only the opened indexed file in a temporary fixture", { skip: process.platform !== "win32" }, async (t) => {
  const f = await deleteFixture(t);
  const old = await f.add("exact.txt");
  const snapshot = await resolveIndexedPath(old, { destructive: true });
  const oldPath = path.join(f.root, "previous.txt");
  await fs.rename(old.path, oldPath);
  await fs.writeFile(old.path, "replacement");
  await assert.rejects(deleteExactWindowsTree(old, "permanent", [{ item: old, snapshot }]), { code: "DELETE_REFUSED" });
  assert.equal(await fs.readFile(old.path, "utf8"), "replacement");
  const current = await f.add("safe.txt");
  try {
    await deleteExactWindowsTree(current, "permanent", await collectDeleteManifest(f.db, current));
  } catch (error) {
    assert.fail(error.cause?.stderr || error.stack);
  }
  await assert.rejects(fs.stat(current.path), { code: "ENOENT" });
  assert.equal(await fs.readFile(oldPath, "utf8"), "fixture");
});

async function indexedTree(f) {
  const root = path.join(f.root, "folder café");
  const sub = path.join(root, "nested");
  await fs.mkdir(sub, { recursive: true });
  const leaf = path.join(sub, "review.txt");
  await fs.writeFile(leaf, "reviewed fixture");
  const item = await f.add(path.basename(root), "", "directory", root);
  const nested = await f.add(path.basename(sub), "", "directory", sub);
  const file = await f.add(path.basename(leaf), "", "file", leaf);
  return { item, nested, file };
}

test("folder confirmation folds covered IDs and rejects inaccessible rows and later children", async (t) => {
  const f = await deleteFixture(t);
  const { item, file } = await indexedTree(f);
  const body = { ids: [item.id], mode: "permanent" };
  const prepare = () => f.invoke("/api/delete/prepare", body);
  const overlap = await f.invoke("/api/delete/prepare", { ...body, ids: [item.id, file.id] });
  assert.ok(overlap.result.confirmation);
  assert.deepEqual(overlap.result.items[1], { id: file.id, coveredBy: item.id });

  f.db.prepare("UPDATE items SET access_status = 'denied' WHERE id = ?").run(file.id);
  assert.equal((await prepare()).result.code, "STALE_INDEX");
  f.db.prepare("UPDATE items SET access_status = 'accessible' WHERE id = ?").run(file.id);
  const plan = (await prepare()).result;
  assert.ok(plan.confirmation);
  assert.equal(plan.items[0].contents.length, 2);
  assert.ok(plan.items[0].contents.some((entry) => entry.path === file.path));
  const late = path.join(path.dirname(file.path), "unreviewed.txt");
  await fs.writeFile(late, "preserve");
  const action = await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation });
  assert.equal(action.result.results[0].code, "STALE_INDEX");
  assert.equal(await fs.readFile(file.path, "utf8"), "reviewed fixture");
  assert.equal(await fs.readFile(late, "utf8"), "preserve");
  assert.equal(f.calls.length, 0);
});

test("a directory junction cannot authorize deletion of its fixture target", { skip: process.platform !== "win32" }, async (t) => {
  const f = await deleteFixture(t);
  const pointsOutside = path.join(f.temporary, "other-fixture");
  const link = path.join(f.root, "junction");
  await fs.mkdir(pointsOutside);
  const neighbor = path.join(pointsOutside, "neighbor.txt");
  await fs.writeFile(neighbor, "preserve");
  try {
    await fs.symlink(pointsOutside, link, "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) return t.skip("The host does not allow fixture junctions.");
    throw error;
  }
  const alias = await f.add("junction", "", "directory", link);
  const query = await f.invoke("/api/delete/prepare", { ids: [alias.id], mode: "permanent" });
  assert.equal(query.result.code, "UNSAFE_PATH");
  assert.equal(await fs.readFile(neighbor, "utf8"), "preserve");

  const { item, nested, file } = await indexedTree(f);
  const manifest = await collectDeleteManifest(f.db, item);
  const moved = path.join(f.temporary, "reviewed-nested");
  await fs.rename(nested.path, moved);
  await fs.symlink(pointsOutside, nested.path, "junction");
  await assert.rejects(deleteExactWindowsTree(item, "permanent", manifest), { code: "DELETE_REFUSED" });
  assert.equal(await fs.readFile(path.join(moved, path.basename(file.path)), "utf8"), "reviewed fixture");
  assert.equal(await fs.readFile(neighbor, "utf8"), "preserve");
});

test("Windows confirms and permanently deletes an exact indexed tree, preserving its neighbors",
  { skip: process.platform !== "win32" }, async (t) => {
    const f = await deleteFixture(t, { canDelete: supportsExactDelete, removeExact: async (...args) => {
      try { await deleteExactWindowsTree(...args); } catch (error) { assert.fail(error.cause?.stderr || error.stack); }
    } });
    const { item, file } = await indexedTree(f);
    const neighbor = await f.add("neighbor.txt", "keep");
    const body = { ids: [file.id, item.id], mode: "permanent" };
    const original = await collectDeleteManifest(f.db, item);
    const late = path.join(path.dirname(file.path), "late.txt");
    await fs.writeFile(late, "unreviewed");
    await assert.rejects(deleteExactWindowsTree(item, "permanent", original), { code: "DELETE_REFUSED" });
    assert.equal(await fs.readFile(file.path, "utf8"), "reviewed fixture");
    assert.equal(await fs.readFile(late, "utf8"), "unreviewed");
    await fs.unlink(late);
    const changed = await fs.lstat(path.dirname(file.path), { bigint: true });
    f.db.prepare("UPDATE items SET modified_at = ? WHERE path = ?").run(changed.mtime.toISOString(), path.dirname(file.path));

    const plan = (await f.invoke("/api/delete/prepare", body)).result;
    assert.ok(plan.confirmation, plan.error);
    const result = (await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation })).result;
    assert.equal(result.summary.deleted, 1, JSON.stringify(result.results));
    assert.equal(result.summary.covered, 1);
    await assert.rejects(fs.lstat(item.path), { code: "ENOENT" });
    assert.equal(await fs.readFile(neighbor.path, "utf8"), "keep");
    assert.deepEqual(f.db.prepare("SELECT path FROM items").all(), [{ path: neighbor.path }]);
    assert.equal(f.db.prepare("SELECT outcome FROM cleanup_actions").get().outcome, "completed");
  });

test("Windows enforces the verified deletion limit for complete indexed trees",
  { skip: process.platform !== "win32" }, async (t) => {
    for (const objects of [MAX_DELETE_OBJECTS - 1, MAX_DELETE_OBJECTS, MAX_DELETE_OBJECTS + 1]) {
      await t.test(objects + " objects including the root folder", async (fixture) => {
        const f = await deleteFixture(fixture, { canDelete: supportsExactDelete,
          activityCheck: checkFilesystemActivity, removeExact: deleteExactWindowsTree });
        const folder = path.join(f.root, "selection");
        await fs.mkdir(folder);
        for (let i = 1; i < objects; i += 1) {
          const name = "file-" + i + ".txt";
          await f.add(path.join("selection", name));
        }
        const item = await f.add("selection", "", "directory", folder);
        const neighbor = await f.add("neighbor.txt", "preserve");
        const body = { ids: [item.id], mode: "permanent" };
        const start = performance.now();
        const review = await f.invoke("/api/delete/prepare", body);
        const prepMs = Math.round(performance.now() - start);
        if (objects > MAX_DELETE_OBJECTS) {
          assert.equal(review.result.code, "SELECTION_LIMIT");
          assert.equal(review.result.confirmation, undefined);
          assert.equal((await fs.readdir(folder)).length, objects - 1);
          assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM cleanup_actions").get().count, 0);
          fixture.diagnostic("Refused in " + prepMs + " ms");
        } else {
          assert.equal(review.status, 200, JSON.stringify(review.result));
          assert.equal(review.result.activity.checkedPaths, objects - 1);
          assert.equal(review.result.items[0].contents.length, objects - 1);
          const execution = performance.now();
          const result = (await f.invoke("/api/delete", { ...body, confirmation: review.result.confirmation })).result;
          assert.equal(result.summary.deleted, 1, JSON.stringify(result.results));
          assert.equal(f.db.prepare("SELECT outcome FROM cleanup_actions").get().outcome, "completed");
          await assert.rejects(fs.lstat(folder), { code: "ENOENT" });
          fixture.diagnostic("Review " + prepMs + " ms, execute " + Math.round(performance.now() - execution) + " ms");
        }
        assert.equal(await fs.readFile(neighbor.path, "utf8"), "preserve");
      });
    }
  });

test("unsupported platforms and recycle mode cannot be routed to permanent deletion", () => {
  const file = { type: "file", path: "C:\\fixture\\test.txt" };
  const folder = { type: "directory", path: "C:\\fixture\\folder" };
  assert.equal(supportsExactDelete(file, "recycle", "win32"), false);
  assert.equal(supportsExactDelete(folder, "recycle", "win32"), false);
  for (const platform of ["linux", "darwin"]) {
    assert.equal(supportsExactDelete(file, "permanent", platform), false);
    assert.equal(supportsExactDelete(folder, "recycle", platform), false);
  }
  assert.equal(supportsExactDelete({ ...file, path: "\\\\host\\share\\test.txt" }, "permanent", "win32"), false);
});

test("partial tree removal stays reviewable after restart even if the selected directory remains", async (t) => {
  const f = await deleteFixture(t, { removeExact: async (_item, _mode, manifest) => {
    const file = manifest.find((entry) => entry.item.type === "file");
    await fs.unlink(file.item.path);
    throw new Error("Simulate a native refusal after the first reviewed child.");
  } });
  const { item, file } = await indexedTree(f);
  const body = { ids: [item.id], mode: "permanent" };
  const plan = (await f.invoke("/api/delete/prepare", body)).result;
  const result = (await f.invoke("/api/delete", { ...body, confirmation: plan.confirmation })).result;
  assert.equal(result.results[0].code, "DELETE_NEEDS_REVIEW");
  assert.ok((await fs.lstat(item.path)).isDirectory());
  assert.equal((await f.invoke("/api/delete/prepare", { ...body, ids: [file.id] })).result.code, "DELETE_NEEDS_REVIEW");
  f.register();
  await f.hooks.get("onReady")();
  assert.equal(f.db.prepare("SELECT outcome FROM cleanup_actions").get().outcome, "needs-review");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM items").get().count, 3);
});
