import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const configDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-ai-fallback-"));
test.after(() => fs.rm(configDirectory, { recursive: true, force: true }));
process.env.DISKLENS_CONFIG_DIR = configDirectory;
const { analyzeFileWithAI, analyzeStorageTopWithAI, buildFileInput, buildProviderRequest, buildStorageTargetInput,
  buildStorageTopInput, prepareProviderAnalysis } = await import("../server/src/services/aiService.mjs");
const { getRuntimeAiConfig } = await import("../server/src/services/aiSettings.mjs");

async function runReviewed(analyze, data, build, send) {
  const config = await getRuntimeAiConfig();
  return analyze(data, { config, approved: prepareProviderAnalysis(config, build(data), 5000), send });
}

const providerKeys = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_DEPLOYMENT"];

test("AI file analysis remains usable offline with deterministic local rules", async () => {
  const saved = Object.fromEntries(providerKeys.map((key) => [key, process.env[key]]));
  for (const key of providerKeys) delete process.env[key];
  try {
    const result = await analyzeFileWithAI({
      name: "setup.exe",
      path: "/home/example/Downloads/setup.exe",
      extension: ".exe",
      size: 1024,
      digitalSignature: { status: "NotSigned", markOfWeb: false },
    });
    assert.equal(result.source, "local-rules");
    assert.equal(result.dangerLevel, "medium");
    assert.match(result.summary, /Local rule-based screening/);
    assert.match(result.deletionAdvice, /Do not delete/);
  } finally {
    for (const key of providerKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("a configured but unavailable provider falls back to local rules", async () => {
  const saved = Object.fromEntries(providerKeys.map((key) => [key, process.env[key]]));
  for (const key of providerKeys) delete process.env[key];
  process.env.OPENAI_API_KEY = "test-key-not-real";
  const send = async () => ({
    ok: false,
    status: 401,
    payload: { error: { message: "Invalid API key" } },
  });
  try {
    const result = await runReviewed(analyzeFileWithAI, {
      name: "unknown.exe", path: "/tmp/unknown.exe", extension: ".exe", size: 2048,
      digitalSignature: { status: "NotSigned", markOfWeb: true },
    }, buildFileInput, send);
    assert.equal(result.source, "local-rules");
    assert.ok(result.deletionAdvice.includes("Do not delete"));
  } finally {
    for (const key of providerKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("OpenAI is preferred when both hosted providers are configured", async () => {
  const saved = Object.fromEntries(providerKeys.map((key) => [key, process.env[key]]));
  for (const key of providerKeys) delete process.env[key];
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.ANTHROPIC_API_KEY = "test-anthropic-key";
  let requestedUrl = "";
  let requestBody = "";
  const send = async (url, options) => {
    requestedUrl = String(url);
    requestBody = options.body;
    return {
      ok: true,
      payload: { output_text: JSON.stringify({
        dangerLevel: "low", dangerScore: 15, confidence: 50,
        summary: "Mock provider response", indicators: [], reassuringSignals: [],
        recommendedAction: "review", deletionAdvice: "Verify before deleting.",
      }) },
    };
  };
  try {
    const result = await runReviewed(analyzeFileWithAI, {
      name: "notes.txt", path: "/home/alex/private/notes.txt", extension: ".txt", size: 10,
      contentSample: "never send this document text", hash: { sha256: "private-hash" },
    }, buildFileInput, send);
    assert.match(requestedUrl, /api\.openai\.com\/v1\/responses/);
    assert.equal(result.source, "openai");
    assert.equal(requestBody.includes("/home/alex/private/notes.txt"), false);
    assert.equal(requestBody.includes("never send this document text"), false);
    assert.equal(requestBody.includes("private-hash"), false);
  } finally {
    for (const key of providerKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("hosted storage summaries omit full paths and file names", async () => {
  const saved = Object.fromEntries(providerKeys.map((key) => [key, process.env[key]]));
  for (const key of providerKeys) delete process.env[key];
  process.env.OPENAI_API_KEY = "test-openai-key";
  let requestBody = "";
  const send = async (_url, options) => {
    requestBody = options.body;
    return { ok: true, payload: { output_text: JSON.stringify({ summary: "Mock", suggestions: [] }) } };
  };
  try {
    const result = await runReviewed(analyzeStorageTopWithAI, {
      indexedFileCount: 900,
      entities: {
        programs: [{ key: "program:tool", name: "Example Tool", publisher: "Example Co", size: 100, sizeBasis: "estimated" }],
        files: [{ key: "file:1", id: 1, name: "unique-secret-filename.xlsx", path: "C:\\Users\\alice\\Documents\\unique-secret-filename.xlsx", size: 200, modifiedAt: "2026-01-01" }],
        folders: [{ key: "folder:2", id: 2, name: "Private Folder", path: "C:\\Users\\alice\\Private Folder", size: 500, fileCount: 4, folderCount: 1 }],
      },
    }, buildStorageTopInput, send);
    assert.equal(result.source, "openai");
    assert.equal(requestBody.includes("C:\\\\Users"), false);
    assert.equal(requestBody.includes("unique-secret-filename"), false);
    assert.equal(requestBody.includes("Private Folder"), false);
    assert.equal(requestBody.includes("Example Tool"), true);
  } finally {
    for (const key of providerKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("AI previews contain the exact bounded, minimized advisor messages", () => {
  const top = buildStorageTopInput({
    indexedFileCount: 8,
    entities: {
      programs: [{ key: "program:app", name: "Example App", publisher: "Example", size: 4096 }],
      files: [{ key: "file:1", name: "private-plan.docx", path: "/home/alex/private/private-plan.docx", size: 1234 }],
      folders: [{ key: "folder:1", name: "Secret Folder", path: "/home/alex/Secret Folder", size: 2000 }],
    },
  });
  const topText = JSON.stringify(top.messages);
  assert.equal(topText.includes("private-plan.docx"), false);
  assert.equal(topText.includes("Secret Folder"), false);
  assert.equal(topText.includes("/home/alex"), false);
  assert.equal(topText.includes("Example App"), true);
  assert.equal(top.inputBytes, Buffer.byteLength(JSON.stringify({ messages: top.messages, responseSchema: top.responseSchema })));
  assert.equal(top.estimatedInputTokens, Math.ceil(top.inputBytes / 4));

  const target = buildStorageTargetInput({
    type: "file", name: "private-plan.docx", path: "/home/alex/private/private-plan.docx",
    size: 1234, modifiedAt: "2026-01-01T00:00:00.000Z", extension: ".docx",
  });
  const targetText = JSON.stringify(target.messages);
  assert.equal(targetText.includes("private-plan.docx"), false);
  assert.equal(targetText.includes("/home/alex"), false);
  assert.equal(targetText.includes("docx"), true);
  assert.ok(target.inputBytes <= 32 * 1024);
});

test("Azure OpenAI request body uses v1 endpoint and deployment as model", () => {
  const request = buildProviderRequest({
    provider: "azure-openai", endpoint: "https://resource.openai.azure.com", model: "deployment-name", key: "secret",
  }, [{ role: "user", content: "storage summary" }], null, 600);
  assert.equal(request.url, "https://resource.openai.azure.com/openai/v1/responses");
  assert.equal(request.body.model, "deployment-name");
  assert.equal(request.headers["api-key"], "secret");
  assert.equal(request.body.max_output_tokens, 600);
});
