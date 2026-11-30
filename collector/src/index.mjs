import path from "node:path";

import { SERVER } from "./config.mjs";
import { getDriveMetadata } from "./driveMetadata.mjs";
import { scanRoot } from "./scanner.mjs";
import { uploadDriveMetadata } from "./uploader.mjs";
import { bindCancellationInput } from "./control.mjs";
import { requestManagedScan } from "./managedScan.mjs";
import { requireSupportedNodeRuntime } from "../../shared/nodeRuntime.mjs";

requireSupportedNodeRuntime("DiskLens collector");

const roots = process.argv.slice(2).map((value) => value.trim()).filter(Boolean);
if (roots.length === 0) {
  console.error('Usage: node src/index.mjs "C:\\Users\\YourName\\Downloads" ["D:\\"]');
  process.exit(1);
}

const controller = new AbortController();
if (!process.env.DISKLENS_COLLECTOR_TOKEN) {
  process.once("SIGINT", () => controller.abort());
  try {
    await requestManagedScan({ server: SERVER, token: process.env.DISKLENS_API_TOKEN, roots: roots.map((root) => path.resolve(root)),
      signal: controller.signal, onProgress: (scan) => {
        if (scan.status === "completed") console.log(`Indexed ${scan.itemCount} entries in ${scan.root}.`);
      } });
  } catch (error) {
    console.error(error.message);
    process.exitCode = controller.signal.aborted ? 130 : 1;
  }
  process.exit(process.exitCode || 0);
}
const scanIds = JSON.parse(process.env.DISKLENS_COLLECTOR_SCAN_IDS || "[]");
if (scanIds.length !== roots.length) throw new Error("Invalid collector job.");
let interrupted = false;
function requestCancellation() {
  if (interrupted) return;
  interrupted = true;
  controller.abort();
  const message = "\nCancellation requested; preserving the last completed index...\n";
  if (process.stdout.isTTY) process.stdout.write(message);
  else console.log(message.trim());
}

// The server controls the collector through stdin. This works consistently on
// Windows, where child-process SIGINT delivery is not reliable.
const cancellationChannel = bindCancellationInput(process.stdin, controller, () => {
  interrupted = true;
  const message = "\nCancellation requested; preserving the last completed index...\n";
  if (process.stdout.isTTY) process.stdout.write(message);
  else console.log(message.trim());
});
process.once("SIGINT", requestCancellation);
process.once("SIGTERM", requestCancellation);
process.once("SIGBREAK", requestCancellation);

function formatDuration(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const remainder = value % 60;
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

const stats = {
  totalItems: 0,
  uploadedItems: 0,
  skippedItems: 0,
  privacyExcludedItems: 0,
  onEstimate({ root, directories, counted }) {
    if (process.stdout.isTTY) {
      process.stdout.write(`\rEstimating ${root}: ${counted.toLocaleString()} entries discovered in ${directories.toLocaleString()} folders`);
    }
  },
  onProgress({ root, scanned, total, uploaded, skipped, elapsedMs }) {
    if (!process.stdout.isTTY) return;
    const percent = total > 0 ? Math.min(100, (scanned / total) * 100) : 100;
    const width = 24;
    const filled = Math.round((percent / 100) * width);
    const bar = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
    const rate = elapsedMs > 0 ? scanned / (elapsedMs / 1000) : 0;
    const remaining = rate > 0 ? Math.max(0, (total - scanned) / rate) : 0;
    const eta = rate > 0 ? formatDuration(remaining) : "estimating";
    const elapsed = formatDuration(elapsedMs / 1000);
    process.stdout.write(`\r${bar} ${percent.toFixed(1).padStart(5)}% | ${scanned.toLocaleString()}/${total.toLocaleString()} | ${uploaded.toLocaleString()} uploaded | ${skipped.toLocaleString()} partial | elapsed ${elapsed} | ETA ${eta}   `);
  },
};

const startedAt = Date.now();
for (const [index, inputRoot] of roots.entries()) {
  if (interrupted) break;
  const root = path.resolve(inputRoot);
  const scanId = scanIds[index];
  try {
    console.log(`DISKLENS_SCAN_START:${JSON.stringify(root)}`);
    const drive = await getDriveMetadata(root, { signal: controller.signal });
    console.log(`\n${drive.root} → ${drive.volumeName || "Local Disk"}`);
    console.log(`Capacity: ${drive.totalBytes} bytes | Free: ${drive.freeBytes} bytes | Filesystem: ${drive.fileSystem}`);
    await uploadDriveMetadata({ server: SERVER, root, scanId, drive, signal: controller.signal }).catch((error) => {
      console.warn(`Could not upload drive metadata: ${error.message}`);
    });
  } catch (error) {
    console.warn(`Could not read drive metadata for ${root}: ${error.message}`);
  }

  try {
    await scanRoot({ root, server: SERVER, stats, signal: controller.signal, scanId });
    console.log(`DISKLENS_SCAN_COMPLETE:${JSON.stringify(root)}`);
    if (process.stdout.isTTY) process.stdout.write("\n");
  } catch (error) {
    if (error?.name === "AbortError" || interrupted) break;
    console.error(`\nScan failed for ${root}: ${error.message}`);
    process.exitCode = 1;
    break;
  }
}

const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
console.log("\nDiskLens scan summary");
console.log(`Items collected: ${stats.totalItems.toLocaleString()}`);
console.log(`Items uploaded: ${stats.uploadedItems.toLocaleString()}`);
console.log(`Items skipped or partially inaccessible: ${stats.skippedItems.toLocaleString()}`);
console.log(`Private credential/config entries excluded: ${stats.privacyExcludedItems.toLocaleString()}`);
console.log(`Elapsed: ${elapsedSeconds} seconds`);
if (interrupted) process.exitCode = 130;
// Do not leave a piped stdin handle keeping the collector alive after the run.
cancellationChannel.dispose();
