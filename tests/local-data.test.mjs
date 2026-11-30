import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { createDatabase } from "../server/src/db/database.mjs";
import { registerLocalDataRoutes } from "../server/src/routes/localData.mjs";
import { registerScanRoutes } from "../server/src/routes/scans.mjs";
import { installDiskLensCallerPolicy } from "../server/src/security/localOrigin.mjs";

const require = createRequire(new URL("../server/package.json", import.meta.url));
const Fastify = require("fastify");

test("clearing local data is authenticated, scoped to SQLite and survives reopening", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-local-data-"));
  const source = path.join(directory, "fixture.txt");
  const preferences = path.join(directory, "preferences.json");
  const database = path.join(directory, "index.sqlite");
  await fs.writeFile(source, "synthetic content");
  await fs.writeFile(preferences, '{"fixture":true}');
  let db = createDatabase(database);
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const token = "a".repeat(64);
  installDiskLensCallerPolicy(app, { port: 4000, token });
  db.prepare("INSERT INTO items (scan_id, root, path, name, type, size, created_at, modified_at) VALUES ('run',?,?,?,'file',17,'','')")
    .run(directory, source, "fixture.txt");
  db.prepare("INSERT INTO scan_runs (scan_id, root, status, started_at) VALUES ('run',?,'completed','')").run(directory);
  db.prepare("INSERT INTO staged_items (scan_id, root, path, name, type, size, created_at, modified_at) VALUES ('old',?,?,?,'file',17,'','')")
    .run(directory, source, "fixture.txt");
  db.prepare("INSERT INTO drives (root,total_bytes,free_bytes,used_bytes,updated_at) VALUES (?,100,83,17,'')").run(directory);
  for (const outcome of ["completed", "failed", "pending", "interrupted", "needs-review"]) {
    db.prepare("INSERT INTO cleanup_actions (action_id,path,mode,outcome,created_at) VALUES ('fixture',?,'recycle',?,'')").run(source, outcome);
  }
  let busy = true;
  const invalidated = [];
  registerLocalDataRoutes(app, db, {
    scans: { isBusy: () => busy, clearHistory: () => invalidated.push("scans") },
    deletions: { isBusy: () => false, clearConfirmations: () => invalidated.push("deletions") },
    analysis: { isBusy: () => false, clearPreviews: () => invalidated.push("analysis") },
  });
  const request = (payload, credential = token) => app.inject({
    url: "/api/local-data/clear", method: "POST", headers: { host: "localhost:4000", "x-disklens-token": credential }, payload,
  });
  const confirmation = { confirmation: "clear-local-index-and-history" };
  assert.equal((await request(confirmation, "")).statusCode, 401);
  assert.equal((await request({})).statusCode, 400);
  assert.equal((await request(confirmation)).statusCode, 409);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 1);
  busy = false;
  const reply = await request(confirmation);
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(reply.json(), {
    indexedItems: 1, stagedItems: 1, scanRuns: 1, driveRecords: 1, cleanupActions: 2, retainedCleanupActions: 3, checkpointComplete: true,
  });
  assert.deepEqual(invalidated, ["scans", "deletions", "analysis"]);
  db.close();
  db = createDatabase(database);
  for (const table of ["items", "staged_items", "scan_runs", "drives"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  }
  assert.deepEqual(db.prepare("SELECT outcome FROM cleanup_actions ORDER BY id").pluck().all(),
    ["pending", "interrupted", "needs-review"]);
  assert.equal(await fs.readFile(source, "utf8"), "synthetic content");
  assert.equal(await fs.readFile(preferences, "utf8"), '{"fixture":true}');
});

test("an unavailable scan location returns a stable reason without echoing its path", async (t) => {
  const app = Fastify();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-scan-error-"));
  const db = createDatabase(path.join(directory, "fixture.sqlite"));
  t.after(async () => { await app.close(); db.close(); await fs.rm(directory, { recursive: true, force: true }); });
  registerScanRoutes(app, db);
  const root = path.join(directory, "fixture-private-path-that-does-not-exist");
  const response = await app.inject({ method: "POST", url: "/api/scans/run", payload: { root, addNewRoot: true } });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().code, "SCAN_ROOT_UNAVAILABLE");
  assert.equal(response.body.includes(root), false);
  assert.doesNotMatch(response.body, /fixture-private-path/);
});

test("server dotenv accepts quoted hashes, comments and multiline values while preserving launch overrides", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-dotenv-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, ".env"),
    'export DL_FIXTURE="part#value" # comment\nDL_MULTILINE="one\ntwo"\nDL_OVERRIDE=from_file\n');
  const module = new URL("../server/src/localEnv.mjs", import.meta.url);
  const script = `await import(${JSON.stringify(module.href)}); console.log(JSON.stringify([process.env.DL_FIXTURE,process.env.DL_MULTILINE,process.env.DL_OVERRIDE]))`;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: directory, env: { ...process.env, DL_OVERRIDE: "from_launch" }, encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(stdout), ["part#value", "one\ntwo", "from_launch"]);
});

test("headless Linux picker refuses cleanly when both desktop helpers are absent", async (t) => {
  const app = Fastify();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-picker-"));
  const db = createDatabase(path.join(directory, "fixture.sqlite"));
  t.after(async () => { await app.close(); db.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const attempts = [];
  registerScanRoutes(app, db, { platform: "linux", runPickerCommand: async (command) => {
    attempts.push(command);
    throw Object.assign(new Error("internal fixture executable path"), { code: "ENOENT" });
  } });
  const response = await app.inject({ method: "POST", url: "/api/scans/pick" });
  assert.equal(response.statusCode, 501);
  assert.match(response.json().error, /Install zenity or kdialog/);
  assert.doesNotMatch(response.body, /internal fixture/);
  assert.deepEqual(attempts, ["zenity", "kdialog"]);
});
