# Developer Guide

For future human developers (and AI agents). Read `CLAUDE.md` and `docs/ARCHITECTURE.md` first; this is the practical "how to work on it" companion.

## Mental model in one paragraph

A React/TypeScript PWA talks to a light TypeScript API (both hosted on an Azure Static Web App). Uploads land as raw files in Blob Storage and create a song record in Table Storage marked `processing`. A blob event flows through Event Grid into a queue, which wakes a scale-to-zero Container App that runs ffmpeg, writes the finished Opus/AAC back to Blob Storage, and flips the record to `ready`. The browser caches finished audio so replays are cheap. Login and roles are Entra ID. Dev and prod are separate Azure environments driven by the `develop` and `main` branches.

## Repo layout (target)

```
/                       repo root
  CLAUDE.md             AI/human entry point — read first
  README.md             quickstart
  /docs                 ARCHITECTURE, DECISIONS, this guide, VERSIONS, BACKLOG
  /.sprints             epics/sprints + INDEX.md
  /.claude/commands     slash-command definitions (/start-sprint, /wrap-sprint, /close-sprint) — the agent's expected location
  /frontend             React + TS (Vite) PWA
  /api                  TypeScript API (Static Web App integrated functions)
  /transcoder           Container App: ffmpeg worker + Dockerfile
  /shared               shared TypeScript types (Song, roles, states) used by frontend + api + transcoder
  /infra                infra notes / scripts / IaC if/when added
  /.github/workflows    GitHub Actions pipelines
```

## Branches & environments

- `develop` → auto-deploys to the **dev** Azure environment.
- `main` → auto-deploys to **prod**. Human-gated merge.
- Branch protection on `main` (and ideally `develop`): no direct pushes, PR required.
- Feature work happens on short-lived branches off `develop`, named `sprint/<epic>-<sprint>-<slug>`.

## The sprint loop (practical)

1. `/start-sprint <epic>/<sprint>` — agent reloads context (CLAUDE.md → ARCHITECTURE → DECISIONS → the sprint file), audits what's already built, and proposes a plan. You approve before it breaks ground.
2. Build the user stories.
3. `/wrap-sprint` — five skeptical reviewers (sr dev, solution architect, devops, infosec, support) produce critical/moderate/low findings. **Any critical finding blocks the "proceed" recommendation.** You decide what to fix (including "fix everything now").
4. `/close-sprint` — agent updates docs/INDEX for anything the sprint changed (and flags contradictions), prepares the PR to `develop`, and on conflicts runs an agent/human consult rather than auto-resolving. You perform the merge.

## Local development

Goal: one command runs frontend + API locally; the transcoder is runnable/testable locally against a local or dev storage account.

### Prerequisites (one-time setup)

