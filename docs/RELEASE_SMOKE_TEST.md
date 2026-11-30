# Release smoke test

Use a disposable test account and a temporary folder with a few small files. Do not scan an entire drive for release checks. Record OS version, CPU architecture, Node version, installer commit, and results.

## Automated checks

From `server`, run `npm test` (the suite uses temporary SQLite databases and mocked provider responses). From `frontend`, run `npm run build`. Review `git diff --check` and confirm no `.env`, database, API key, user data, or generated dependency/build folders are part of the release artifact.

## Native OS checks

Run on Windows 10/11, macOS Intel and Apple Silicon, and a current Linux desktop distribution:

1. Install for the current user; verify it does not request administrator/root access.
2. Launch with a supported system Node version and with no system Node (runtime bootstrap path). Confirm the app opens at a loopback URL and a second launch is rejected cleanly.
3. Scan a disposable folder. Confirm estimate/progress/ETA, completion, visible files, and drive metadata where available.
4. Scan two independent folders, then try overlapping roots. Confirm sequential per-root status and a useful overlap error.
5. Cancel during estimation and during upload. Confirm cancellation completes and the last good index stays visible. Restart the backend during a scan and confirm staging data does not replace the previous index.
6. Create a folder that the current user cannot read where the OS supports it. Confirm it is reported partial and previously indexed descendants are retained.
7. Verify path behavior for spaces, non-ASCII names, root paths, removable volumes, and case differences where the filesystem is case-insensitive.
8. In a disposable test tree only, verify duplicate grouping and explicit hash comparison. Confirm no hashing occurs before the user action.
9. In a disposable tree, verify confirmation, activity checks, and permanent deletion where supported. Treat Windows Recycle Bin and Linux/macOS deletion as outstanding release checks. Confirm unsupported modes refuse cleanly. A missing Trash utility must never trigger permanent deletion.
10. Use a mock provider and synthetic credentials. Verify a model-list connection test, the exact preview destination and body for hosted analysis, and offline local analysis. Confirm Settings never returns the credential.
11. Close and relaunch. Confirm the index persists. Back up and restore the per-user data directory using `docs/PRIVACY_AND_RECOVERY.md`.

## Current validation status

Windows DPAPI and file-activity checks use disposable fixtures. Shell tests exercise the Linux runtime bootstrap with mocked downloads and extraction. These checks leave real desktop pickers, macOS Keychain, Linux Secret Service, and full native installation and restore behavior for target-platform validation. Record Windows installer checksums and signature status independently of the source tag. The published v1.0.0 and v1.1.0 installers are unsigned. Test reports document the source and platform they ran on.
