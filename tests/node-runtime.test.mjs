import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { requireSupportedNodeRuntime, supportsDiskLensNode } from "../shared/nodeRuntime.mjs";

test("runtime policy rejects end-of-life Node 20 and accepts supported major lines", () => {
  assert.equal(supportsDiskLensNode("20.20.0"), false);
  assert.equal(supportsDiskLensNode("v22.0.0"), true);
  assert.equal(supportsDiskLensNode("24.18.0"), true);
  assert.equal(supportsDiskLensNode("v26.0.0"), true);
  assert.equal(supportsDiskLensNode("not-a-version"), false);
  assert.throws(() => requireSupportedNodeRuntime("DiskLens", "20.20.0"), { code: "UNSUPPORTED_NODE_VERSION" });
});

test("Linux runtime bootstrap verifies pinned archives, rejects corruption and reuses the verified cache offline", async (t) => {
  const shell = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git/bin/bash.exe") : "/bin/sh";
  try { await fs.access(shell); } catch { return t.skip("A POSIX shell is unavailable."); }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "disklens-bootstrap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "bin"));
  await fs.mkdir(path.join(root, "scripts/linux"), { recursive: true });
  await fs.copyFile(new URL("../scripts/linux/launch.sh", import.meta.url), path.join(root, "scripts/linux/launch.sh"));
  const commands = {
    node: 'printf "20\\n"',
    uname: 'printf "%s\\n" "$FIXTURE_CPU"',
    curl: [
      'while [ "$1" != "-o" ]; do url="$1"; shift; done',
      'printf "download:%s\\n" "$url"',
      '[ "$FIXTURE_ONLINE" = "yes" ] || exit 7',
      'printf "fixture archive" > "$2"',
    ].join("\n"),
    sha256sum: [
      'if [ "$FIXTURE_HASH" = "bad" ]; then echo bad; exit; fi',
      'case "$1" in',
      '*24.22.3-linux-x64.tar.xz) echo "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb  fixture" ;;',
      '*24.22.3-linux-arm64.tar.xz) echo "6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c  fixture" ;;',
      '*) exit 1 ;; esac',
    ].join("\n"),
    tar: [
      'case "$2" in',
      '*linux-x64.tar.xz) folder=node-v24.22.3-linux-x64 ;;',
      '*linux-arm64.tar.xz) folder=node-v24.22.3-linux-arm64 ;;',
      '*) exit 1 ;; esac',
      'printf "extract\\n"',
      'mkdir -p "$4/$folder/bin"',
      'printf \'#!/bin/sh\\nprintf "launched\\\\n"\\n\' > "$4/$folder/bin/node"',
      'chmod +x "$4/$folder/bin/node"',
    ].join("\n"),
  };
  for (const [name, script] of Object.entries(commands)) {
    await fs.writeFile(path.join(root, "bin", name), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o755 });
  }
  const run = (overrides) => {
    const result = spawnSync(shell, ["-c", 'export PATH="$PWD/bin:$PATH" XDG_DATA_HOME="$PWD/data"; sh scripts/linux/launch.sh'], {
      cwd: root, encoding: "utf8", timeout: 10000,
      env: { ...process.env, FIXTURE_CPU: "x86_64", FIXTURE_ONLINE: "yes", FIXTURE_HASH: "ok", ...overrides },
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const offline = run({ FIXTURE_ONLINE: "no" });
  assert.notEqual(offline.status, 0);
  assert.match(offline.output, /Connect to the internet/);
  assert.doesNotMatch(offline.output, /extract|launched/);
  const corrupt = run({ FIXTURE_HASH: "bad" });
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.output, /checksum verification failed/);
  assert.doesNotMatch(corrupt.output, /extract|launched/);
  const clean = run({});
  assert.equal(clean.status, 0, clean.output);
  assert.match(clean.output, /dist\/v24\.22\.3\/node-v24\.22\.3-linux-x64\.tar\.xz/);
  assert.match(clean.output, /extract[\s\S]*launched/);
  const cached = run({ FIXTURE_ONLINE: "no" });
  assert.equal(cached.status, 0, cached.output);
  assert.match(cached.output, /launched/);
  assert.doesNotMatch(cached.output, /download:|extract/);
  const arm = run({ FIXTURE_CPU: "aarch64" });
  assert.equal(arm.status, 0, arm.output);
  assert.match(arm.output, /node-v24\.22\.3-linux-arm64\.tar\.xz/);
});
