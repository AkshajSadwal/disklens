const reviewOutcomes = "'pending', 'interrupted', 'needs-review'";

export function registerLocalDataRoutes(app, db, { scans, deletions, analysis }) {
  const clear = db.transaction(() => ({
    indexedItems: db.prepare("DELETE FROM items").run().changes,
    stagedItems: db.prepare("DELETE FROM staged_items").run().changes,
    scanRuns: db.prepare("DELETE FROM scan_runs").run().changes,
    driveRecords: db.prepare("DELETE FROM drives").run().changes,
    cleanupActions: db.prepare(`DELETE FROM cleanup_actions WHERE outcome NOT IN (${reviewOutcomes})`).run().changes,
    retainedCleanupActions: db.prepare(`SELECT COUNT(*) AS count FROM cleanup_actions WHERE outcome IN (${reviewOutcomes})`).get().count,
  }));

  app.post("/api/local-data/clear", async (request, reply) => {
    if (request.body?.confirmation !== "clear-local-index-and-history") {
      return reply.code(400).send({ code: "CLEAR_CONFIRMATION_REQUIRED", error: "Confirm clearing the local index and completed history." });
    }
    if (scans.isBusy() || deletions.isBusy() || analysis.isBusy()) {
      return reply.code(409).send({ code: "LOCAL_DATA_BUSY", error: "Wait for active scans, cleanup or analysis to finish before clearing local data." });
    }
    let result;
    try {
      // The transaction changes only SQLite. Leave action records that can
      // still be needed to reconcile an interrupted filesystem operation.
      const secureDelete = db.pragma("secure_delete", { simple: true });
      db.pragma("secure_delete = ON");
      try { result = clear(); } finally { db.pragma(`secure_delete = ${secureDelete}`); }
    } catch (error) {
      request.log.warn({ code: error.code }, "Could not clear the local index");
      return reply.code(500).send({ code: "LOCAL_DATA_CLEAR_FAILED", error: "Could not clear the local index and history." });
    }
    scans.clearHistory();
    deletions.clearConfirmations();
    analysis.clearPreviews();
    let checkpointComplete = false;
    const busyTimeout = db.pragma("busy_timeout", { simple: true });
    try {
      db.pragma("busy_timeout = 0");
      checkpointComplete = db.pragma("wal_checkpoint(TRUNCATE)")[0]?.busy === 0;
    } catch {} finally {
      db.pragma(`busy_timeout = ${busyTimeout}`);
    }
    return { ...result, checkpointComplete };
  });
}
