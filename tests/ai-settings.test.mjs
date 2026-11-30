import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";

test("AI settings persist metadata without returning secret fields", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-ai-settings-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const original = process.env.DISKLENS_CONFIG_DIR;
  process.env.DISKLENS_CONFIG_DIR = directory;
  const { getAiSettings, saveAiSettings } = await import(`../server/src/services/aiSettings.mjs?settings-test=${Date.now()}`);
  try {
    const saved = await saveAiSettings({ provider: "local-rules", localFallback: true, maxResponseTokens: 1200, requestBudget: 12 });
    assert.equal(saved.provider, "local-rules");
    assert.equal(saved.maxResponseTokens, 1200);
    const loaded = await getAiSettings();
    assert.equal(loaded.provider, "local-rules");
    assert.equal(loaded.keyConfigured, false);
    assert.equal(Object.hasOwn(loaded, "apiKey"), false);
    const raw = await fs.readFile(path.join(directory, "ai-settings.json"), "utf8");
    assert.equal(raw.toLowerCase().includes("apiKey".toLowerCase()), false);
  } finally {
    if (original === undefined) delete process.env.DISKLENS_CONFIG_DIR;
    else process.env.DISKLENS_CONFIG_DIR = original;
  }
});

test("provider endpoints require HTTPS except for loopback gateways", async () => {
  const { validateProviderEndpoint } = await import("../server/src/services/aiSettings.mjs");
  assert.equal(validateProviderEndpoint("https://ai.example/v1/"), "https://ai.example/v1");
  assert.equal(validateProviderEndpoint("http://localhost:11434/v1"), "http://localhost:11434/v1");
  assert.throws(() => validateProviderEndpoint("http://ai.example/v1"), /HTTPS/);
  assert.throws(() => validateProviderEndpoint("file:///etc/passwd"), /HTTPS/);
  assert.throws(() => validateProviderEndpoint("https://user:secret@ai.example/v1"), /cannot contain credentials/);
});

test("macOS Keychain save keeps provider keys out of process arguments", async () => {
  const { macKeychainSaveRequest } = await import("../server/src/services/aiSettings.mjs");
  const secret = "provider-key with spaces";
  const request = macKeychainSaveRequest(secret);
  assert.deepEqual(request.args, ["-i"]);
  assert.equal(request.input.includes(secret), false);
  assert.ok(request.input.includes(Buffer.from(secret, "utf8").toString("hex")));
  assert.match(request.input, /^add-generic-password -U -a DiskLens -s "DiskLens AI Provider" -X [0-9a-f]+\n$/);
  assert.throws(() => macKeychainSaveRequest("x".repeat(3000)), /too long/);
});

test("daily provider request budget is enforced before a hosted call", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-ai-budget-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const original = process.env.DISKLENS_CONFIG_DIR;
  process.env.DISKLENS_CONFIG_DIR = directory;
  const settings = await import(`../server/src/services/aiSettings.mjs?budget-test=${Date.now()}`);
  try {
    await settings.saveAiSettings({ provider: "compatible", model: "mock", endpoint: "http://localhost:11434/v1", trustEndpoint: true, requestBudget: 1 });
    await settings.consumeAiRequest();
    await assert.rejects(settings.consumeAiRequest(), { code: "AI_BUDGET_REACHED" });
  } finally {
    if (original === undefined) delete process.env.DISKLENS_CONFIG_DIR;
    else process.env.DISKLENS_CONFIG_DIR = original;
  }
});

test("local credential fallback encrypts keys and requires a fresh unlock after restart", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-ai-local-key-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const envNames = ["DISKLENS_CONFIG_DIR", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT"];
  const originalEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  process.env.DISKLENS_CONFIG_DIR = directory;
  for (const name of envNames.slice(1)) delete process.env[name];
  const first = await import(`../server/src/services/aiSettings.mjs?local-key-save=${Date.now()}`);
  try {
    const saved = await first.saveAiSettings({
      provider: "openai", model: "gpt-4.1-mini", apiKey: "test-provider-secret",
      localEncryptionPassphrase: "a long local passphrase",
    });
    assert.equal(saved.credentialStorage, "encrypted-local");
    assert.equal(saved.keyUnlocked, true);
    assert.equal(Object.hasOwn(saved, "apiKey"), false);
    assert.equal((await first.getRuntimeAiConfig()).key, "test-provider-secret");
    const credentialPath = path.join(directory, "ai-key.local.enc");
    const encrypted = await fs.readFile(credentialPath, "utf8");
    assert.equal(encrypted.includes("test-provider-secret"), false);
    assert.equal(encrypted.includes("a long local passphrase"), false);
    if (process.platform !== "win32") assert.equal((await fs.stat(credentialPath)).mode & 0o777, 0o600);

    const restarted = await import(`../server/src/services/aiSettings.mjs?local-key-restart=${Date.now()}`);
    const locked = await restarted.getAiSettings();
    assert.equal(locked.credentialStorage, "encrypted-local");
    assert.equal(locked.keyUnlocked, false);
    assert.equal((await restarted.getRuntimeAiConfig()).key || "", "");
    await assert.rejects(restarted.unlockAiSettings("incorrect passphrase"), { code: "LOCAL_SECRET_UNLOCK_FAILED" });
    assert.deepEqual(await restarted.unlockAiSettings("a long local passphrase"), { ok: true, keyUnlocked: true });
    assert.equal((await restarted.getRuntimeAiConfig()).key, "test-provider-secret");
    await restarted.removeAiSettings();
    await assert.rejects(fs.access(credentialPath));
  } finally {
    for (const name of envNames) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  }
});

