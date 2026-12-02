# CLAUDE.md — Read this first, every session

This file is the entry point for any AI or human developer working on this project. If you are an agent starting a session, read this file, then `docs/ARCHITECTURE.md`, then the current sprint file, before writing anything.

## The doc map (read these to orient)

Active during every session — read in this order on session start:

- **`CLAUDE.md`** (this file) — guardrails + entry point
- **`docs/ARCHITECTURE.md`** — the settled design (the diagram + component reasoning)
- **`docs/DECISIONS.md`** — D1–DN, why everything is the way it is, what alternatives were rejected (supersede-in-place pattern; never silently rewritten)
- **`docs/DEVELOPER_GUIDE.md`** — practical "how to work on it" (public-repo hygiene rules, Node version policy, logging discipline, storage auth posture, filesystem requirements)
- **`docs/VERSIONS.md`** — pinned versions, dated runtime-verification trail (the place to check before bumping Node/deps/runtime, and to record new pins)
- **`docs/BACKLOG.md`** — "Deferred by design," "Open questions to resolve at the right epic," "Emergent" — consult before assuming a problem is novel
- **`.sprints/INDEX.md`** — epic/sprint map + status (✅/🟡/⬜); the dependency-shape diagram is here

When relevant to the current task:

- **`docs/DEPLOYMENT_FLOW.md`** — diagrammed reference for the CI/CD deploy pipeline (OIDC push-to-live) and the runtime D22 auth gate (what an anonymous vs. signed-in request hits). The "how a push reaches Azure / what a visitor hits" companion to ARCHITECTURE.md's app-data-flow diagram
- **`.sprints/epic-N-<name>/SPRINTS.md`** — the current epic's sprint file with user stories + acceptance criteria
- **`.claude/commands/{start-sprint,wrap-sprint,close-sprint}.md`** — the slash-command bodies (contain the STOP CHECK for `/wrap-sprint` and the Phase A/B split for `[Human, guided]` sprints)
- **`infra/`** — canonical home for naming convention (`naming-convention.md`), gitignored real-values notes (`dev-resources.md`, `prod-resources.md`), and future restore-procedure runbooks. NOT `docs/infra/` — the canonical location is at repo root per Sprint 0.2 / `docs/DEVELOPER_GUIDE.md` repo layout
- **`docs/guides/<sprint>-*.md`** — sprint-specific human walkthroughs (only when a `[Human, guided]` sprint needs portal steps)

Public-repo meta (rarely change but live during the project):

- **`LICENSE`** — AGPL-3.0-or-later (FSF verbatim text)
- **`CONTRIBUTING.md`** — DCO + relicensing grant; sign-off mechanics (`git commit -s`)
- **`SECURITY.md`** — private vulnerability reporting + explanation of the residual dev-only Dependabot alerts so a casual repo browser doesn't read "19 open alerts" as neglect
- **`README.md`** — newcomer quickstart (Node version, `pnpm install`, `pnpm dev`); audience overlap with this file is small

If a path above doesn't exist yet, it's because the relevant sprint hasn't created it — don't assume it should already exist.

## What this project is

A private, login-gated web app where a family's kids upload songs they made (with AI tools like Suno) and play them back on their phones, tablets, and laptops. It is **not** a commercial product, not for public sharing, not for sale. Think "private family music library that happens to live on the internet."

**The app is private; the source code is public.** This repository is public from its first commit, licensed AGPL-3.0-or-later (see `LICENSE`, D15, D17). Do not conflate the two. The repo being public means: no secrets, no real Azure resource names, no family-identifying detail (kid names, addresses, etc.) ever lands in a committed file. The login gate protects the app; commit hygiene protects the family.

The original goal, in the owner's words: *let my kids have fun making songs and hearing them on their device from the internet.* Every decision should be checked against that. When in doubt, favor simple and cheap over scalable and clever — but do not foreclose the documented growth paths (see ARCHITECTURE.md "Deferred / growth").

## The single most important rule

**Do not silently make architectural decisions.** This project was designed through a long, careful conversation. The decisions in `docs/ARCHITECTURE.md` and `docs/DECISIONS.md` are deliberate and have reasons. If a sprint tempts you to contradict one (e.g. "it'd be easier to just store the metadata in the JSON file" or "let's put dev and prod in one storage account"), STOP and flag it to the human with the tradeoff. Many of these exact temptations were already considered and rejected for documented reasons.

