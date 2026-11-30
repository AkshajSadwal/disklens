import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../server/src/db/database.mjs";
import { registerScanRoutes } from "../server/src/routes/scans.mjs";

test("scan commit updates only changed rows and retains inaccessible descendants", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-scan-commit-"));
  const db = createDatabase(path.join(directory, "fixture.db"));
  const root = path.join(directory, "indexed-root");
  await fs.mkdir(root);
  const privateDir = path.join(root, "private");
  await fs.mkdir(privateDir);
  const paths = {
    stable: path.join(root, "stable.txt"),
    deleted: path.join(root, "deleted.txt"),
    privateDir,
    privateFile: path.join(privateDir, "keep.txt"),
    added: path.join(root, "added.txt"),
  };
  const insert = db.prepare("INSERT INTO items (scan_id, root, path, name, type, size, created_at, modified_at, access_status) VALUES ('old', ?, ?, ?, ?, ?, '', '', 'accessible')");
  insert.run(root, paths.stable, "stable.txt", "file", 1);
  insert.run(root, paths.deleted, "deleted.txt", "file", 2);
  insert.run(root, paths.privateDir, "private", "directory", 0);
  insert.run(root, paths.privateFile, "keep.txt", "file", 3);

  const handlers = new Map();
  let job;
  registerScanRoutes({
    post: (route, handler) => handlers.set(route, handler), get: () => {}, addHook: () => {},
    log: { info() {}, warn() {}, error() {} },
  }, db, { spawnCollector(_command, _args, { env }) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    job = { child, token: env.DISKLENS_COLLECTOR_TOKEN, scanId: JSON.parse(env.DISKLENS_COLLECTOR_SCAN_IDS)[0] };
    return child;
  } });
  t.after(async () => { db.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const log = { info() {}, warn() {}, error() {} };
  const call = async (route, body, token) => {
    const reply = { statusCode: 200, code(value) { this.statusCode = value; return this; }, send(value) { this.payload = value; return value; } };
    const value = await handlers.get(route)({ body, headers: { "x-disklens-job-token": token }, log }, reply);
    return { status: reply.statusCode, payload: reply.payload || value };
  };
  const invoke = async (body) => {
    if (body.phase === "start") {
      if (job) job.child.emit("exit", 0, null);
      const submissions = await Promise.all([
        call("/api/scans/run", { root }),
        call("/api/scans/run", { root }),
      ]);
      assert.deepEqual(submissions.map(({ status }) => status).sort(), [202, 409]);
    }
    const result = await call("/api/scans", { ...body, scanId: job.scanId }, job.token);
    assert.equal(result.status, 200, JSON.stringify(result.payload));
    return result.payload;
  };

  const oldStableId = db.prepare("SELECT id FROM items WHERE path = ?").get(paths.stable).id;
  await invoke({ phase: "start", root, scanId: "scan-one" });
  assert.equal((await call("/api/scans/run", { root })).status, 409);
  assert.equal((await call("/api/scans", { phase: "start", root, scanId: job.scanId }, "b".repeat(64))).status, 401);
  assert.equal((await call("/api/scans", { phase: "start", root, scanId: "wrong-id" }, job.token)).status, 401);
  const invalid = await call("/api/scans", { phase: "batch", root, scanId: job.scanId, items: [
    { path: paths.stable, name: "stable.txt", type: "file", size: 1 },
    { path: path.join(directory, "outside.txt"), name: "outside.txt", type: "file", size: 1 },
  ] }, job.token);
  assert.equal(invalid.status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM staged_items").get().count, 0);
  await invoke({ phase: "batch", root, scanId: "scan-one", items: [
    { path: paths.stable, name: "stable.txt", type: "file", size: 1 },
    { path: paths.privateDir, name: "private", type: "directory", size: 0, accessStatus: "denied", errorCode: "EACCES" },
    { path: paths.added, name: "added.txt", type: "file", size: 4 },
  ] });
  const first = await invoke({ phase: "complete", root, scanId: "scan-one" });
  assert.equal(first.status, "completed");
  assert.ok(db.prepare("SELECT 1 FROM items WHERE path = ?").get(paths.privateFile), "previous descendants under inaccessible folders remain indexed");
  assert.equal(db.prepare("SELECT id FROM items WHERE path = ?").get(paths.stable).id, oldStableId, "unchanged item rows are preserved");
  assert.equal(db.prepare("SELECT 1 FROM items WHERE path = ?").get(paths.deleted), undefined, "deleted paths in accessible areas are removed");
  assert.ok(db.prepare("SELECT 1 FROM items WHERE path = ?").get(paths.added), "new paths are inserted");
  assert.equal(db.prepare("SELECT item_count FROM scan_runs WHERE scan_id = ?").get(job.scanId).item_count, 4);
  assert.equal(db.prepare("SELECT indexed_bytes FROM scan_runs WHERE scan_id = ?").get(job.scanId).indexed_bytes, 8);
  assert.deepEqual({
    added: first.addedCount, changed: first.changedCount, unchanged: first.unchangedCount,
    removed: first.removedCount, preserved: first.preservedCount,
  }, { added: 1, changed: 1, unchanged: 1, removed: 1, preserved: 1 });

  await invoke({ phase: "start", root, scanId: "scan-two" });
  await invoke({ phase: "batch", root, scanId: "scan-two", items: [
    { path: paths.stable, name: "stable.txt", type: "file", size: 5 },
    { path: paths.privateDir, name: "private", type: "directory", size: 0, accessStatus: "accessible" },
    { path: paths.added, name: "added.txt", type: "file", size: 4 },
  ] });
  await invoke({ phase: "access", root, scanId: "scan-two", path: paths.privateDir, accessStatus: "denied", errorCode: "EACCES" });
  const second = await invoke({ phase: "complete", root, scanId: "scan-two" });
  assert.equal(second.fingerprintMatchesPrevious, null, "access-limited scans do not claim a fingerprint comparison");
  assert.ok(db.prepare("SELECT 1 FROM items WHERE path = ?").get(paths.privateFile), "runtime access failures preserve previously indexed descendants");
  assert.equal(db.prepare("SELECT indexed_bytes FROM scan_runs WHERE scan_id = ?").get(job.scanId).indexed_bytes, 12);
  assert.deepEqual({
    added: second.addedCount, changed: second.changedCount, unchanged: second.unchangedCount,
    removed: second.removedCount, preserved: second.preservedCount,
  }, { added: 0, changed: 1, unchanged: 2, removed: 0, preserved: 1 });

  await invoke({ phase: "start", root, scanId: "scan-three" });
  await invoke({ phase: "batch", root, scanId: "scan-three", items: [
    { path: paths.stable, name: "stable.txt", type: "file", size: 5 },
    { path: paths.added, name: "added.txt", type: "file", size: 4 },
  ] });
  await invoke({ phase: "complete", root, scanId: "scan-three" });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM items WHERE root = ?").get(root).count, 2);
  assert.equal(db.prepare("SELECT size FROM items WHERE path = ?").get(paths.stable).size, 5, "changed metadata is updated in place");
  assert.equal(db.prepare("SELECT indexed_bytes FROM scan_runs WHERE scan_id = ?").get(job.scanId).indexed_bytes, 9);
  assert.equal(db.prepare("SELECT removed_count FROM scan_runs WHERE scan_id = ?").get(job.scanId).removed_count, 2);
  const completeFingerprint = db.prepare("SELECT root_fingerprint, fingerprint_matches_previous FROM scan_runs WHERE scan_id = ?").get(job.scanId);
  assert.match(completeFingerprint.root_fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(completeFingerprint.fingerprint_matches_previous, null, "first complete accessible snapshot has no previous fingerprint");

  await invoke({ phase: "start", root, scanId: "scan-four" });
  await invoke({ phase: "batch", root, scanId: "scan-four", items: [
    { path: paths.stable, name: "stable.txt", type: "file", size: 5 },
    { path: paths.added, name: "added.txt", type: "file", size: 4 },
  ] });
  const fourthId = job.scanId;
  const fourth = await invoke({ phase: "complete", root, scanId: "scan-four" });
  assert.equal(fourth.fingerprintMatchesPrevious, true, "matching complete snapshots receive a stable content-fingerprint signal");
  assert.equal(db.prepare("SELECT fingerprint_matches_previous FROM scan_runs WHERE scan_id = ?").get(job.scanId).fingerprint_matches_previous, 1);

  const hiddenDirectory = path.join(root, "hidden");
  const staleHiddenPath = path.join(hiddenDirectory, "stale.txt");
  insert.run(root, hiddenDirectory, "hidden", "directory", 0);
  insert.run(root, staleHiddenPath, "stale.txt", "file", 7);
  await invoke({ phase: "start", root, scanId: "scan-five" });
  await invoke({ phase: "batch", root, scanId: "scan-five", items: [
    { path: paths.stable, name: "stable.txt", type: "file", size: 5 },
    { path: paths.added, name: "added.txt", type: "file", size: 4 },
    { path: hiddenDirectory, name: "hidden", type: "directory", size: 0, accessStatus: "denied", errorCode: "EACCES" },
  ] });
  await invoke({ phase: "complete", root, scanId: "scan-five" });
  assert.ok(db.prepare("SELECT 1 FROM items WHERE path = ?").get(staleHiddenPath), "the denied directory retains its stale descendant");

  // Simulate a clock tick tie and scan IDs that sort opposite to insertion
  // order. The newest completed run must be selected by row insertion order,
  // so a latest partial run invalidates the older full-snapshot fingerprint.
  db.prepare("UPDATE scan_runs SET scan_id = 'z-previous-complete' WHERE scan_id = ?").run(fourthId);
  db.prepare("UPDATE scan_runs SET scan_id = 'a-latest-partial' WHERE scan_id = ?").run(job.scanId);
  db.prepare("UPDATE scan_runs SET completed_at = ? WHERE scan_id IN ('z-previous-complete', 'a-latest-partial')")
    .run("2026-01-01T00:00:00.000Z");

  await invoke({ phase: "start", root, scanId: "scan-six" });
  await invoke({ phase: "batch", root, scanId: "scan-six", items: [
    { path: paths.stable, name: "stable.txt", type: "file", size: 5 },
    { path: paths.added, name: "added.txt", type: "file", size: 4 },
  ] });
  const sixth = await invoke({ phase: "complete", root, scanId: "scan-six" });
  assert.equal(sixth.fingerprintMatchesPrevious, null, "a scan after a partial scan must not match an older complete snapshot");
  assert.equal(db.prepare("SELECT 1 FROM items WHERE path = ?").get(staleHiddenPath), undefined, "full reconciliation removes stale descendants after access is restored");
  await invoke({ phase: "start", root });
  await invoke({ phase: "batch", root, items: [{ path: paths.stable, name: "stable.txt", type: "file", size: 5 }] });
  await call("/api/scans", { phase: "start", root, scanId: job.scanId }, job.token);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM staged_items").get().count, 1);
  job.child.emit("exit", 1, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM staged_items").get().count, 0);
  assert.equal(db.prepare("SELECT status FROM scan_runs WHERE scan_id = ?").get(job.scanId).status, "interrupted");

});
