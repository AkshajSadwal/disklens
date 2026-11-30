import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  analyzeFileWithAI,
  analyzeStorageTargetWithAI,
  analyzeStorageTopWithAI,
  buildFileInput,
  prepareProviderAnalysis,
  buildStorageTargetInput,
  buildStorageTopInput,
  collectFileEvidence,
} from "../services/aiService.mjs";
import {
  getStorageTarget,
  getTopStorageSnapshot,
  searchStorageTargets,
} from "../services/storageAdvisor.mjs";
import { getAiSettings, getRuntimeAiConfig, removeAiSettings, saveAiSettings, testAiProvider, unlockAiSettings } from "../services/aiSettings.mjs";
import { pathError, resolveIndexedPath } from "../services/indexedPath.mjs";
import { sendProviderRequest } from "../services/providerTransport.mjs";

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 32;
const fingerprintKey = randomBytes(32);

function configFingerprint(config) {
  return createHmac("sha256", fingerprintKey).update(JSON.stringify([
    config.provider, config.model, config.endpoint, config.maxResponseTokens, config.key,
    config.destinationApproved, config.credentialRequired, config.localFallback, config.requestBudget,
  ])).digest("hex");
}

function analysisStatus(error) {
  return {
    AI_PREVIEW_REQUIRED: 428, AI_PREVIEW_EXPIRED: 410, AI_PREVIEW_SETTINGS_CHANGED: 409,
    AI_NOT_CONFIGURED: 503, AI_INPUT_BUDGET_EXCEEDED: 413, AI_BUDGET_REACHED: 429,
    AI_DESTINATION_BLOCKED: 409, AI_REDIRECT_BLOCKED: 409, AI_CALLER_REQUIRED: 401,
    STALE_INDEX: 409, UNSAFE_PATH: 409, INVALID_AI_SELECTION: 400,
    INVALID_TARGET: 400, TARGET_NOT_FOUND: 404,
  }[error.code] || 500;
}

function previewCaller(request) {
  const token = request.headers?.["x-disklens-token"];
  if (typeof token !== "string" || !token) throw pathError("AI_CALLER_REQUIRED", "Open DiskLens from its launcher.");
  return createHmac("sha256", fingerprintKey).update(JSON.stringify([token, request.headers["x-disklens-session"] || ""])).digest("hex");
}

async function buildTopSnapshot(db, body = {}) {
  const include = body.include ?? {};
  const limit = Math.min(20, Math.max(1, Number(body.limit) || 10));
  if (![include.programs, include.files, include.folders].includes(true)) {
    const error = new Error("Select at least one of programs, files, or folders.");
    error.code = "INVALID_AI_SELECTION";
    throw error;
  }
  const snapshot = await getTopStorageSnapshot(db, {
    limit,
    include: {
      programs: include.programs === true,
      files: include.files === true,
      folders: include.folders === true,
    },
  });
  for (const [type, rows] of Object.entries(snapshot.entities)) {
    for (const [index, row] of rows.entries()) {
      row.key = `${type.slice(0, -1)}:${type === "programs" ? index : row.id}`;
    }
  }
  return snapshot;
}