## How work is organized

- Work is grouped into **Epics** (like phases), each in `.sprints/epic-N-name/`.
- Each epic contains **Sprints**, each a markdown file with user stories and acceptance criteria.
- `.sprints/INDEX.md` is the high-level map of all epics/sprints and their status. It is kept current by `/close-sprint`. Use it to reason about downstream impact of a change.
- Three slash commands drive the loop: `/start-sprint`, `/wrap-sprint`, `/close-sprint`. See `.claude/commands/` (the agent's expected location — moved from `.commands/` in pre-Epic-0 alignment so the commands are actually loaded by the CLI).

## The development loop (how a sprint goes)

1. `/start-sprint <epic>/<sprint>` — re-establish context, review existing code, plan the work.
2. Build the sprint's user stories.
3. `/wrap-sprint` — five-perspective review (sr dev, solution architect, devops, infosec, support). Findings are rated critical/moderate/low. **Critical findings block the recommendation to proceed.** Human decides what to fix.
4. `/close-sprint` — prepare the PR to `develop`, update docs and INDEX if the sprint changed anything, surface (do NOT auto-resolve) merge conflicts. **The human performs the actual merge.**

## Hard guardrails (do not violate without explicit human approval)

- **License is AGPL-3.0-or-later (D15).** Every source file you create — TypeScript, JavaScript, Dockerfiles, shell scripts, YAML workflows, CSS — opens with a two-line header in the language's comment syntax:
  ```
  Copyright (c) <current-year> Ray Klundt
  SPDX-License-Identifier: AGPL-3.0-or-later
  ```
  Pure-data files (`package.json`, `tsconfig.json`, lockfiles, `.gitignore`, `LICENSE` itself) are exempt — no comments possible or appropriate. Markdown docs are also exempt. `/wrap-sprint` flags missing headers on files that should have them.
- **AGPL § 13 source-link obligation.** Once the app has a user-visible UI (Epic 0.3 onward), it must include a visible link to the source repository so network users can obtain corresponding source. A footer link is enough. Do not ship a UI without it.
- **Contributor terms are DCO + relicensing grant (D16).** All commits in PRs need `Signed-off-by`. Use `git commit -s`. PRs without sign-off don't merge.
- **No local password auth, ever.** Identity is Entra ID. Roles (listener/uploader/admin) ride in the token; the API enforces them on every request.
- **No deployed environment ever serves data or content to the public internet without authentication — from the very first deploy, in every environment (D22).** Runtime invariant, not a sequencing rule (D11 sequences; D22 is the deployed-state rule). Applies to dev (Epic 2), prod (Epic 9), and any later environment. Authentication is enforced **at the edge (SWA built-in auth) OR at the API (bearer-token validation)** — one is always present. Epic 2's mechanism was a `staticwebapp.config.json` route gate using SWA's pre-configured Microsoft (AAD) provider. **Sprint 3.3 moved it to the API:** custom SWA auth needs the Standard SKU (D26) and the app is family-only, so authentication is now **client-side MSAL + API JWT validation on Free** (D43) — the static shell is public; every `/api/*` data request needs a valid, role-bearing token or is rejected. SWA built-in auth on Standard stays the documented later switch; the gate is never absent, it only changes where it sits.
- **Historical (Epic 2 → Sprint 3.4) — the D22 time-bounded corollary, now RESOLVED (superseded in place by Sprint 3.4, not deleted).** During that window the deployed gate was authentication-*only*: the SWA pre-configured AAD provider trusted *any* Microsoft account, not just family — so only the trivial skeleton was allowed behind it (the "hello world" page, the auth skeleton of sign-in + role readout, and a trivial `/api/health`), and no song data, upload, real content, or listable lists could ship. **Since Sprint 3.4 the corollary is resolved:** the app is family-restricted *and* role-authorized — client-side MSAL signs the user in against the custom Entra app, and the API validates the bearer token's `roles` claim on every `/api/*` request; `appRoleAssignmentRequired` + single-tenant close the any-Microsoft-account gap (D43/D44). The login gate + "your role is X" proof shipped and were verified live on dev (an assigned account completes and its role displays; an unassigned account gets no usable token). This bullet is kept as a visible historical note (never silently removed) so the Epic-2→3 reasoning survives — supersession-in-place, matching `docs/DECISIONS.md` (D12 → D19 pattern). **The parent D22 invariant above remains active forever.**
- **Never expose a feature without the role check in front of it.** Auth (Epic 3) lands before features for this reason.
- **Authorization is always library-scoped (D20).** Every authz check asks "can this person act *within this `libraryId`*", never "can this person act globally." There is one library today (`'slaylist-home'`); never write code that assumes one library OR that grants cross-library reach. The two-tier admin model (library admin vs. platform/global admin) is a *documented future addition* (D20), not built now — do not add a global/platform admin role today.
- **Dev and prod data stores are physically separate** (separate storage accounts, separate queues, separate Container Apps). Compute/routing can be logically split; anything holding data cannot. Reason: blast radius — a dev mistake must never be able to touch the kids' real songs.
- **The metadata store is Azure Table Storage**, not a shared JSON file. (A JSON file was considered and rejected — see DECISIONS.md, it creates a whole-catalog write-lock problem.)
- **The blob filename is plumbing; the song title lives in metadata.** Filenames are `{title-slug}_{timestamp}_{shortid}.{ext}` for human-readability during restore, but uniqueness is guaranteed by the short id, never the timestamp.
- **Transcoding is async via the event chain** (blob → Event Grid → queue → Container App). The API never transcodes inline.
- **Secrets never live in code or in the repo.** They live in GitHub Actions secrets and Azure configuration. **For Azure deploy auth specifically, use OIDC federation (D30)** — no long-lived service-principal client secret stored in GitHub Secrets. Runtime app→storage auth follows D25's split posture (connection string for SWA managed-functions API; Managed Identity for the Container App).
- **No PII in logs (D32).** Log `ownerOid` (opaque), NEVER `ownerDisplayName` (Entra `preferred_username` — email/handle, PII per D21). Log `songId`, NEVER `title` (kids put real names in song titles). For the transcoder specifically: do not let ffmpeg's stderr — which embeds the input filename — flow unsanitized to Application Insights; use songId-based local filenames during transcode OR substitute filename→songId in captured stderr before emitting. App Insights data is indexed, queryable, and hard to selectively remove — the rule must hold *before* the first log line. `/wrap-sprint` InfoSec verifies.
- **Raw uploads are the canonical archive — never delete them (D28).** The `raw-uploads` blob area holds the kids' actual creations; transcoded copies are derivative and can be regenerated, originals cannot. No lifecycle rule, cleanup job, or "since song is `ready`, the raw is unneeded" pruner ever deletes from `raw-uploads`. Tier-transition lifecycle rules (Hot → Cool → Archive) are fine; deletion-class rules are forbidden.
- **The Bicep in `infra/bicep/` is the source of truth for Azure infrastructure (D39). Keep it in sync — every infra change updates the Bicep in the same sprint.** Since Sprint 1.6, the Epic 1 landing zone is captured as Bicep modules (`main.bicep` orchestrating `naming`/`observability`/`swa`/`storage`/`containerapp`/`eventgrid`). Any sprint that adds, removes, or reconfigures an Azure resource — a new RBAC role, a queue, a diagnostic setting, a scale setting, a container, a lifecycle rule — **must edit the corresponding Bicep module as part of that sprint's work, not "later."** Portal-only changes are drift: they make the next `what-if` lie and turn prod (Sprint 9.1, deployed *from* this Bicep with `env=prod`) into a silent mismatch with dev. **One carve-out (D49, since Sprint 6.0):** the transcoder Container App's *running image digest* is a CD-managed artifact set by `deploy-transcoder-dev.yml` (`az containerapp update`), NOT Bicep — so the live image legitimately differs from the Bicep `:dev` tag, drift-check flags it in its REVIEW note as *expected*, and it must never be "fixed" back to the Bicep tag (Bicep owns the Container App shell; CD owns the image, exactly as Epic 2 owns the SWA shell vs. its deployed site content). The discipline: (1) make the change, (2) reflect it in the Bicep, (3) `bicep build` clean, (4) for changes against an already-deployed env, `az deployment group what-if` to confirm only the intended delta — `infra/bicep/drift-check.ps1` (added Sprint 1.7) wraps this as a noise-filtered CLEAN/DRIFT check and is the quickest way to confirm live still matches the templates (the live dev RG was reconciled to `managed-by=bicep` at Sprint 1.7). Known deferrals are tracked in-Bicep as comments. (The Epic 7 deferrals, the Event Grid subscription and the queue RBAC, landed in Sprints 7.1/7.2. Since then a live change is applied **module-scoped**, never as a full `main.bicep` deploy, which would undo the D49 digest: see `infra/bicep/README.md`.) `/wrap-sprint` DevOps verifies the Bicep matches what the sprint actually built. The secrets posture is fixed: **non-sensitive outputs only** (resource IDs, MI principal IDs, hostnames) — storage keys and SWA tokens are fetched post-deploy via `az`, never emitted as Bicep outputs (D17/D32/D39). **One deliberate exception (D41):** the GitHub-Actions OIDC deploy identity (Entra app registration + federated credential + its RBAC) is a Microsoft Graph object, not an ARM resource, and is the bootstrap credential the Bicep itself runs under — so it lives in `scripts/bootstrap-deploy-identity.ps1` (an idempotent, env-parameterized seed script), NOT in `infra/bicep/`. Same logic applies to the Epic 3 user-auth Entra app. Graph/Entra identity objects = bootstrap script; Azure ARM resources = Bicep.
- **The human merges. The agent prepares merges.** Never auto-resolve merge conflicts.
- **Branch pushed ≠ sprint done. /wrap-sprint cannot begin until every acceptance criterion is confirmed complete.** Before recommending /wrap-sprint (or any next-step that assumes the sprint is finished), restate each acceptance bullet from the sprint file as ✅ done / ⬜ pending with one-line evidence (commit hash, file path, or human attestation). If any bullet is pending — including human-executed ones for `[Human, guided]` sprints — STOP and tell the human what's left. Do not advance. This rule exists because the failure mode is silent: a sprint branch with Phase A work committed *looks* like a finished sprint, and the conversation can drift to /wrap-sprint with Phase B's human-executed acceptance bullets still pending and unverified. The restate-as-checklist discipline makes that impossible to miss.
- **Public-repo hygiene applies at write time, not just /wrap-sprint review.** The rules in `docs/DEVELOPER_GUIDE.md` "Public-repo hygiene" (no secrets, no real personal email addresses, no real Azure resource identifiers beyond the generic project prefix, no GUIDs / connection strings / deployment tokens, no family-identifying detail) are **write-time** constraints. Before writing any file that would include such a value, use a placeholder (`<your-email@example.com>`, `<connection-string>`, etc.) and capture the real value in the gitignored local notes (`docs/infra/dev-resources.md`, etc.). /wrap-sprint InfoSec is the backstop, not the primary defense — by the time it runs, a leak is already in `git log` on a public repo, which is forever.

## Tech stack (see ARCHITECTURE.md for the why)

- Frontend + light API: Azure **Static Web App**, React + TypeScript (Vite). API is TypeScript too — one language across the repo.
- Audio storage: Azure **Blob Storage** (raw-uploads area + finished area), soft-delete + versioning on.
- Metadata: Azure **Table Storage**.
- Transcoder: Azure **Container App** running ffmpeg, scale-to-zero, triggered by a queue.
- Eventing: **Event Grid** → **queue** (Storage Queue to start; Service Bus only if outgrown).
- Identity: **Entra ID**, three roles.
- Audio format: **AAC in `.m4a`, 160 kbps** — decided in Sprint 6.1 (D9 resolution; Opus was the original preference, kept as a one-constant switch). Encoder per D27: ffmpeg's built-in `aac`, never `libfdk_aac`.

## Conventions

- TypeScript everywhere. Shared types between API and frontend live in a shared location so a `Song` means the same thing on both sides.
- Mobile-first, touch-friendly layout (this becomes a PWA, and later possibly an Android wrapper — don't fight that path).
- Every song record carries a `libraryId` field even though we are single-library now (D19, supersedes D12). Never write code that assumes one library. (Multi-library is deferred, not designed-out.) Today's value is `'slaylist-home'`. **Not** the Entra tenant ID — that is an Azure concept, kept separate by name.
- Keep the audio cacheable by the browser (correct cache headers) — repeat plays should not re-hit Azure. This is the main egress saver.