test("Windows DPAPI credential storage round-trips without writing plaintext", { skip: process.platform !== "win32" }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-ai-dpapi-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const envNames = ["DISKLENS_CONFIG_DIR", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT"];
  const originalEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  process.env.DISKLENS_CONFIG_DIR = directory;
  for (const name of envNames.slice(1)) delete process.env[name];
  const settings = await import(`../server/src/services/aiSettings.mjs?dpapi-test=${Date.now()}`);
  try {
    const saved = await settings.saveAiSettings({ provider: "openai", model: "gpt-4.1-mini", apiKey: "temporary-dpapi-test-key" }).catch((error) => {
      throw new Error(`DPAPI failed: ${error.cause?.message || error.message}`, { cause: error });
    });
    assert.equal(saved.credentialStorage, "os");
    assert.equal((await settings.getRuntimeAiConfig()).key, "temporary-dpapi-test-key");
    const dpapiPath = path.join(directory, "ai-key.dpapi");
    const ciphertext = await fs.readFile(dpapiPath, "utf8");
    assert.equal(ciphertext.includes("temporary-dpapi-test-key"), false);
    assert.ok(ciphertext.startsWith("01000000"), "DPAPI output retains the format used by the previous SecureString implementation");
    assert.equal((await settings.getRuntimeAiConfig()).key, "temporary-dpapi-test-key", "existing DPAPI blobs remain readable");
    await settings.removeAiSettings();
    await assert.rejects(fs.access(dpapiPath));
  } finally {
    for (const name of envNames) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  }
});

test("connection tests request only model lists and send provider-specific credentials", async () => {
  const { testAiProvider } = await import("../server/src/services/aiSettings.mjs");
  let seen;
  const send = async (url, options) => {
    seen = { url, options };
    return { ok: true, status: 200 };
  };
  const openai = await testAiProvider({ provider: "openai", apiKey: "mock-key" }, send);
  assert.equal(openai.ok, true);
  assert.equal(seen.url, "https://api.openai.com/v1/models");
  assert.equal(seen.options.method, undefined);
  assert.equal(seen.options.headers.authorization, "Bearer mock-key");
  assert.equal(seen.options.body, undefined);
  assert.equal(seen.options.readBody, false);

  const azure = await testAiProvider({
    provider: "azure-openai", endpoint: "https://example-resource.openai.azure.com",
    model: "disklens-deployment", apiKey: "mock-azure-key",
  }, send);
  assert.equal(azure.ok, true);
  assert.equal(seen.url, "https://example-resource.openai.azure.com/openai/v1/models");
  assert.equal(seen.options.headers["api-key"], "mock-azure-key");
  assert.equal(seen.options.body, undefined);
});

