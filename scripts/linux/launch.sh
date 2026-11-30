#!/usr/bin/env sh
set -eu

ensure_node() {
  if command -v node >/dev/null 2>&1; then
    major="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
    [ "$major" -ge 22 ] && return
  fi
  command -v tar >/dev/null 2>&1 || { echo "tar is required to install the local Node.js runtime." >&2; exit 1; }
  version="24.22.3"
  # Pinned to the checksums published with the official Node.js LTS release.
  # https://nodejs.org/en/blog/release/v24.22.3/
  case "$(uname -m)" in
    x86_64|amd64) arch="x64"; expected="4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb" ;;
    aarch64|arm64) arch="arm64"; expected="6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c" ;;
    *) echo "Unsupported CPU architecture: $(uname -m)" >&2; exit 1 ;;
  esac
  runtime_root="${XDG_DATA_HOME:-$HOME/.local/share}/DiskLens/runtime"
  folder="node-v$version-linux-$arch"
  archive="$folder.tar.xz"
  installed="$runtime_root/pinned/$folder"
  cached="$runtime_root/download/$archive"
  mkdir -p "$runtime_root/pinned" "$runtime_root/download"
  stage="$(mktemp -d "$runtime_root/.bootstrap.XXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT
  candidate="$cached"
  if [ ! -f "$candidate" ]; then
    command -v curl >/dev/null 2>&1 || { echo "Install Node.js 22 or later, or install curl to bootstrap Node.js." >&2; exit 1; }
    candidate="$stage/$archive"
    curl --proto '=https' --proto-redir '=https' -fsSL "https://nodejs.org/dist/v$version/$archive" -o "$candidate" ||
      { echo "Could not download Node.js v$version. Connect to the internet or install Node.js 22 or later." >&2; exit 1; }
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$candidate" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$candidate" | awk '{print $1}')"
  else
    echo "Install sha256sum or shasum to verify the Node.js archive." >&2
    exit 1
  fi
  [ "$actual" = "$expected" ] || { echo "Node.js archive checksum verification failed. Use a trusted Node.js installation or replace the corrupt cache." >&2; exit 1; }
  if [ "$candidate" != "$cached" ]; then mv -f -- "$candidate" "$cached"; fi
  if [ ! -e "$installed" ]; then
    tar -xJf "$cached" -C "$stage"
    [ -x "$stage/$folder/bin/node" ] || { echo "Verified runtime archive is incomplete." >&2; exit 1; }
    mv -T -- "$stage/$folder" "$installed"
  fi
  [ -x "$installed/bin/node" ] || { echo "Managed runtime is incomplete. Install Node.js 22 or later to continue." >&2; exit 1; }
  PATH="$installed/bin:$PATH"
  export PATH
  rm -rf -- "$stage"
  trap - EXIT
  echo "Using DiskLens-managed Node.js v$version runtime."
}

ensure_node
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$ROOT"
exec node scripts/launch.mjs