export function registerAIRoutes(app, db, { send = sendProviderRequest, now = Date.now } = {}) {
  const previews = new Map();
  let activeAnalysis = 0;
  const usingIndex = (handler) => async (request, reply) => {
    activeAnalysis += 1;
    try { return await handler(request, reply); } finally { activeAnalysis -= 1; }
  };


  async function createPreview(request, type, subject, value, prompt, limit) {
    const caller = previewCaller(request);
    const config = await getRuntimeAiConfig();
    const prepared = prepareProviderAnalysis(config, prompt, limit);
    const instant = now();
    for (const [id, entry] of previews) if (entry.expiresAt <= instant) previews.delete(id);
    while (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value);
    const previewId = randomUUID();
    previews.set(previewId, { caller, type, subject, value, prepared, fingerprint: configFingerprint(config), expiresAt: instant + PREVIEW_TTL_MS });
    return {
      previewId, provider: config.provider, model: config.model || "local-rules", destination: prepared.url,
      maxResponseTokens: prepared.maxResponseTokens, inputBytes: prepared.inputBytes,
      estimatedInputTokens: Math.ceil(prepared.inputBytes / 4), expiresInSeconds: PREVIEW_TTL_MS / 1000,
      messages: prompt.messages, responseSchema: prompt.responseSchema, requestBody: JSON.parse(prepared.body),
    };
  }

  async function authorization(request, type, subject = null) {
    const body = request.body || {};
    if (Object.hasOwn(body, "previewId")) {
      const preview = previews.get(body.previewId);
      if (!preview || preview.caller !== previewCaller(request) || preview.type !== type || preview.subject !== subject ||
          preview.expiresAt <= now() || Object.keys(body).length !== 1) {
        throw pathError("AI_PREVIEW_EXPIRED", "Review the exact request again before sending it.");
      }
      // Claim before any await so simultaneous submissions cannot reuse it.
      previews.delete(body.previewId);
      const config = await getRuntimeAiConfig();
      if (preview.fingerprint !== configFingerprint(config)) {
        throw pathError("AI_PREVIEW_SETTINGS_CHANGED", "AI settings changed. Review a new preview before sending.");
      }
      return { approved: preview.prepared, config, send, value: preview.value };
    }
    if (body.localOnly === true || (await getRuntimeAiConfig()).provider === "local-rules") {
      return { config: { provider: "local-rules" } };
    }
    throw pathError("AI_PREVIEW_REQUIRED", "Review the hosted request before sending it.");
  }

  app.get("/api/ai/status", async () => {
    const settings = await getAiSettings();
    return { ...settings, configured: settings.provider !== "local-rules", mode: settings.provider === "local-rules" ? "offline" : "hosted" };
  });

  app.get("/api/ai/settings", async () => getAiSettings());

  app.put("/api/ai/settings", async (request, reply) => {
    try {
      return await saveAiSettings(request.body || {});
    } catch (error) {
      const status = error.code === "CREDENTIAL_STORE_UNAVAILABLE" ? 503 : 400;
      return reply.code(status).send({ code: error.code || "AI_SETTINGS_ERROR", error: error.message || "Could not save AI settings." });
    }
  });

  app.post("/api/ai/settings/unlock", async (request, reply) => {
    try {
      return await unlockAiSettings(request.body?.passphrase);
    } catch (error) {
      return reply.code(400).send({ code: error.code || "LOCAL_SECRET_UNLOCK_FAILED", error: error.message || "Could not unlock the local credential." });
    }
  });

  app.delete("/api/ai/settings", async () => removeAiSettings());

  app.post("/api/ai/settings/test", async (request, reply) => {
    try {
      return await testAiProvider(request.body || {}, send);
    } catch (error) {
      return reply.code(error.status || (error.code === "CREDENTIAL_STORE_UNAVAILABLE" ? 503 : 400))
        .send({ code: error.code, error: error.message || "Provider connection failed." });
    }
  });

  app.post("/api/ai/file/:id/preview", usingIndex(async (request, reply) => {
    try {
      const id = Number(request.params.id);
      if (!Number.isInteger(id)) return reply.code(400).send({ error: "Invalid id" });
      const item = db.prepare(`
        SELECT id, root, path, name, type, size,
               created_at AS createdAt,
               modified_at AS modifiedAt, access_status AS accessStatus, file_identity AS fileIdentity
        FROM items WHERE id = ?
      `).get(id);
      if (!item) return reply.code(404).send({ error: "Item not found" });
      if (item.type !== "file") return reply.code(400).send({ error: "AI file analysis requires a file." });
      const evidence = await collectFileEvidence(item);
      const prompt = buildFileInput(evidence);
      return await createPreview(request, "file", id, { item, evidence }, prompt, 5000);
    } catch (error) {
      request.log.error(error);
      return reply.code(analysisStatus(error)).send({ code: error.code, error: error.message || "Could not prepare AI input preview." });
    }
  }));

  app.post("/api/ai/file/:id", usingIndex(async (request, reply) => {
    try {
      const id = Number(request.params.id);
      if (!Number.isInteger(id)) {
        return reply.code(400).send({ error: "Invalid id" });
      }

      const access = await authorization(request, "file", id);
      const indexedItem = db.prepare(`
        SELECT id, root, path, name, type, size,
               created_at AS createdAt,
               modified_at AS modifiedAt, access_status AS accessStatus, file_identity AS fileIdentity
        FROM items
        WHERE id = ?
      `).get(id);

      if (!indexedItem) return reply.code(404).send({ error: "Item not found" });
      if (indexedItem.type !== "file") {
        return reply.code(400).send({ error: "AI file analysis requires a file." });
      }

      const { item, evidence } = access.value || { item: indexedItem, evidence: await collectFileEvidence(indexedItem) };
      if (item.id !== indexedItem.id || item.path !== indexedItem.path || item.fileIdentity !== indexedItem.fileIdentity) {
        throw pathError("STALE_INDEX", "The preview no longer matches this indexed file.");
      }
      if (access.value) await resolveIndexedPath(indexedItem);
      const analysis = await analyzeFileWithAI(evidence, access);

      return { item, evidence, analysis };
    } catch (error) {
      request.log.error(error);
      return reply.code(analysisStatus(error)).send({
        code: error.code,
        error: error.message || "AI file analysis failed.",
      });
    }
  }));

  // Returns only the small, deterministic set of candidates that can be sent
  // to Azure OpenAI. This endpoint does not call AI.
  app.get("/api/ai/storage/search", async (request, reply) => {
    try {
      const type = String(request.query?.type || "").trim();
      const query = String(request.query?.q || "").trim();

      if (!["file", "folder"].includes(type)) {
        return reply.code(400).send({ error: "type must be file or folder" });
      }

      if (!query) return { items: [] };

      const items = await searchStorageTargets(db, {
        type,
        query,
        limit: 12,
      });

      return { items };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({
        error: error.message || "Storage search failed.",
      });
    }
  });

  app.post("/api/ai/storage/top/preview", usingIndex(async (request, reply) => {
    try {
      const snapshot = await buildTopSnapshot(db, request.body ?? {});
      const prompt = buildStorageTopInput(snapshot);
      return await createPreview(request, "top", null, snapshot, prompt, 6500);
    } catch (error) {
      request.log.error(error);
      return reply.code(analysisStatus(error)).send({ code: error.code, error: error.message || "Could not prepare AI input preview." });
    }
  }));

  app.post("/api/ai/storage/target/preview", usingIndex(async (request, reply) => {
    try {
      const target = await getStorageTarget(db, request.body ?? {});
      const prompt = buildStorageTargetInput(target);
      return await createPreview(request, "target", null, target, prompt, 5000);
    } catch (error) {
      request.log.error(error);
      return reply.code(analysisStatus(error)).send({ code: error.code, error: error.message || "Could not prepare AI input preview." });
    }
  }));

  // Mode 1: preview is generated without contacting a provider. The user then
  // submits the same server-held snapshot using its short-lived preview ID.
  app.post("/api/ai/storage/top", usingIndex(async (request, reply) => {
    try {
      const access = await authorization(request, "top");
      const snapshot = access.value ?? await buildTopSnapshot(db, request.body ?? {});
      const analysis = await analyzeStorageTopWithAI(snapshot, access);
      return { snapshot, analysis };
    } catch (error) {
      request.log.error(error);
      return reply.code(analysisStatus(error)).send({
        code: error.code,
        error: error.message || "AI storage analysis failed.",
      });
    }
  }));

  // Mode 2: analyze exactly one selected program/file/folder.
  app.post("/api/ai/storage/target", usingIndex(async (request, reply) => {
    try {
      const access = await authorization(request, "target");
      const target = access.value ?? await getStorageTarget(db, request.body ?? {});
      const analysis = await analyzeStorageTargetWithAI(target, access);
      return { target, analysis };
    } catch (error) {
      request.log.error(error);
      return reply.code(analysisStatus(error)).send({
        code: error.code,
        error: error.message || "AI storage target analysis failed.",
      });
    }
  }));
  return { isBusy: () => activeAnalysis > 0, clearPreviews: () => previews.clear() };
}
