# DiskLens

DiskLens is a local-first storage index and explorer. The application has a Next.js UI, a Fastify API backed by SQLite, and a separate filesystem collector. It stores file and folder metadata locally; it does not upload complete files during a normal scan.

## What this release includes

- Home dashboard, Storage Explorer, Largest Items, Programs & Cleanup, AI Storage Advisor, and the existing file-analysis flow.
- Largest Items tabs for Files, Folders, and Programs. Program sizes use indexed bytes under a detected install location when available; otherwise they are clearly identified as package-manager or Windows registry estimates.
- AI support for OpenAI, Anthropic Claude, Azure OpenAI v1, and OpenAI-compatible chat-completions endpoints from the Settings page. Azure uses the deployment name in the model field; its v1 API does not require an API-version query. [Microsoft Azure OpenAI v1 reference](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle). If no provider is configured or a configured provider fails, deterministic local rules still return analysis and are identified as `local-rules`.
- An explicit first-run folder/drive chooser. Nothing is scanned until the user selects locations and types `YES`.
- A live estimate phase followed by a progress bar based on a real item count, upload count, skipped/partial count, elapsed time, and ETA. Ctrl+C and the in-app Cancel action request a safe stop.
- Staged scans: the previous completed index remains visible unless a replacement scan completes. Commit preserves unchanged rows and retains old descendants under inaccessible directories; a completed empty-folder scan correctly clears the old contents for that root.
- Storage Explorer indexed search, filtering, sorting, and pagination; cleanup recommendations and explicitly requested, size-prefiltered duplicate hashing.
- Retry handling for temporary upload/network failures, privacy exclusions for common credential stores/private keys, and no symlink directory traversal.
- A localhost-only launcher that checks backend health, selects available ports, opens the browser, and prevents a second launcher instance.
- Per-user install/launch scripts for Windows, Linux, and macOS. A system Node.js 22+ is required; otherwise the launcher downloads an official Node.js 24 LTS runtime into the user's DiskLens data folder and verifies the archive SHA-256 against the official Node.js checksum file. It does not request administrator/root privileges.

## Install and launch

The installer scripts install the project files for the current user. Close any running DiskLens instance before installing an update. If the source project still contains its legacy `server/disklens.db`, the installer carries it into the installed folder so the launcher can migrate it into the per-user data directory. Local `.env` files and credentials are excluded; only `.env.example` templates are copied. The first launch prepares dependencies, creates a private local configuration file from `.env.example`, and opens the first-run scan chooser.

### Windows 10 / 11

1. Extract the ZIP.
2. Open `installers\\windows` and double-click `Install-DiskLens.bat`.
3. Start **DiskLens** from the Start Menu. The launcher will bootstrap Node.js if needed and then prepare the app.

The PowerShell installer writes to `%LOCALAPPDATA%\\Programs\\DiskLens`; its launcher and runtime stay under the current user's profile.

### Linux

From the extracted project folder, run:

```sh
sh installers/linux/install.sh
```

This copies the project into `~/.local/opt/DiskLens` and creates a desktop entry. Open DiskLens from the application menu. A desktop environment and `xdg-open` are needed for automatic browser opening; otherwise the launcher prints the local URL.

The launcher uses an installed Node.js 22 or later when available. Otherwise it downloads Node.js 24.22.3 for Linux x64 or ARM64, checks the archive against a pinned SHA-256 digest, and caches it for offline reuse. Installing dependencies for the first time needs registry access or a populated npm cache. Folder selection uses `zenity` or `kdialog`, with a terminal prompt available on a headless system.

### macOS (Intel and Apple Silicon)

From the extracted project folder, run:

```sh
sh installers/macos/install.sh
```

This copies the project into `~/Applications/DiskLens` and creates `~/Applications/DiskLens.command`. Double-click that command file to start the app. macOS may ask you to confirm running a downloaded script depending on your Gatekeeper settings.

### First-run scan

The first launch displays the OS/architecture, available memory, suggested locations, and free space where it can be read. Enter one or more absolute folder/drive paths separated by semicolons. Review the list and type `YES` to confirm. Press Enter to skip; you can add a folder later from Quick Actions using the native folder picker, then scan or rescan it from the app. No automatic full-disk scan is performed without confirmation.

