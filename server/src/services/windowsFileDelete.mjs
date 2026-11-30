import { execFile } from "node:child_process";
import { pathError } from "./indexedPath.mjs";
import { isScanDescendant } from "./scanPaths.mjs";

const windowsEpoch = 116444736000000000n;

const script = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class DiskLensExactDelete {
  [StructLayout(LayoutKind.Sequential)] struct Info {
    public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [StructLayout(LayoutKind.Sequential)] struct BasicInfo {
    public long CreationTime, LastAccessTime, LastWriteTime, ChangeTime;
    public uint FileAttributes;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security,
    uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern uint GetDriveType(string root);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int type, out BasicInfo info, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref byte disposition, uint size);

  public sealed class Entry {
    public string Path, Id, Size, Written, Changed;
    public bool Directory, Remove;
  }

  static ulong Pair(uint high, uint low) { return ((ulong)high << 32) | low; }
  public static void Remove(Entry[] entries) {
    uint drive = GetDriveType(entries[0].Path);
    if (drive != 2 && drive != 3)
      throw new InvalidOperationException("Exact deletion needs a local disk.");
    var handles = new List<SafeFileHandle>();
    var children = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
    uint volume = 0;
    try {
      for (int i = 0; i < entries.Length; ++i) {
        Entry entry = entries[i];
        // Keep each ancestor and selected directory open without FILE_SHARE_DELETE.
        // Selected files deny all sharing. Every removal uses its verified handle.
        var handle = CreateFile(entry.Path, entry.Remove ? 0x10080u : 0x80u,
          entry.Directory ? 3u : 0u, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        handles.Add(handle);
        Info info;
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot pin selected filesystem object.");
        if (i == 0) volume = info.Volume;
        bool directory = (info.Attributes & 0x10) != 0;
        if ((info.Attributes & 0x400) != 0 || directory != entry.Directory || info.Volume != volume ||
            Pair(info.IndexHigh, info.IndexLow) != UInt64.Parse(entry.Id))
          throw new InvalidOperationException("Selected filesystem identity changed.");
        if (!entry.Remove) continue;

        BasicInfo basic;
        if (!GetFileInformationByHandleEx(handle, 0, out basic, (uint)Marshal.SizeOf(typeof(BasicInfo))) ||
            (!directory && (info.Links != 1 || Pair(info.SizeHigh, info.SizeLow) != UInt64.Parse(entry.Size))) ||
            Pair(info.WriteHigh, info.WriteLow) != UInt64.Parse(entry.Written) || basic.ChangeTime != Int64.Parse(entry.Changed))
          throw new InvalidOperationException("Selected filesystem metadata changed.");

        HashSet<string> siblings;
        if (children.TryGetValue(Path.GetDirectoryName(entry.Path), out siblings)) siblings.Add(entry.Path);
        if (directory) children.Add(entry.Path, new HashSet<string>(StringComparer.Ordinal));
      }

      // The pinned handles protect against swaps. Reject an unexpected child
      // even after JavaScript reviewed the manifest. If a new entry arrives
      // later, Windows refuses disposition of the nonempty directory.
      foreach (var directory in children) {
        foreach (string child in Directory.EnumerateFileSystemEntries(directory.Key)) {
          if (!directory.Value.Remove(child))
            throw new InvalidOperationException("Folder contains an unreviewed object.");
        }
        if (directory.Value.Count != 0)
          throw new InvalidOperationException("A reviewed folder entry is missing.");
      }

      for (int i = entries.Length - 1; i >= 0; --i) {
        if (!entries[i].Remove) continue;
        byte remove = 1;
        if (!SetFileInformationByHandle(handles[i], 4, ref remove, 1))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "Windows declined deletion of an indexed object.");
        handles[i].Dispose();
      }
    } finally {
      for (int i = handles.Count - 1; i >= 0; --i) handles[i].Dispose();
    }
  }
}
'@
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$plan = [Console]::In.ReadToEnd() | ConvertFrom-Json
$entries = foreach ($entry in $plan.entries) {
  $value = New-Object DiskLensExactDelete+Entry
  $value.Path = $entry.path
  $value.Id = $entry.id
  $value.Size = $entry.size
  $value.Written = $entry.written
  $value.Changed = $entry.changed
  $value.Directory = $entry.directory
  $value.Remove = $entry.remove
  $value
}
[DiskLensExactDelete]::Remove([DiskLensExactDelete+Entry[]]$entries)
`;

export function supportsExactDelete(item, mode, platform = process.platform) {
  return platform === "win32" && (item.type === "file" || item.type === "directory") &&
    mode === "permanent" && /^[a-z]:\\/i.test(item.path);
}

export async function deleteExactWindowsTree(item, mode, manifest) {
  if (!supportsExactDelete(item, mode)) throw pathError("UNSUPPORTED_DELETE", "This deletion mode cannot verify filesystem identity.");
  if (manifest[0]?.item.path !== item.path || (item.type === "file" && manifest.length !== 1) ||
      manifest.slice(1).some(({ item: entry }) => !isScanDescendant(item.path, entry.path))) {
    throw pathError("UNSAFE_PATH", "The deletion manifest does not match the selected object.");
  }
  const entries = new Map();
  for (const { item: selected, snapshot } of manifest) {
    for (const entry of snapshot.chain) {
      const { stat } = entry;
      const previous = entries.get(entry.path);
      if (previous) {
        if (previous.id !== String(stat.ino)) throw pathError("UNSAFE_PATH", "The same path has conflicting filesystem identities.");
        continue;
      }
      entries.set(entry.path, {
        path: entry.path, id: String(stat.ino), size: String(stat.size), directory: stat.isDirectory(),
        written: String(stat.mtimeNs / 100n + windowsEpoch), changed: String(stat.ctimeNs / 100n + windowsEpoch),
        remove: entry.path === selected.path,
      });
    }
  }
  try {
    await new Promise((resolve, reject) => {
      const child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024,
      }, (error) => error ? reject(error) : resolve());
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ entries: [...entries.values()] }));
    });
  } catch (cause) {
    throw Object.assign(pathError("DELETE_REFUSED", "Windows could not complete deletion of the exact selection. Review its current state."), { cause });
  }
}
