import "./localEnv.mjs";
import Fastify from "fastify";

import { createDatabase } from "./db/database.mjs";
import { registerHealthRoutes } from "./routes/health.mjs";
import { registerScanRoutes } from "./routes/scans.mjs";
import { registerItemRoutes } from "./routes/items.mjs";
import { registerRootRoutes } from "./routes/roots.mjs";
import { registerStorageRoutes } from "./routes/storage.mjs";
import { registerFolderRoutes } from "./routes/folders.mjs";
import { registerExplorerRoutes } from "./routes/explorer.mjs";
import { registerDeleteRoutes } from "./routes/delete.mjs";
import { registerProgramRoutes } from "./routes/programs.mjs";
import { registerAIRoutes } from "./routes/ai.mjs";
import { registerDriveRoutes } from "./routes/drives.mjs";
import { registerCleanupRoutes } from "./routes/cleanup.mjs";
import { registerAppRoutes } from "./routes/app.mjs";
import { registerLocalDataRoutes } from "./routes/localData.mjs";
import { installDiskLensCallerPolicy, installDiskLensOriginPolicy } from "./security/localOrigin.mjs";
import { requireSupportedNodeRuntime } from "../../shared/nodeRuntime.mjs";

requireSupportedNodeRuntime("DiskLens server");

const portValue = Number(process.env.DISKLENS_PORT || 4000);
const port = Number.isInteger(portValue) && portValue > 0 && portValue <= 65535 ? portValue : 4000;
const dbPath = process.env.DISKLENS_DB_PATH || "disklens.db";
const token = process.env.DISKLENS_API_TOKEN;
if (!/^[a-f0-9]{64}$/.test(token || "")) {
  throw new Error("Start DiskLens with its launcher or configure DISKLENS_API_TOKEN for direct development.");
}
const app = Fastify({
  logger: { level: process.env.DISKLENS_LOG_LEVEL || "info" },
  bodyLimit: 5 * 1024 * 1024,
  requestTimeout: 30_000,
});

installDiskLensCallerPolicy(app, { port, token });
await installDiskLensOriginPolicy(app);

const db = createDatabase(dbPath);
registerHealthRoutes(app);
const scans = registerScanRoutes(app, db, { port });
registerItemRoutes(app, db);
registerRootRoutes(app, db);
registerDriveRoutes(app, db);
registerStorageRoutes(app, db);
registerFolderRoutes(app, db);
registerExplorerRoutes(app, db);
const deletions = registerDeleteRoutes(app, db);
registerProgramRoutes(app, db);
const analysis = registerAIRoutes(app, db);
registerCleanupRoutes(app, db);
registerAppRoutes(app);
registerLocalDataRoutes(app, db, { scans, deletions, analysis });

app.addHook("onClose", async () => {
  try { db.close(); } catch {}
});

try {
  await app.listen({ host: "127.0.0.1", port });
  app.log.info(`DiskLens API listening on http://127.0.0.1:${port}`);
} catch (error) {
  app.log.error(error, "Could not start DiskLens API");
  process.exitCode = 1;
  try { db.close(); } catch {}
}

async function closeServer(signal) {
  app.log.info({ signal }, "Shutting down DiskLens API");
  try { await app.close(); } catch (error) { app.log.error(error); }
}
process.once("SIGINT", () => closeServer("SIGINT").finally(() => process.exit(130)));
process.once("SIGTERM", () => closeServer("SIGTERM").finally(() => process.exit(0)));
