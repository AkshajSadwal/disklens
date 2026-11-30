"use client";

import { useState } from "react";
import { fetchLocalApi } from "../../lib/api";

export default function LocalDataPanel({ onCleared }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  async function clear() {
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const response = await fetchLocalApi("/api/local-data/clear", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmation: "clear-local-index-and-history" }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not clear the local index.");
      setResult(data);
      setConfirming(false);
      onCleared();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  return (
    <section className="dl-settings-card" aria-labelledby="local-data-title">
      <header className="dl-settings-head">
        <div>
          <h2 id="local-data-title">Local index and history</h2>
          <p>DiskLens keeps indexed file names, paths, sizes, timestamps, and scan and cleanup records in its local SQLite database until you clear them. Access to that database follows your operating system permissions.</p>
        </div>
      </header>
      <div className="dl-settings-form">
        {confirming ? <>
          <p>Clear the index, scan history, stored drive information, and completed cleanup history? Source files, settings, credentials, and cleanup records still needing review are preserved.</p>
          <div className="dl-settings-actions">
            <button type="button" onClick={clear} disabled={busy}>{busy ? "Clearing…" : "Confirm clear"}</button>
            <button type="button" className="subtle" onClick={() => setConfirming(false)} disabled={busy}>Cancel</button>
          </div>
        </> : <div className="dl-settings-actions">
          <button type="button" onClick={() => { setConfirming(true); setResult(null); }}>Clear local index and history</button>
        </div>}
        {result && <div className="dl-settings-message" role="status">
          Cleared {result.indexedItems} indexed items, {result.stagedItems} staged items, {result.scanRuns} scan records,
          {result.driveRecords} stored drive records, and {result.cleanupActions} cleanup records.
          {result.retainedCleanupActions > 0 && ` Kept ${result.retainedCleanupActions} cleanup records for review.`}
          {!result.checkpointComplete && " The SQLite write-ahead log could not be fully checkpointed."}
        </div>}
        {error && <div className="dl-settings-error" role="alert">{error}</div>}
      </div>
    </section>
  );
}