During scanning, the collector first counts accessible entries (an estimate phase), then displays real progress and ETA. The scan does not read whole files as part of indexing. Credential-related folders/files and private-key formats are omitted, and directory symlinks are not traversed. Permission failures are skipped and summarized. Ctrl+C or Cancel stops the active scan; incomplete staging data is discarded and the previous completed index is retained.

## AI configuration (optional)

No AI key is required. Without a key, the AI panels use built-in deterministic rules and show `local-rules` as the source. OpenAI is preferred if both OpenAI and Anthropic keys are set; otherwise Anthropic is used. Legacy Azure OpenAI is checked after those providers. Provider/network errors fall back to the local rules rather than disabling analysis.

To configure a hosted provider, open **Settings** and choose OpenAI, Anthropic, Azure OpenAI, or an OpenAI-compatible endpoint. Settings saves keys in the operating system credential store (Windows DPAPI, macOS Keychain, or Linux Secret Service) and does not return the key to the browser. The connection test requests the provider's model list without generating text. If the OS credential service is unavailable, enter a local encryption passphrase (at least 12 characters) to store the key encrypted in DiskLens' private config directory. The passphrase is never persisted; unlock the key again after a server restart or 15 minutes. A protected `server/.env` file remains available for environment-based configuration:

```dotenv
OPENAI_API_KEY=
OPENAI_MODEL=gpt-4.1-mini

ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=claude-sonnet-4-20250514

# Optional legacy Azure OpenAI configuration:
AZURE_OPENAI_API_KEY=
AZURE_OPENAI_ENDPOINT=
AZURE_OPENAI_DEPLOYMENT=
AZURE_OPENAI_REASONING_EFFORT=high
```

Keep `server/.env` private. Every hosted file, top-storage, and selected-target analysis requires a one-use preview valid for five minutes. DiskLens shows the exact JSON request body, destination URL, provider and model without authorization headers. The server sends those same bytes only after confirmation. A change to the destination, model, or credential requires a fresh preview. Local analysis runs offline.

Saved keys apply only to the provider and base URL, including its path. Re-enter a key saved before destination binding was introduced. Explicitly confirm custom endpoints. Public endpoints use HTTPS and must resolve only to public addresses. A deliberately configured loopback gateway may use HTTP. Provider redirects are refused. The connection test sends the scoped credential to the destination's model-list endpoint without sending indexed data.

Hosted file analysis omits full paths, filenames, file contents, and hashes. Storage summaries can contain sensitive program names, publishers, and other metadata. Pattern-based exclusions and redaction are best effort, so review the exact preview before sending. Provider billing may apply. Analysis cannot establish that a file is malware-free or safe to delete, and it cannot authorize deletion.

## Updates

Settings shows the installed version and includes a manual **Check for updates** action. It contacts the GitHub Releases API only when pressed and shares standard connection information such as your IP address. DiskLens does not download or install updates automatically. Local browsing is available offline.

## Data locations

DiskLens keeps its SQLite index and launcher state in the current user's application data directory:

- Windows: `%LOCALAPPDATA%\\DiskLens`
- macOS: `~/Library/Application Support/DiskLens`
- Linux: `$XDG_DATA_HOME/DiskLens`, or `~/.local/share/DiskLens`

An existing `server/disklens.db` from an earlier source-run installation is copied to this location at launch when no user data database exists. The database schema is migrated automatically.

DiskLens stores file names, paths, sizes, timestamps, stored drive information, and scan and cleanup history in this database. The index is readable by anyone with OS permission to access the database. **Settings → Clear local index and history** clears those records after confirmation, keeping unresolved cleanup records, source files, user settings, and credentials. Re-scan to rebuild the index. This control cannot erase earlier database copies, backups, or data already sent to a provider.

## Developer / source launch

Requirements: Node.js 22+ and npm. From the project root:

```sh
node scripts/launch.mjs
```

