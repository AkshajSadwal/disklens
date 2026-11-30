import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../server/src/db/database.mjs";

test("advisor preview is sanitized, has no provider call, and sends its one-use snapshot", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-ai-preview-"));
  const previous = {
    config: process.env.DISKLENS_CONFIG_DIR,
    openai: process.env.OPENAI_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY,
    azure: process.env.AZURE_OPENAI_API_KEY,
  };
  process.env.DISKLENS_CONFIG_DIR = path.join(directory, "config");
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.AZURE_OPENAI_API_KEY;

  const { registerAIRoutes } = await import("../server/src/routes/ai.mjs");
  const db = createDatabase(path.join(directory, "fixture.db"));
  const root = path.join(directory, "root");
  await fs.mkdir(root, { recursive: true });
  const oldName = "private-file-name.txt";
  const filePath = path.join(root, oldName);
  await fs.writeFile(filePath, "private file content that must not appear in the hosted preview");
  const metadata = await fs.lstat(filePath, { bigint: true });
  const insert = db.prepare("INSERT INTO items (scan_id, root, path, name, type, size, created_at, modified_at, file_identity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("fixture", root, filePath, oldName, "file", Number(metadata.size), metadata.birthtime.toISOString(), metadata.mtime.toISOString(), `${metadata.dev}:${metadata.ino}`);

  const routes = new Map();
  const calls = [];
  let clock = Date.now();
  const app = {
    get: (route, handler) => routes.set(`GET ${route}`, handler),
    post: (route, handler) => routes.set(`POST ${route}`, handler),
    put: (route, handler) => routes.set(`PUT ${route}`, handler),
    delete: (route, handler) => routes.set(`DELETE ${route}`, handler),
  };
  registerAIRoutes(app, db, { now: () => clock, send: async (url, options) => {
    calls.push({ url, ...options });
    return { ok: true, status: 200, payload: { output_text: '{"summary":"fixture analysis"}' } };
  } });
  const invoke = async (route, body = {}, method = "POST", caller = "fixture-session") => {
    const fileMatch = /^\/api\/ai\/file\/(\d+)(\/preview)?$/.exec(route);
    const routeTemplate = fileMatch ? `/api/ai/file/:id${fileMatch[2] || ""}` : route;
    const reply = { statusCode: 200, code(value) { this.statusCode = value; return this; }, send(value) { this.payload = value; return value; } };
    const payload = await routes.get(`${method} ${routeTemplate}`)({ body, headers: {
      "x-disklens-token": "fixture-api", "x-disklens-session": caller,
    }, params: fileMatch ? { id: fileMatch[1] } : {}, query: {}, log: { error() {}, warn() {} } }, reply);
    return { statusCode: reply.statusCode, body: reply.payload || payload };
  };

  t.after(async () => {
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries({
      DISKLENS_CONFIG_DIR: previous.config,
      OPENAI_API_KEY: previous.openai,
      ANTHROPIC_API_KEY: previous.anthropic,
      AZURE_OPENAI_API_KEY: previous.azure,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const preview = await invoke("/api/ai/storage/top/preview", { include: { programs: false, files: true, folders: false }, limit: 5 });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.provider, "local-rules");
  assert.equal(JSON.stringify(preview.body.messages).includes(oldName), false);
  assert.equal(JSON.stringify(preview.body.messages).includes(root), false);
  assert.equal(preview.body.inputBytes > 0, true);
  assert.equal(preview.body.estimatedInputTokens, Math.ceil(preview.body.inputBytes / 4));

  db.prepare("UPDATE items SET name = ?, path = ? WHERE id = 1").run("changed-after-preview.txt", path.join(root, "changed-after-preview.txt"));
  const result = await invoke("/api/ai/storage/top", { previewId: preview.body.previewId });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.snapshot.entities.files[0].name, oldName);
  assert.equal(result.body.analysis.source, "local-rules");

  const reused = await invoke("/api/ai/storage/top", { previewId: preview.body.previewId });
  assert.equal(reused.statusCode, 410);

  db.prepare("UPDATE items SET name = ?, path = ? WHERE id = 1").run(oldName, filePath);
  const outside = path.join(directory, "outside.txt");
  await fs.writeFile(outside, "out of scope");
  db.prepare("UPDATE items SET path = ? WHERE id = 1").run(outside);
  assert.equal((await invoke("/api/ai/file/1/preview")).statusCode, 409);
  db.prepare("UPDATE items SET path = ? WHERE id = 1").run(filePath);
  const filePreview = await invoke(`/api/ai/file/1/preview`);
  assert.equal(filePreview.statusCode, 200);
  const promptText = JSON.stringify({ messages: filePreview.body.messages, responseSchema: filePreview.body.responseSchema });
  assert.equal(promptText.includes(oldName), false);
  assert.equal(promptText.includes(directory), false);
  assert.equal(promptText.includes("private file content"), false);
  const fileAnalysis = await invoke("/api/ai/file/1", { previewId: filePreview.body.previewId });
  assert.equal(fileAnalysis.statusCode, 200);
  assert.equal(fileAnalysis.body.analysis.source, "local-rules");

  const stalePreview = await invoke("/api/ai/storage/top/preview", { include: { programs: false, files: true, folders: false }, limit: 5 });
  assert.equal(stalePreview.statusCode, 200);
  const changedSettings = await invoke("/api/ai/settings", { provider: "local-rules", maxResponseTokens: 900 }, "PUT");
  assert.equal(changedSettings.statusCode, 200);
  const staleSend = await invoke("/api/ai/storage/top", { previewId: stalePreview.body.previewId });
  assert.equal(staleSend.statusCode, 409);
  assert.equal(calls.length, 0);

  process.env.OPENAI_API_KEY = "preview-fake-key";
  await invoke("/api/ai/settings", {}, "DELETE");
  const selections = [
    ["/api/ai/file/1", {}],
    ["/api/ai/storage/top", { include: { files: true } }],
    ["/api/ai/storage/target", { type: "file", id: 1 }],
  ];
  for (const [route, selection] of selections) {
    assert.equal((await invoke(route, selection)).statusCode, 428);
    const before = calls.length;
    const review = await invoke(`${route}/preview`, selection);
    assert.equal(review.statusCode, 200, JSON.stringify(review.body));
    assert.equal(review.body.destination, "https://api.openai.com/v1/responses");
    assert.equal(calls.length, before);
    const body = { previewId: review.body.previewId };
    assert.equal((await invoke(route, body, "POST", "other-session")).statusCode, 410);
    assert.equal((await invoke(route, { ...body, localOnly: true })).statusCode, 410);
    const wrongMode = route === "/api/ai/file/1" ? "/api/ai/file/2" : "/api/ai/file/1";
    assert.equal((await invoke(wrongMode, body)).statusCode, 410);
    assert.equal(calls.length, before);
    const submissions = await Promise.all([invoke(route, body), invoke(route, body)]);
    assert.deepEqual(submissions.map(({ statusCode }) => statusCode).sort(), [200, 410]);
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).url, review.body.destination);
    assert.equal(calls.at(-1).body, JSON.stringify(review.body.requestBody));
    assert.equal(Buffer.byteLength(calls.at(-1).body), review.body.inputBytes);
    assert.equal(calls.at(-1).headers.authorization, "Bearer preview-fake-key");
    if (route.endsWith("/top")) {
      const { entities } = submissions.find((result) => result.statusCode === 200).body.snapshot;
      assert.equal(entities.files.length, 1);
      assert.deepEqual(entities.programs, []);
      assert.deepEqual(entities.folders, []);
    }
  }

  const [targetRoute, targetSelection] = selections[2];
  const expired = await invoke(`${targetRoute}/preview`, targetSelection);
  clock += 5 * 60_000;
  assert.equal((await invoke(targetRoute, { previewId: expired.body.previewId })).statusCode, 410);
  const beforeRotation = await invoke(`${targetRoute}/preview`, targetSelection);
  process.env.OPENAI_API_KEY = "rotated-fake-key";
  assert.equal((await invoke(targetRoute, { previewId: beforeRotation.body.previewId })).statusCode, 409);
  const beforeEndpoint = await invoke(`${targetRoute}/preview`, targetSelection);
  const saved = await invoke("/api/ai/settings", {
    provider: "compatible", model: "mock", endpoint: "https://gateway.example/v1", trustEndpoint: true,
  }, "PUT");
  assert.equal(saved.statusCode, 200);
  assert.equal((await invoke(targetRoute, { previewId: beforeEndpoint.body.previewId })).statusCode, 409);
  const offline = await invoke(targetRoute, { ...targetSelection, localOnly: true });
  assert.equal(offline.body.analysis.source, "local-rules");
  assert.equal(calls.length, 3);
});