- **Node 22 LTS** (D18). Check: `node --version` → `v22.x`. Use `nvm-windows`/`fnm`/`volta` to manage versions.
- **pnpm 11+** (D34). Check: `pnpm --version` → `11.x`. Install: `corepack enable && corepack prepare pnpm@latest --activate`.
- **Azure Functions Core Tools v4** — the `func` binary on PATH. Required to run the API locally. Install: [Microsoft installer](https://learn.microsoft.com/azure/azure-functions/functions-run-local) (Windows MSI) OR `npm install -g azure-functions-core-tools@4`. Check: `func --version` → `4.x`.
- **Filesystem with symlink support** (D34 — NTFS / ext4 / APFS; exFAT breaks pnpm).

### After cloning

```
pnpm install            # installs deps for all workspaces; generates pnpm-lock.yaml on first run
pnpm dev                # three-process dev stack (storage + api + web), concurrently. Browse http://localhost:5193
pnpm run typecheck      # tsc --noEmit across all workspaces
pnpm test               # UNIT tier across workspaces (integration: pnpm test:integration — see Testing)
pnpm build              # production builds (frontend → frontend/dist/, api → api/dist/)
```

**Kickoff helper:** `scripts/dev.sh` is the tracked, portable, machine-agnostic kickoff script. It resolves the project root from its own location (so it works wherever you cloned the repo), checks the five dev ports for orphaned listeners, force-kills them, verifies the prereq versions, then runs `pnpm dev`. Run it as `./scripts/dev.sh` from the repo root, or with its full path from anywhere. If you want machine-specific tweaks (different ports, extra setup steps, etc.) without committing them, drop a `dev.sh` at the repo root — that exact path is gitignored.

### The dev stack (`pnpm dev`)

**Four** processes run concurrently via [`concurrently`](https://www.npmjs.com/package/concurrently) with `--kill-others-on-fail` (if one crashes, the others stop too, so failures surface immediately). A `predev` hook runs an initial `pnpm --filter @slaylist/api build` first so `func` has a `dist/` to load before the watcher takes over.

| Process | Port(s) | Purpose |
|---|---|---|
| **storage** ([Azurite](https://github.com/Azure/Azurite)) | 10000 / 10001 / 10002 | Microsoft's official Azure Storage emulator — blob / queue / table. Runs silent (`--silent --location ./.azurite`). Required by `func`'s `AzureWebJobsStorage` health check even for HTTP-only Functions; without it the func host eventually exits as "unhealthy" and takes the rest of the stack down (see D35 for the trap). Will be the local stand-in for the real Azure Storage account when Epic 4+ adds blob/table code. |
| **tsc** (TypeScript compiler in watch mode) | — | `tsc --watch --preserveWatchOutput` running in the api workspace. Recompiles `api/src/**` to `api/dist/**` on every save so the func host picks up handler edits without a manual restart. Frontend gets HMR via Vite; this gives the API a comparable iteration loop. |
| **api** (`func`) | 7071 | Azure Functions runtime hosting `/api/health` (and future endpoints). Loads compiled JS from `api/dist/`. Reads `api/local.settings.json` (auto-created from `api/local.settings.json.example` by the prestart hook on first run; `local.settings.json` is gitignored). |
| **web** (Vite) | 5193 | Frontend dev server with HMR. Proxies `/api/*` to `localhost:7071`, so the frontend code calls `/api/health` as if both halves were one origin — matching deployed SWA routing. Non-default port (5193 instead of Vite's 5173) to avoid conflicts with other local apps. |

Browse to `http://localhost:5193` once `[web]` reports `VITE ... ready`. Ctrl-C in the terminal stops all three. Azurite's local data lives in `.azurite/` (gitignored — safe to delete to reset emulator state).

### Why this dev pattern, not SWA CLI's `swa start`?

The "SWA-faithful local emulator" is the Static Web Apps CLI (`swa start`). It exists as a devDep here for Sprint 2.2's deploy-pipeline verification, but it is **not** used by `pnpm dev`. Reason: SWA CLI's local-mode does a hardcoded `require('<cwd>/azure-functions-core-tools/lib/main.js')` to start its bundled func runtime, which fails under pnpm's strict node_modules layout (discovered during Sprint 0.3 verification, even with `public-hoist-pattern` and a global `func` install).

The current `pnpm dev` pattern instead runs Azurite + tsc-watch + func + Vite directly via `concurrently`, with Vite's dev-server proxy emulating SWA's `/api/*` routing. This is reliable, matches the production routing shape from the frontend's perspective, and reserves SWA CLI for the load-bearing build verification at Sprint 2.2. If the SWA CLI bug is fixed upstream (or worked around in a way that doesn't compromise D34), `pnpm dev` can pivot back.

### Filesystem requirements (D34)

The working tree **must** live on a filesystem with symlink support — **NTFS on Windows; ext4/APFS on Linux/macOS**. **exFAT, FAT32, and certain SMB shares break `pnpm install`** with `EISDIR: illegal operation on a directory, symlink ...`. The `node-linker=hoisted` workaround exists but discards the strict-resolution benefit that justifies D34 — move the working tree to a supported filesystem rather than reaching for it.

## Secrets

Never in code, never committed. Local dev uses untracked local config; CI uses GitHub Actions secrets; runtime uses Azure app configuration. If you find a secret in the repo, treat it as compromised and rotate it.

**Azure deploy auth uses OIDC federation (D30), not a stored client secret.** GitHub Actions presents a short-lived JWT; Azure validates via federation. The federated credential is keyed to this specific repo and branch. There is no client-secret artifact to leak.

**Runtime app→storage auth follows D25's split posture:**
- SWA managed-functions API: connection string (Managed Identity unavailable on managed functions — platform-forced). Stored as SWA app setting + GitHub Actions secret.
- Container App transcoder: Managed Identity + RBAC (Storage Blob Data Contributor + Storage Table Data Contributor).

**Rotation policy:**
- The storage account connection string (D25): rotate annually or on suspicion. Procedure: regenerate the secondary key in the Azure portal → update both the SWA app setting and the GitHub Actions secret → verify next deploy → regenerate the primary key → update both again. Documented as a `infra/` runbook before Epic 9.
- The SWA deployment token (**break-glass fallback only, per D37** — NOT used by CI, NOT stored in GitHub Secrets, NOT in any SWA app setting): rotate annually or on suspicion. Procedure differs from the connection-string flow above because there's no CI propagation: SWA → Manage deployment token → **Reset** → copy the new value → update the `Deployment token (break-glass fallback)` row in `infra/dev-resources.md` Static Web App section. That's it — no app setting update, no GitHub secret update, no deploy verification needed (the token isn't on any deploy path until an operator uses it manually).
- The Application Insights connection string (D24): rotation only on suspicion (low blast radius — it grants telemetry-write only).
- OIDC federation: nothing to rotate. That's the point.

## Logging discipline (D32)

Application Insights (D24) is indexed, queryable, and hard to selectively scrub after the fact — so what enters the log must be controlled at the source.

**Hard rules:**
- Log **`ownerOid`** (opaque Entra `oid`), NEVER `ownerDisplayName` (PII per D21).
- Log **`songId`**, NEVER `title` (titles contain kids' first names, family references, event names).
- Never use a log helper that takes "an object" and serializes everything — always pass explicit fields, so a PII field can't ride in by default.
- Transcoder: never let ffmpeg's stderr flow unsanitized to App Insights. ffmpeg embeds the input filename (which is built from the title-slug per D8) in nearly every line. Mitigations (Sprint 6.1 picks one): songId-based local filenames during transcode (preferred — eliminates the leak channel) OR filename→songId substitution in captured stderr before emitting (acceptable filter).

`/wrap-sprint` InfoSec check verifies these rules every sprint that adds log statements.

## Public-repo hygiene

This repository is public from its first commit (D17), AGPL-3.0-or-later. The *app* it builds is private (login-gated, family-only) — never let one fact erode the other.

What must NOT land in any committed file:

- Secrets, tokens, connection strings, SAS URLs, Entra client secrets, storage keys.
- **Real Azure resource identifiers beyond the generic project prefix.** The pattern-derived names that fall straight out of `infra/naming-convention.md` + the public app name + the public env/region codes (e.g. `rg-music-slaylist-dev-use2`, `log-music-slaylist-dev-use2`, `appi-music-slaylist-dev-use2`) ARE acceptable in committed files — they leak nothing a reader couldn't reconstruct from the naming convention itself, they're load-bearing for the portal guides being followable, and the storage-account name (`stmusicslaylistdevuse2`) is the only globally-unique one and is still derivable. What is NOT acceptable in committed files: the **GUID-bearing identifiers** (tenant ID, subscription ID, Application Insights instrumentation key, full resource IDs of the form `/subscriptions/<guid>/...`), connection strings, deployment tokens, and SAS URLs. Those live in your gitignored `infra/dev-resources.md` + GitHub Actions secrets + Azure app settings only. The Sprint 1.1 guide's Step 8 grep check codifies the boundary: pattern-derived names are whitelisted in `infra/` and the sprint guide, but real GUIDs and connection-string fragments anywhere in `git grep` are a violation.
- **Family-identifying detail** — kid names, real ages, the family's address or location, school names, neighborhood. Code and tests refer to generic "kid 1", "uploader", "listener", etc.
- Real email addresses other than the maintainer's copyright line. Use `you@example.com` / `family@example.com` in examples.
- Real `ownerDisplayName` values (Entra `preferred_username`, typically an email/handle — PII). Use fake names like `"Alice"`, `"Test Uploader"`, or `"user@example.com"` in fixtures and tests. For `ownerOid` use any opaque placeholder (e.g., `"00000000-0000-0000-0000-000000000001"`).
- The `libraryId` field itself is safe to commit at its current value `'slaylist-home'` (generic application label, not PII, not the Entra tenant ID). If a multi-library future ever introduces real per-family identifiers, those go in config, never in code.
- **Per-user agent/tool local state** — `.claude/settings.local.json` (holds local permission grants and per-machine preferences) is `.gitignore`d. `.claude/commands/` (the three project slash commands) and `.claude/settings.json` (if present — repo-shared settings) ARE committed. If you add a new tool-permission grant during work, it lands in `settings.local.json` by design; do not move it into the shared `settings.json` unless you mean every developer/agent to inherit it.

What is fine to commit publicly:

- Architecture, decisions, sprint plans, prompts (all of this).
- Generic code, generic types, generic seed data.
- The maintainer's name in copyright headers and `CONTRIBUTING.md` (Ray Klundt — by deliberate choice, see D15/D17).
- The maintainer's git author email (currently `rayklundt@outlook.com`, visible in every commit's metadata via `git log`). This is intrinsic to git and is required by the DCO sign-off (D16) — it is NOT a public-repo-hygiene violation, just a public fact of using git with DCO. Do not flag in `/wrap-sprint`.
- **Personal-machine local paths.** Never commit a path that identifies your specific machine, user, or project directory — `C:\Users\<you>\code\slaylist`, `D:\projects\slaylist`, `/home/<you>/code/slaylist`, `~/dev/slaylist`, etc. Document the project's *constraints* (filesystem must support symlinks per D34, OS-specific tooling) but use generic placeholders (`<your-project-path>`, "your project directory") for the path itself. **Commit messages count** — `git log` is permanent on a public repo. `/wrap-sprint` InfoSec checks for this every sprint.
- **Speak in roles, not in individual names.** The repo's voice is contributor-agnostic on every public-readable surface. Same principle applies to every kind of individual contributor (human or otherwise): a person's first name, a specific tool/vendor name, an organization name — none belong in committed prose. Prose uses role names (*"the owner"*, *"the agent"*, *"the human"*, *"a reviewer"*, *"an uploader"*, *"a listener"*, *"a kid"*) or passive voice.

  **Two equally-covered example classes:**
  - Human first names — *"Owner first-name does X"* / *"Kid 1's song"* / *"Parent uploaded"* → use *"the owner"* / *"a kid"* / *"a parent"* or passive voice.
  - Tool/vendor names — *"\<agent-tool\> writes the guide"* / *"\<IDE-name\> autocompleted"* / *"\<vendor-org\> attribution"* → use *"the agent"* / *"the editor"* / passive voice or describe the action without attribution.

  **Five public-readable surfaces the rule covers:**
  - **Committed file content** (docs, sprint files, guides, etc.) — use role names or passive voice.
  - **Commit message subject + body** — *especially* matters: `git log` is permanent on a public repo, and squash-merge commits collect every constituent commit's body into a single message that lands on `develop` forever.
  - **Commit message trailers** — NO `Co-Authored-By: <person-or-tool>` trailers. The DCO `Signed-off-by:` (D16) is the only required trailer.
  - **PR descriptions, issue bodies, review comments** — same rule. Publicly visible and indexable.
  - **Tag messages** (when annotated tags arrive in later sprints) — same rule.

  **Carve-outs (literal references that aren't prose):**
  - The maintainer's name + email in `LICENSE` copyright headers and per-source-file SPDX headers (intrinsic to AGPL preservation per D15).
  - The maintainer's name + email in git commit author and DCO `Signed-off-by:` lines (intrinsic to git identity + D16; visible in `git log` regardless of any prose rule).
  - The `CLAUDE.md` filename (literal entry-point path the agent's runtime expects to find).
  - The `.claude/` directory path and `.claude/settings.*` config-file paths (literal tool-config paths the runtime expects; analogous to `.git/`, `node_modules/`).
  - Family-identifying detail in the gitignored local notes (`infra/dev-resources.md`, `infra/prod-resources.md`) — those exist precisely to hold what doesn't belong in public files.

  `/wrap-sprint` InfoSec checks this on every sprint across (a) files staged in the diff, (b) commit messages on the branch, and (c) the PR description body when the PR is open. A hit = **MODERATE** finding; **CRITICAL** if it's a `Co-Authored-By: <person-or-tool>` trailer (those become contributor attributions on GitHub's Contributors view, which is exactly the failure mode this rule was added to prevent).

If you find a violation, treat the affected value as compromised (rotate the secret, rename the resource, etc.) and remove it in a follow-up commit. `git history` is forever on a public repo — prevention beats cleanup.

## Node version

Node **22 LTS** is pinned across the whole repo (frontend, API, transcoder). The API runtime is the binding constraint — Static Web Apps' managed-functions API supports `node:22` as GA (verified 2026-05-24, see `docs/VERSIONS.md`). Frontend and transcoder follow the API for consistency. Do not split versions across packages.

## Testing (D23, D51)

Framework: **Vitest**, pinned from Sprint 0.2. Tests sit next to the source they test. The CI unit gate has been **hard** since Sprint 4.1 (a failing test blocks merge to `develop`); the Epic 0–3 soft-mode era is history (D23).

### The three tiers (D51, Sprint 6.4)

| Tier | What it is | File / command | When it runs |
|---|---|---|---|
| **Unit** | Pure logic; every I/O boundary (storage, ffmpeg, fetch, MSAL) is faked. Milliseconds. | `*.test.ts(x)` · `pnpm test` | Every change, locally and on every PR (`ci.yml` `unit-tests`, required check) |
| **Integration** | Real dependencies, **no cloud**: real ffmpeg inside the built image; Azurite for blob/table/queue when a suite needs it. Seconds to minutes. | `*.int.test.ts` · `pnpm test:integration` (or `pnpm --filter <pkg> test:integration`) | Only when the paths it covers change (`ci-integration.yml`, path-filtered); the transcoder suite is also a hard gate in `deploy-transcoder-dev.yml` before an image is pushed |
| **Live verification** | Operator-run against **dev** using the runbooks (e.g. the transcoder queue re-drive). Evidence is recorded at `/wrap-sprint`. | Runbooks in this guide | By hand, when a sprint needs live proof. Never in CI (CI would need write access to live data; D28 means raw test files accumulate) |

**Which tier does a new test belong in?** If it needs a real process, server, emulator or network endpoint, it's integration. Otherwise it's unit. When it's unclear, write the unit test with a fake first; add an integration test only for the *seam* the fake stands in for (e.g. "does real ffmpeg actually exit non-zero on a corrupt file?").

**Keeping the tiers apart:** each package's unit config `exclude`s `*.int.test.*`, and integration suites have their own `vitest.integration.config.ts`. So `pnpm test` never runs the slow tier, and `test:integration` never re-runs units.

**Transcoder integration suite** (`transcoder/src/ffmpeg.int.test.ts`):
- Uses real ffmpeg/ffprobe.
- Without them on `PATH` it **skips loudly**, except when `REQUIRE_FFMPEG=1` (CI), where it fails instead.
- To run it against the exact ffmpeg the image ships (needs Docker):

```bash
pnpm install && pnpm --filter @slaylist/transcoder build
docker build -t slaylist-transcoder:it transcoder
transcoder/scripts/integration-in-image.sh slaylist-transcoder:it
```

The in-image run uses the image's own non-root `node` user (the production user) and mounts the checkout **read-only**, so the suite can never write into your tree (Sprint 6.5).

**Running it on a Windows dev machine without Docker (Sprint 6.5).** Install a pinned ffmpeg into the repo, not the machine:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-ffmpeg-local.ps1
pnpm test:integration
```

- The script downloads gyan.dev's ffmpeg **5.1.2** "essentials" build, verifies its pinned SHA-256, and unpacks only `ffmpeg.exe`/`ffprobe.exe` (+ the license) into `.tools/ffmpeg/`, which is gitignored. Delete `.tools/` to uninstall.
- `vitest.integration.config.ts` puts `.tools/ffmpeg/bin` on `PATH` **for the test run only**. No global install, no `PATH` change, no clash with other projects' ffmpeg.
- **Version skew:** the image ships Debian's 5.1.x (newer bugfix level); 5.1.2 is the newest 5.1 Windows build. A local pass is a fast signal; the in-image run in CI stays the gate.

**Dependabot PRs (Sprint 6.5).** `.github/dependabot.yml` proposes transcoder base-image digest bumps (weekly) and workflow-action bumps (monthly, grouped). Dependabot signs its own commits off (`Signed-off-by: dependabot[bot]`). *(Corrected in Sprint 6.6: 6.5 wrongly said it carries none.)* A bot cannot give D16's relicensing grant, though, so a maintainer reviews the bump and adds their own sign-off before merge. Either amend it onto the Dependabot branch (`git commit --amend -s --no-edit`, then force-push), or cherry-pick it onto a sprint branch with `git cherry-pick -s` (what Sprint 6.6 did) and close the Dependabot PR as superseded. A base-image bump must show `ci-integration` green (real ffmpeg in the rebuilt image) before merge. Never auto-merge it.

**Operator test artifacts** (live tier) use the D28 `_test-*` prefix. Since Sprint 6.4 the transcoder accepts that prefix, so a `_test-*` raw blob can run through a one-shot end to end. Remove it in the same session (D28 carve-out).

## CI

**GitHub Actions** is the CI provider. Workflows live in `.github/workflows/`. The first workflow lands in Epic 2 (build + deploy + soft-mode tests + auth-gate verification). The transcoder image pipeline is a separate workflow added in Sprint 6.0. Prod-deploy extension lands in Sprint 9.2.

## Observability (D24)

**Application Insights** is the single failure-observability sink, one instance per environment (dev created in Sprint 1.1, prod in Sprint 9.1). SWA managed functions, the Container App transcoder, and Storage diagnostics all feed into it. When something fails — a transcode, a queue dead-letter, a deploy, an API 500 — App Insights is where you look. Save useful KQL queries in `infra/` notes so they're not re-derived under pressure.

The budget alert (Sprint 1.1 / 9.1) is **cost** observability — a separate concern from failure observability. Don't conflate.

**Transcoder queries** (App Insights → Logs; the transcoder emits custom events with `cloud_RoleName = slaylist-transcoder` — see D24's Sprint 6.1 note). Every property is PII-free by construction (D32); join `songId` to the `Songs` table if you need the title. Running these from **Windows PowerShell 5.1** via `az monitor app-insights query --analytics-query`? Use single quotes for KQL string literals (`name == 'TranscodeFailed'`). PS 5.1 strips embedded double quotes when calling native executables, so the query reaches the CLI malformed and fails with an unhelpful `BadArgumentError`.

```kusto
// Transcode failures, newest first — what failed, at which stage, and why
customEvents
| where name == "TranscodeFailed"
| project timestamp,
          songId   = tostring(customDimensions.songId),
          reason   = tostring(customDimensions.reason),   // "<stage>:<status>:<code>", e.g. "download:403:AuthorizationPermissionMismatch"
          detail   = tostring(customDimensions.detail),   // sanitized ffmpeg stderr (encode failures only)
          revision = tostring(customDimensions.revision)
| order by timestamp desc
```

```kusto
// Every transcoder outcome in the last day (started / succeeded / failed / skipped)
customEvents
| where timestamp > ago(1d) and cloud_RoleName == "slaylist-transcoder"
| project timestamp, name, songId = tostring(customDimensions.songId),
          reason = tostring(customDimensions.reason), mode = tostring(customDimensions.mode),
          elapsedMs = toint(customMeasurements.elapsedMs)
| order by timestamp desc
```

A `reason` ending in `;failed-flip:<code>` means the record could **not** be set to `failed` and is still `processing` — fix it by hand (or re-drive it — see "Transcoder queue operations" below).

## Transcoder queue operations (Sprint 7.2)

Since Sprint 7.2 every upload is transcoded automatically through the D5 chain. The raw blob triggers Event Grid, which puts a message on `transcode-jobs`. KEDA wakes the Container App from zero, and the consumer transcodes the job. The app scales back to zero about 5 minutes after the queue empties.

**What happens on failure (D6):**

| Failure | Result |
|---|---|
| Bad input (ffmpeg/ffprobe reject it, or storage returns 404 / another definitive 4xx) | Record → `failed` at once; message deleted |
| Transient (5xx, throttling, network, MI token) | Message left for redelivery after its visibility timeout (ffmpeg ceiling + 5 min); record stays `processing`. The last allowed attempt (`TRANSCODE_MAX_ATTEMPTS`, default 5) flips `failed` and moves the message to `transcode-jobs-poison` |
| Message over the max attempts (the process kept dying mid-job), or unparseable | Moved to the poison queue; record flipped `failed` if still `processing` |

Every move to the poison queue emits `TranscodeDeadLettered`. Poison messages never expire, so they wait for an operator.

**Alerts** (`infra/bicep/alerts.bicep`) email the operator when:
- a `TranscodeFailed` or `TranscodeDeadLettered` event appears (15-min window);
- Event Grid drops an event, i.e. an upload that would never reach the queue.

`TranscodeRetrying` is not alerted; retries are expected.

```kusto
// Dead-lettered and retrying jobs, newest first (attempt = the queue's dequeue count)
customEvents
| where name in ("TranscodeDeadLettered", "TranscodeRetrying")
| project timestamp, name, songId = tostring(customDimensions.songId),
          reason = tostring(customDimensions.reason), attempt = toint(customMeasurements.attempt)
| order by timestamp desc
```

**Re-drive a song** (e.g. after fixing whatever made it fail). Set the record back to `processing`, then put the original Event Grid message back on the work queue. The job is idempotent, so re-driving a `ready` song is a harmless `TranscodeSkipped`.

```powershell
# 1. Poisoned messages keep the original body. Peek it into a variable; don't print it (the blob URL embeds the title slug, D32).
$msg = az storage message peek -q transcode-jobs-poison --account-name <storage-account> --account-key <key> --query "[0].content" -o tsv
# 2. Reset the record (only if it is `failed`), then re-queue the same body.
az storage entity merge --account-name <storage-account> --account-key <key> -t Songs -e PartitionKey=slaylist-home RowKey=<songId> state=processing
az storage message put -q transcode-jobs --account-name <storage-account> --account-key <key> --content $msg
# 3. Remove the old copy from the poison queue (az storage message get + delete with its pop receipt).
```

> *Historical (Epic 6, retired in Sprint 7.2):* before the queue existed, an operator transcoded a song with a manual **one-shot**. They set `TRANSCODE_ONESHOT_BLOB=<raw blob>` plus `--min-replicas 1`, then reverted both (D50). That code path is removed. The re-drive above replaces it.

## Shared-type deploy order (frontend/API vs. transcoder)

The SWA app (frontend + API, `deploy-dev.yml`) and the transcoder image (`deploy-transcoder-dev.yml`) deploy **independently**, so a change to a shared type has a window where one side runs the old shape. The transcoder bundles `@slaylist/shared` at image build (D50); the API mirrors its runtime constants (D46). Rule:

- **Additive changes are order-free** — the D45 schema policy (new fields optional, unknown values tolerated on read) means either side can ship first. Prefer this shape.
- **A new enum value / format the transcoder will *write*** (e.g. adding `'opus'` output): ship the **readers first** — the API (its `AUDIO_FORMATS` mirror + upgrade-on-read in `api/src/songs/entity.ts`, which drops an unrecognized `format` rather than failing) and the frontend — **then** the transcoder. Readers that already understand a value never see an unknown one.
- **A breaking change** (rename / re-type) follows D45's upgrade-on-read: readers tolerate both shapes first, the writer flips second, the old shape is dropped last.

Sprint 6.1 followed this: the API's `format` validation + upgrade-on-read deployed to dev before the transcoder first wrote `format: 'm4a'`.

## Storage auth (D25)

The SWA managed-functions API authenticates to Storage via a **connection string** (Managed Identity is unavailable on managed functions — platform-forced). The connection string lives in SWA app settings + GitHub Actions secrets, never in code. The Container App transcoder uses **Managed Identity** + RBAC role assignments. Split auth posture is intentional and recorded in D25; don't try to unify it without first moving to bring-your-own-functions.

## Table Storage schema evolution (D45)

Table Storage is schemaless per-entity, so the `Song` shape (`shared/src/types.ts`) can drift from what's already stored. The policy, pinned here before Epic 4 persists real records:

- **Additive by default.** New fields are **optional** (`field?:`). Old records simply lack them; readers must treat a missing field as `undefined`, never assume presence. The entity mapper already omits unset optionals and maps absent properties back to `undefined` (`api/src/songs/entity.ts`).
- **No renames or type changes in place.** Renaming or re-typing a field is a *breaking* change. Do it with an **upgrade-on-read** step: read tolerates both the old and new property, writes emit the new one, so records migrate lazily as they're touched. Only after every record is known-migrated (or a one-off backfill runs) may the old property be dropped.
- **Never repurpose a key.** `PartitionKey` (`libraryId`) and `RowKey` (`id`) are immutable for a record's life — changing either is a delete + re-insert, not an update.
- **Keys are additive too.** A new access pattern that needs a different partition scheme is a new column/computed field or a secondary index strategy, decided in the sprint that needs it — not a silent repartition of the live table.

The drift guard (`api/src/shared-runtime.test.ts`, D46) keeps the API's runtime constant mirror in step with `shared`; the `Song` *type* stays the single source of truth for the shape.

## Operational hazards (Azure portal quirks worth knowing)

### Managed Identity ID surfaces (cross-reference for D25 debugging)

Azure portal shows **two different IDs** for a managed identity depending on the blade you're looking at, both pointing at the **same Entra service principal**. This caused real confusion during Sprint 1.4 Phase B and is the kind of debugging-session-saving operational knowledge a future agent investigating *"why is the transcoder getting 403?"* needs to find here, not by digging through old portal-walkthrough guides.

| ID type | Where shown | What it identifies |
|---|---|---|
| **Principal (Object) ID** | Container App → **Identity** blade | The actual security principal RBAC uses internally; this is what `az role assignment list --assignee` accepts |
| **Application (Client) ID** | Storage account → **Access Control (IAM)** → Role assignments → "Object ID" column for managed identities | A separate Entra app identifier; the IAM column's header says "Object ID" but the value shown for MIs is actually the **App ID** |

The two GUIDs DO NOT MATCH on visual comparison even though they identify the same identity. When debugging a 403 from the Container App against storage, **cross-check** by:
1. Container App → Identity → copy **Object (principal) ID**
2. Storage account → IAM → **Check access** tool → enter the Principal ID
3. Confirm the expected roles (Storage Blob Data Contributor, Storage Table Data Contributor for the transcoder) appear

If the Check Access tool shows the roles but runtime still 403s, the issue is elsewhere (RBAC propagation lag, wrong scope, etc.). If Check Access does NOT show the roles, the IAM role assignments are on a *different* identity than the live Container App — most likely a leftover from a cancelled Container App creation that left an orphaned service principal in Entra ID; remove the orphan-targeted assignments and re-add to the current Container App MI.

Cross-reference: **D25** (this is operational debugging context for the auth posture D25 establishes).

## When you want to change an architectural decision

1. Find it in `docs/DECISIONS.md`.
2. If it's there, the alternative was likely already considered — read why it was rejected.
3. If you still think it should change, raise it with the human with the tradeoff. Do not change it silently.
4. If approved, update DECISIONS.md (new entry superseding the old) and ARCHITECTURE.md in the same PR.

## Cost discipline

This should cost near-nothing at rest. Keep the Container App scale-to-zero, keep audio browser-cacheable, keep dev resources minimal. The Epic 1 budget alert is the safety net — don't disable it.