The launcher installs dependencies from the lockfiles on first run. Stop both services with Ctrl+C in the launcher terminal. To run only the collector against an already-running API, use:

```sh
node collector/src/index.mjs "/absolute/path/to/scan"
```

To create a versioned source archive from a Git checkout, run `node scripts/package-source.mjs --out <directory>`. The output directory must be outside the project tree. The release workflow builds and tests the app, checks that a pushed `vX.Y.Z` tag matches the server package version, and uploads a source archive as a workflow artifact. The archive includes only tracked source files and excludes local databases, `.env` files other than `.env.example`, credentials, dependencies, and build caches. It is not a signed native installer.

The server defaults to port 4000 and the frontend to port 3000. The launcher selects free loopback ports and opens an authenticated browser tab. Reload that tab to keep the session. To open another tab, run the launcher again. The API also checks the exact configured `DISKLENS_WEB_ORIGIN` when a browser Origin is present.

For direct development use separate random 64-character lowercase hex values for `DISKLENS_API_TOKEN` and `DISKLENS_BROWSER_TOKEN`. Set the API token in both processes and the browser token only in the frontend process. Set the matching ports and origin variables. Open the local UI with the temporary navigation fragment `#disklens-session=<browser-token>`. The UI clears the fragment after reading it. Keep the tokens out of source, shell arguments and logs. Direct local scripts authenticate with the `x-disklens-token` header. The collector CLI reads `DISKLENS_API_TOKEN` and asks the running API to start the scan.

## Configuration reference

The root `.env.example` and `server/.env.example` contain empty optional AI key fields and local service defaults. The launcher creates `server/.env` if it is missing and passes the chosen ports and launch credentials directly to the child processes.

## Safety and limitations

- A scan indexes names, paths, timestamps, sizes, and access status; it does not store complete file contents.
- Credential stores and private-key files are excluded by name/location/extension rules. These rules reduce unnecessary collection but cannot guarantee recognition of every secret file.
- File analysis reads bounded evidence for the selected file only. When a hosted provider is configured, that evidence may be sent to the provider.
- Directory symlinks are not followed. The collector does not elevate privileges to bypass access controls.
- Deletion requires fresh server confirmation for the exact selection and a Windows activity check at execution. Permanent deletion supports indexed regular files and complete indexed folder trees on supported local Windows volumes, with up to 100 filesystem objects per confirmation. DiskLens checks every descendant, refuses links and unindexed or unreadable entries, then deletes the reviewed objects by handle. Changes during removal can leave a partially removed tree. Review cleanup history and rescan before retrying. Rescan older indexes to collect filesystem identities.
- Windows Recycle Bin and Linux and macOS deletion modes are currently unavailable. The existing Trash interfaces take a path, so they cannot act on DiskLens’s already verified file handle. A replacement at that path could be moved after verification. Linux and macOS also lack DiskLens’s Windows activity check. DiskLens never falls back to permanent deletion from a Trash request.
- The source archive contains bootstrap and install scripts. Published Windows installers for v1.0.0 and v1.1.0 are unsigned. Linux native packages and signed or notarized macOS packages are unavailable.
- Run backend tests with `npm test` from `server/`. The CI workflow runs them on Windows, Linux, and macOS. TEST_REPORT.md records historical checks. See [the release checklist](docs/RELEASE_SMOKE_TEST.md) for target-platform verification.
## Documentation

- docs/ROADMAP.md — project roadmap and phase exit criteria.
- docs/PRIVACY_AND_RECOVERY.md — local data, hosted AI, threat model, and backup/recovery guidance.
- docs/RELEASE_SMOKE_TEST.md — release checks and native-platform verification checklist.
- TEST_REPORT.md — historical checks from an earlier source update.
## Check which database DiskLens is using

From the `server` directory, set `DISKLENS_DB_PATH` to the database you want to inspect and run:

```powershell
$env:DISKLENS_DB_PATH = "A:\\disklens-starter\\server\\disklens.db"
npm run diagnose
```

The diagnostic is read-only. It reports the database file size, indexed item counts, indexed roots, drive metadata, and recent scan runs. It does not migrate, modify, or rescan the database.