test("saved and environment credentials cannot cross provider destination scopes", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-key-scope-"));
  const originalConfig = process.env.DISKLENS_CONFIG_DIR;
  const originalKey = process.env.OPENAI_API_KEY;
  process.env.DISKLENS_CONFIG_DIR = directory;
  process.env.OPENAI_API_KEY = "environment-fake-key";
  t.after(async () => {
    if (originalConfig === undefined) delete process.env.DISKLENS_CONFIG_DIR;
    else process.env.DISKLENS_CONFIG_DIR = originalConfig;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const settings = await import(`../server/src/services/aiSettings.mjs?scope=${Date.now()}`);
  const configuration = { provider: "openai", model: "mock", endpoint: "https://gateway.example/v1" };
  const withSecret = { ...configuration, trustEndpoint: true, apiKey: "bound-fake-key",
    localEncryptionPassphrase: "fixture passphrase" };
  const calls = [];
  const send = async (url, options) => { calls.push({ url, ...options }); return { ok: true, status: 200 }; };
  await assert.rejects(settings.saveAiSettings({ ...withSecret, trustEndpoint: false }), /trust this exact/);
  await settings.saveAiSettings(withSecret);
  assert.equal((await settings.getRuntimeAiConfig()).key, "bound-fake-key");
  await settings.testAiProvider({ ...configuration, endpoint: `${configuration.endpoint}/` }, send);
  assert.equal(calls.at(-1).headers.authorization, "Bearer bound-fake-key");

  const moved = { ...configuration, endpoint: "https://gateway.example/other", trustEndpoint: true };
  await assert.rejects(settings.testAiProvider(moved, send), /API key for this exact/);
  await assert.rejects(settings.saveAiSettings(moved), /API key for this exact/);
  await assert.rejects(settings.testAiProvider({ ...moved, endpoint: "https://other.example/v1" }, send), /API key for this exact/);
  assert.equal(calls.length, 1);
  await settings.testAiProvider({ ...moved, apiKey: "different-fake-key" }, send);
  assert.equal(calls.at(-1).url, "https://gateway.example/other/models");
  assert.equal(calls.at(-1).headers.authorization, "Bearer different-fake-key");

  // Old metadata did not establish which endpoint originally received the key.
  const settingsFile = path.join(directory, "ai-settings.json");
  const legacy = JSON.parse(await fs.readFile(settingsFile, "utf8"));
  delete legacy.credentialBinding;
  await fs.writeFile(settingsFile, JSON.stringify(legacy));
  assert.equal((await settings.getAiSettings()).credentialNeedsReview, true);
  assert.equal((await settings.getRuntimeAiConfig()).key, "");
  await assert.rejects(settings.testAiProvider(configuration, send), /API key for this exact/);
  assert.equal(calls.length, 2);
  await settings.saveAiSettings({ ...withSecret, ...moved, apiKey: "new-scoped-key" });
  assert.equal((await settings.getRuntimeAiConfig()).key, "new-scoped-key");
  await settings.testAiProvider(moved, send);
  assert.equal(calls.at(-1).headers.authorization, "Bearer new-scoped-key");
  await assert.rejects(settings.testAiProvider({ ...configuration, trustEndpoint: true }, send), /API key for this exact/);
  assert.equal(calls.length, 3);
});

test("provider transport pins checked addresses, blocks private DNS, and never follows redirects", async () => {
  const { sendProviderRequest } = await import("../server/src/services/providerTransport.mjs");
  const requests = [];
  const responseCode = { value: 307 };
  const connect = (url, options, callback) => {
    const request = new EventEmitter();
    request.end = (body) => {
      options.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.ifError(error);
        requests.push({ url: url.href, options, addresses, body });
        const response = Object.assign(new EventEmitter(), { statusCode: responseCode.value,
          headers: { location: "http://127.0.0.1:7777" }, destroy() {} });
        callback(response);
        if (responseCode.value === 200) {
          response.emit("data", Buffer.from('{"ok":true}'));
          response.emit("end");
        }
      });
    };
    return request;
  };
  const input = { method: "POST", headers: { authorization: "Bearer synthetic" }, body: '{"fixture":true}' };
  const external = { address: "8.8.8.8", family: 4 };
  const privateAddress = { address: "10.0.0.42", family: 4 };
  const deps = { connect, resolve: async () => [external, privateAddress] };
  await assert.rejects(sendProviderRequest("https://gateway.example/v1", input, deps), { code: "AI_DESTINATION_BLOCKED" });
  await assert.rejects(sendProviderRequest("https://[::ffff:127.0.0.1]/v1", input, deps), { code: "AI_DESTINATION_BLOCKED" });
  await assert.rejects(sendProviderRequest("http://localhost:1234/v1", input, deps), { code: "AI_DESTINATION_BLOCKED" });
  assert.equal(requests.length, 0);

  let lookedUp = 0;
  await assert.rejects(sendProviderRequest("https://gateway.example/v1", input, { connect, resolve: async () => {
    lookedUp += 1;
    return [external];
  } }), { code: "AI_REDIRECT_BLOCKED" });
  assert.equal(lookedUp, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].addresses, [external]);
  assert.equal(requests[0].options.rejectUnauthorized, true);
  assert.equal(requests[0].options.agent, false);
  assert.equal(requests[0].body, input.body);

  responseCode.value = 200;
  const local = { address: "127.0.0.1", family: 4 };
  const response = await sendProviderRequest("http://localhost:1234/v1", input, { connect, resolve: async () => [local] });
  assert.deepEqual(response.payload, { ok: true });
  assert.deepEqual(requests[1].addresses, [local]);
});

test("real loopback transport stops on a mock provider redirect", async (t) => {
  const { sendProviderRequest } = await import("../server/src/services/providerTransport.mjs");
  const received = [];
  const mock = createServer((request, response) => {
    received.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(307, { location: "/should-not-be-called" }).end();
  });
  await new Promise((resolve, reject) => {
    mock.once("error", reject);
    mock.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => mock.close(resolve)));
  await assert.rejects(sendProviderRequest(`http://127.0.0.1:${mock.address().port}/models`, {
    headers: { authorization: "Bearer synthetic" }, signal: AbortSignal.timeout(3000),
  }), { code: "AI_REDIRECT_BLOCKED" });
  assert.deepEqual(received, [{ url: "/models", authorization: "Bearer synthetic" }]);
});
