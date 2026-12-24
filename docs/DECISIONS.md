# Decisions Log

Why things are the way they are. Each entry is a decision, the alternatives considered, and why they were rejected. **If a sprint tempts you toward a rejected alternative, this file is why you should stop and consult the human first.**

## D1 — Self-hosting, not self-publishing
Considered publishing the kids' songs to Spotify/Amazon via a distributor. Rejected: the goal is private family playback, not money or public distribution, and AI-generated audio raises copyright/distribution complications that are irrelevant to a private library. Self-hosting sidesteps all of it.

## D2 — Entra ID, no local passwords
Considered local username/password. Rejected: storing/handling passwords correctly is a security footgun and throwaway work. Entra gives identity + roles for free, and roles are independent of how login happens. Family starts with an admin-created shared member account (Model A); guest-invite path exists for later per-kid accounts.

## D3 — Table Storage for metadata, NOT a shared JSON file
Considered a single JSON index file in blob storage. Rejected: two writers (API on upload, transcoder on completion) plus a single shared document forces a whole-catalog write lock. Considered fixing that with blob leases (pessimistic lock — deadlock risk, wrong for low contention) and ETags (optimistic — workable but still locks the whole catalog and needs retry code). Table Storage dissolves the problem: per-record writes never collide, for ~the same cost. Start here; don't "simplify" back to JSON.

## D4 — Container App for transcoding, NOT Function or App Service
- Consumption Function: cheap and scales to zero, but ffmpeg (native binary) is fiddly to package and there are execution-time limits.
- App Service: full power but always-on billing, no clean scale-to-zero. Considered an admin "stop/start the App Service Plan" toggle — rejected: stopping the app doesn't stop plan billing (you'd have to delete/recreate the plan), and it reintroduces a babysitting/foot-gun problem.
- **Container App (chosen)**: ffmpeg baked into the image (trivial), more headroom, AND scales to zero (idle cost ≈ nothing). Best of both.

*Which ffmpeg ships in the image is constrained by licensing — see **D27** (libfdk_aac is forbidden).*

**Implementation note (Sprint 6.1 — scale-to-zero needs a scale RULE, not just `minReplicas: 0`):** live verification found the dev Container App had been running one replica continuously since its first deploy. With **no scale rule at all**, KEDA's ScaledObject has no triggers (system log: *"ScaledObject doesn't have correct triggers specification"*) and the revision runs pinned at `maxReplicas` (`RunningAtMaxScale`) — `minReplicas: 0` alone does NOT scale to zero. Fixed in `containerapp.bicep` by landing the scale-from-zero trigger ARCHITECTURE always described ("the queue wakes the Container App from zero") early: an **azure-queue scale rule on `transcode-jobs`**, authenticated with the app's system MI (`identity: 'system'`, no connection string — D25) + **Storage Queue Data Reader scoped to that one queue** (KEDA's length check). Verified 2026-12-01: the revision went `RunningAtMaxScale` → `ScaledToZero` after the 300 s cooldown. Container App resource API moved to `2025-01-01` (first GA with MI on `azureQueue` rules). The *wake-from-zero on a message* half is verified in Epic 7, when a consumer exists to drain the message (an unconsumed test message would hold a replica awake).

## D5 — Async transcoding via event chain, not inline
The upload API does NOT transcode inline (slow, would freeze the UI, hits Function/HTTP limits). Instead: raw file lands → Event Grid → queue → Container App. The queue adds retry-on-failure (failed jobs retry, then dead-letter into the `failed` state) and is the scale-from-zero trigger. Blob storage cannot call compute directly, which is why Event Grid is required (a Function is NOT required as a middleman).

**Implementation note (Sprint 7.1 — first link live, 2026-12-01):**
- The system-topic subscription `raw-created-to-transcode-queue` sends **only** `Microsoft.Storage.BlobCreated` events whose subject begins with `/blobServices/default/containers/raw-uploads/` to the `transcode-jobs` Storage Queue. Writes to `finished/` and `table-backups/` never enqueue (verified with a negative test).
- **Delivery auth = the topic's system-assigned MI** (D25's no-key discipline applied to Event Grid), holding **Storage Queue Data Message Sender** (send-only) on the storage **account**. Queue scope was tried first and rejected: Event Grid validates MI delivery against the destination `resourceId` (the account) when the subscription is created, and fails with a queue-scoped assignment.
- Message TTL is `-1` (never expires), so a job can't vanish and strand a song in `processing`. The consumer's dequeue-count → poison path (D6, Sprint 7.2) is what ends a job.
- **Message format (the consumer's contract):** the queue message body is a **base64-encoded** Event Grid-schema event (a single object). The blob is identified by `data.url` (`…/raw-uploads/<blob name>`). Live delivery latency was about 60 s.
- Captured in `infra/bicep/eventgrid.bicep` (D39), applied module-scoped, and drift-check is CLEAN.


## D6 — Storage Queue to start, not Service Bus
Service Bus is heavier (ordering, topics, richer semantics) and unnecessary at family scale. Storage Queue is simpler and cheaper. Service Bus is a known upgrade path only if outgrown.

**Dead-letter is app logic, not a queue setting.** Azure Storage Queues have no native dead-letter queue primitive. The "retry + dead-letter → `failed`" behavior promised in Epic 7.2 is **application logic in the transcoder**: track each message's dequeue count, and when it exceeds a configured maximum, move the message to a separate poison/dead-letter queue and flip the record to `failed`. There is no portal toggle for this — do not go looking for one. **This is a concrete upgrade trigger:** Service Bus *does* have a native DLQ with max-delivery-count built in. Needing real dead-lettering without hand-rolled logic — or needing ordering, topics, sessions — is the specific signal that extends D6's "only if outgrown" clause into "outgrown now."

**Implementation note (Sprint 7.2 — the hand-rolled DLQ, live on dev 2026-12-02):** `transcoder/src/consumer.ts`.
- **Retry vs. fail:** a failure is *permanent* if ffmpeg/ffprobe rejected or timed out on the input, or storage gave a definitive 4xx (404 and similar). It flips `failed` at once. Everything else is *transient* (5xx, 408/429, network, MI-token hiccups, 401/403): the message is left for redelivery and the record stays `processing`. Defaulting to transient is safe because every retry is bounded.
- **Bound:** `TRANSCODE_MAX_ATTEMPTS` (default **5**, a Bicep param). The queue's own `dequeueCount` is the attempt number. The last attempt runs non-retryable, so it flips `failed` and the message moves to `transcode-jobs-poison`. A message seen above the max (the process died mid-job repeatedly) goes to poison without running, and its record is flipped `failed` if still `processing`. An unparseable message is poisoned immediately. Poison messages are re-sent byte-for-byte with TTL −1, kept for an operator re-drive (DEVELOPER_GUIDE runbook).
- **Visibility timeout** = the ffmpeg ceiling + 5 min, so a job is never handed to two replicas mid-run.
- **Least privilege (D25):** the app's MI has Message Processor on the work queue and Message Sender on the poison queue, each queue-scoped.
- **Live-verified:**
  - a valid upload → `ready` with no manual step;
  - a corrupt upload → `failed` (permanent, not poisoned);
  - a garbage message → poison queue with `TranscodeDeadLettered` (`message:unparseable`).

  The transient-retry and max-attempts paths are unit-tested (`consumer.test.ts`); they can't be safely induced live.
- **Orphaned finished copy (BACKLOG, decided here):** accepted, not cleaned up. A finished blob is left without a `ready` record only if the record changed between upload and flip. In practice that means an admin deactivated the song mid-transcode, because a duplicate job writes the same deterministic name and leaves the record `ready`. Deleting on conflict could delete a *ready* song's file in the duplicate case. The orphan is a small, unreachable derivative, so safety wins over tidiness.


## D7 — Dev and prod data stores physically separate
Considered sharing one storage account / one queue / one Container App with internal separation (different containers/channels). Rejected for anything holding data: blast radius. A dev mistake must never be able to reach the kids' real songs. Compute/routing may be logically split; Static Web App's built-in staging environment is fine; Container App uses two separate apps. Empty dev resources cost ~nothing.

## D8 — Filename is plumbing; title is metadata
Considered making the blob filename human-meaningful and unique via a timestamp. Rejected as the *uniqueness* mechanism: two same-second uploads collide. Chosen: `{title-slug}_{timestamp}_{shortid}.{ext}` — timestamp is for human readability/sorting during restore, the shortid guarantees uniqueness. Titles live in metadata; two kids can both have a "Dragon Fight." A soft "you already have a song called that" warning is a human nicety, not a storage constraint.

## D9 — Opus preferred, AAC fallback
Opus = smaller, open, great quality-per-KB; plays in modern browsers incl. recent Safari/iOS. AAC/.m4a = max compatibility for older Apple devices. Pick one as the consistent output in Epic 6; keep input allowlist permissive.

*Encoder choice for each format is constrained — see **D27**. Short version: `libopus` for Opus, ffmpeg's built-in `aac` for AAC. Do NOT reach for libfdk_aac "for quality" — it's non-free and breaks D15.*

**Resolution (Sprint 6.1, owner decision): the single output is AAC in an `.m4a` (MP4) container at 160 kbps** — the "fallback" became the default. Reasons: (1) **universal playback** on the devices the kids actually use, including older iPhones/iPads and Safari versions where Opus support is partial or container-dependent — the D13 PWA and the possible Android wrapper both get a format with no "does this device play it" caveat; (2) the size advantage of Opus is irrelevant at family scale (a ~4-minute song is ~5 MB either way at these bitrates, and repeat plays are browser-cached); (3) 160 kbps sits above D27's ≥128 kbps floor, where the built-in `aac` encoder is transparent for this material. ffmpeg invocation: `-map 0:a:0 -vn -sn -dn -map_metadata -1 -map_chapters -1 -c:a aac -b:a 160k -movflags +faststart` (first audio stream only, cover art/metadata stripped — see D32 — and `faststart` so playback begins before the full download). Content type `audio/mp4`. `shared` carries `AUDIO_FORMATS = ['m4a','opus']` + `OUTPUT_FORMAT = 'm4a'` and `Song.format`, so **switching to Opus later is a one-constant change** (plus a re-transcode from the kept originals, D28) — `libopus` stays verified present in the image for exactly that reason.

## D10 — No CDN now
Family-scale repeat plays are handled by browser caching (proper cache headers), which is the real egress saver. CDN is the many-listener-scale upgrade and can be added in front of blob storage later without re-architecting.

## D11 — Auth and pipeline come BEFORE features
Original phase plan put login at the end. Moved to the front: an open upload endpoint on the internet is an unauthenticated write path. The pipeline is proven on a trivial "walking skeleton" before any features exist, so feature bugs and infra bugs are never debugged simultaneously.

*This is the sequencing rule (build order). The matching runtime invariant — "no environment publicly reachable without auth, from first deploy, in every environment" — is **D22**. D11 and D22 cross-link; neither replaces the other.*

## D12 — tenantId everywhere, build single-tenant *(superseded by D19)*
Multi-tenant is deferred (the likely future is more *listeners*, not more tenants). But every record carries a `tenantId` from day one so the eventual soft-tenancy path is a near-free data-model decision, not a brutal rewrite. Never write code that assumes one family.

*This entry is preserved for history. The field is now `libraryId` and the concept "tenant/tenancy" is replaced by "library" throughout — see **D19** for the rename and the reason.*

## D13 — PWA-shaped from the start
The Android Play Store app (if ever built) is a thin wrapper (TWA) around the PWA, not a separate native codebase. Building PWA-shaped now (responsive, manifest, Cache API) costs little and means no replatform later. The Cache API work doubles as the egress-saving local audio cache.

## D14 — Human merges; the agent prepares
The agent branches, pushes, and opens PRs with full descriptions, and surfaces merge conflicts as an agent/human consult (proposes resolutions, human confirms). The merge click itself is human — it's the moment of consequence and a cheap place for a human glance. Same for main→prod.

## D15 — AGPL-3.0-or-later, public repo
The repo is public; the running app is private (login-gated, family-only). License is **GNU AGPL-3.0-or-later**, full FSF text in `LICENSE`. Considered MIT/Apache-2.0 (too permissive — wouldn't force a SaaS fork to share back) and "all rights reserved" (incompatible with publishing the source). Considered plain GPL-3.0 (silent on the network-service case — AGPL's § 13 closes that gap). AGPL costs evaluated and accepted: iOS App Store distribution would be friction (Android via TWA is fine — the documented mobile path); future relicensing requires contributor consent (mitigated by D16). Every source file carries a two-line SPDX header (`Copyright (c) <year> Ray Klundt` + `SPDX-License-Identifier: AGPL-3.0-or-later`); missing headers are a `/wrap-sprint` finding. AGPL § 13 obligates the deployed UI to offer users a link to the corresponding source — handled in the running app (footer link to the public repo) by the time Epic 8 ships.

*The "public repo + committed Dockerfiles" half of this posture has a concrete codec consequence in the transcoder — see **D27** (libfdk_aac is forbidden because its binary form is not redistributable).*

## D16 — Contributor terms: DCO + relicensing grant, no CLA bot
Outside contributions are not expected, but if they arrive, the inbound license matters. Considered: GitHub default "inbound = outbound" (gets us AGPL rights but no relicensing option), a full CLA with a bot like CLA Assistant (overkill for a family repo, adds infra), and a plain DCO (proves authority but does NOT grant relicensing). Chosen: **DCO + an explicit relicensing grant**, both acknowledged by a `Signed-off-by` line and documented in `CONTRIBUTING.md`. Lightweight (no bot, no signed paperwork) and gives the maintainer the option to relicense the whole codebase under any OSI-approved license later without tracking down past contributors. PRs without sign-off don't get merged.

## D17 — Public repo from the first commit; private app
The repository is public from commit one — there is no private window during which "we'll clean it up later." Considered starting private and flipping to public after Epic 0 or after launch; rejected because (a) AGPL's force-open clause only matters if the source is actually available, (b) a "we'll scrub it later" mode invites secrets/family-detail leakage that's permanent in git history once the repo flips, and (c) committing publicly from day one creates the right hygiene reflex from the start. The **app** stays private (login-gated via Entra, family-only) — public source does not change who can listen. Hygiene rules in `docs/DEVELOPER_GUIDE.md` (no secrets, no real Azure resource names, no family-identifying detail) apply from the first commit. Sprint 0.1's acceptance criteria include a hygiene scan and a correct `.gitignore` *before* `git init`.

## D18 — Node 22 LTS, single version across the repo, npm workspaces *(npm-workspaces portion superseded by D34; Node 22 + single-version-everywhere parts remain active)*
Frontend, API, and transcoder all pin **Node 22 LTS**. npm workspaces is the monorepo strategy (Static Web Apps' build pipeline expects npm by default; avoids Epic 2 friction). The binding constraint is Static Web Apps managed-functions, which GA-supports `node:22` (verified 2026-05-24 against `learn.microsoft.com/azure/static-web-apps/languages-runtimes`, last updated 2026-02-25 at the time of verification; the older `apis-functions` constraints page is stale and disagrees — the languages-runtimes page is authoritative). Node 20 is also GA but Node 22 LTS has the longer support runway. Node 24 is preview on standalone Functions and not listed for SWA; not a candidate for pin. One Node version across all packages keeps the local-dev story simple and removes a class of "works on the frontend, fails in CI" bugs.

## D19 — `libraryId` everywhere (renamed from `tenantId`), build single-library; supersedes D12
The application-level field formerly called `tenantId` is renamed to **`libraryId`**, and the concept "tenant/tenancy" is replaced by "library" throughout the app's vocabulary. Reason: "tenant" collides with Azure/Entra terminology (the Entra tenant ID is an unrelated, well-defined Azure concept) and the collision caused real confusion. The new field is purely an application-level label for *which music library / household a song belongs to* — no connection to Entra tenants or Azure subscriptions. Type: plain `string` (no branded type; overkill for now). Default value for the single-library case today: `'slaylist-home'` — generic, not PII, safe to commit. The substance of D12 stands: multi-library is deferred (the likely future is more *listeners*, not more libraries), but every record carries `libraryId` from day one so the soft multi-library path is later additive, not a rewrite. Never write code that assumes one library. The Entra tenant ID retains its real name in any Entra-specific context (e.g., Epic 3 config) — that is exactly the disambiguation this rename buys.

## D20 — Library-scoped authorization now; two-tier admin model deferred
Roles stay exactly as defined: `listener | uploader | admin` — no platform/global admin role is built today. Reason: a vestigial over-powered global role with no second library to administer is dead weight and an InfoSec liability. But every authorization check is written as **"can this person do this *within this `libraryId`*"** from day one, even though `libraryId` is always `'slaylist-home'` today. Never write a check that assumes global cross-library reach. Today's single `admin` is implicitly the admin **of the one library** `'slaylist-home'`. **Deferred design (recorded so the insight isn't lost):** when multi-library is implemented, the `admin` role splits into a **library-scoped admin** (manages one library, cannot see others) and a **platform/global admin** (manages the app across all libraries). That split also requires a library-membership concept (which users belong to which library, in which role) and library-context-aware authorization. The full apparatus is cheaper to build later — once a second library is real — than to carry now for no present benefit. This decision is the auth-side complement to D19: scoping checks off `libraryId` from day one makes the second admin tier later an *addition*, not a rewrite.

## D21 — Owner identity: store stable id + display name + creator-kid as separate fields
A song's "owner" answers three different questions, and conflating them was an early mistake — separated cleanly here. Three fields:
- **`ownerOid`** — the Entra `oid` claim. Stable, opaque, never changes for a given identity. **This is the only field used for authorization** ("can this person delete/modify this song"). Never key authz on a username or display name. The `Oid` suffix makes the source and the authz role explicit and pairs cleanly with the display field.
- **`ownerDisplayName`** — the Entra `preferred_username` claim (often an email/handle). For display only. Never used in any authz decision.
- **`createdByKid`** — optional, free-text application metadata: which kid actually made the song, distinct from which login uploaded it (a parent may upload on behalf of a kid). Answers the "who made it" question, not "who owns the record."

Considered keying ownership on `preferred_username` (rejected: changeable, can collide on rename) and storing only the oid (rejected: every list view would need a token-to-name lookup, or names would never render). Public-repo implication: `ownerDisplayName` values are PII and **never** appear in committed fixtures, seeds, or tests — only fake names there (see `docs/DEVELOPER_GUIDE.md` "Public-repo hygiene"). `ownerOid` is opaque and could theoretically be committed without leaking identity, but the same hygiene rule applies for consistency.

## D22 — No environment publicly reachable without authentication, from first deploy
**Runtime invariant (project-level, every environment, forever):** *No deployed environment ever serves data or content to the public internet without authentication — from the very first deploy, in every environment. Authentication is enforced at the edge (SWA built-in auth) OR at the API (bearer-token validation); one of the two is always present.* (Invariant reworded at Sprint 3.3 — see **Revision** below. The original phrasing, "no environment is ever reachable without authentication in front of it," assumed edge-gating, which the SWA Free SKU cannot do for a *custom* provider.) This is the runtime corollary to D11's sequencing rule ("auth before features") — same spirit, sharper expression. D11 says when to build auth; D22 says what must be true the moment something is deployed. They cross-link; neither replaces the other.

**Why a separate entry, not a clarification under D11:** D11 reads as a build-order rule. The invariant is a runtime/deployed-state rule a future agent must hit when planning *any* deploy in *any* epic — Epic 2's dev deploy, Epic 9's prod deploy, an Epic 10+ new environment. Burying it inside a sequencing-titled entry would put it where future-you wouldn't look.

**The Epic 2 mechanism (Path A′):** Epic 2's deploy ships a `staticwebapp.config.json` that requires authentication on every route via SWA's built-in route gate, using the pre-configured Microsoft (AAD) identity provider as the redirect target:

```json
{
  "routes": [{ "route": "/*", "allowedRoles": ["authenticated"] }],
  "responseOverrides": { "401": { "statusCode": 302, "redirect": "/.auth/login/aad" } }
}
```

Considered (a) "SWA staging environments are anonymous-reachable by default, so accept the gap and close it in Epic 3" — rejected, this is exactly the "ship open, secure later" anti-pattern D11 exists to kill. Considered (b) "pull Epic 3.1 (custom Entra app registration) forward into Epic 2" — rejected as a Path-A′-equivalent that costs more (real Entra portal work, secrets, complicates Epic 2's "just prove the pipeline" mission) to protect a "hello world" page. Path A′ wins: the gate is real, present from the first deploy, configured in code, available on SWA Free tier, and *evolves* — Epic 3 just swaps the redirect target from `/.auth/login/aad` (pre-configured) to `/.auth/login/<custom-provider-name>` (custom Entra app) when the custom registration lands. The gate is never absent; it only strengthens.

**The temporary corollary that makes Path A′ safe (lives until Epic 3.4 supersedes it in place):** The pre-configured AAD provider trusts *any* Microsoft account, not just family members. So the Epic-2-era gate is **authentication-only, not authorization-restricted**. This is acceptable *only because nothing sensitive ships behind it*. Specifically: until Epic 3's role-based authorization is live, no environment may serve anything beyond the trivial skeleton — no song data, no upload, no real content, no real records, no listable lists of anything meaningful. The "hello world" page and the trivial `/api/health` endpoint are the entire allowed surface. If a future sprint tried to land real content before Epic 3 closed authorization, the any-Microsoft-account gap would suddenly matter — so the rule lives as a guardrail in `CLAUDE.md` and as a reviewer check in `/wrap-sprint` until Epic 3.4 closes the gap. **At that point the corollary is superseded in place — rewritten from an active prohibition to a historical note (same pattern this file uses for superseded decisions, e.g. D12 → D19) — NEVER silently deleted.** The parent invariant remains active forever; the corollary remains visible as a record of the Epic 2→3 window. Rationale: a self-deleting guardrail is a risky pattern — it can fire early (3.4 marked done before the swap fully takes) or the removal logic itself can misfire (a later agent strips a rule that should still apply). Supersession-in-place removes both failure modes.

**Applies to prod, too (Epic 9):** Prod's first deploy (`main` → SWA production environment) must already have role-based auth wired (Epic 3 is a prerequisite for Epic 9 — the existing dependency shape in `INDEX.md` reflects this). Prod never gets a Path-A′-style "any-Microsoft-account" gap; it inherits the full Entra app registration + roles from Epic 3.

**Revision (Sprint 3.3 — authentication moved from the SWA edge to the API, via client-side MSAL):** Path A′'s "evolve the edge gate to a custom Entra provider" step assumed custom SWA auth works on Free. It does **not** — the custom `auth` block in `staticwebapp.config.json` is **Standard-SKU only** (Azure's StaticSitesClient rejects it on Free; D26 amended). Because the app is family-only and not being rolled out, we chose not to pay for Standard and instead moved authentication **client-side (MSAL), with the API validating the bearer token itself** (D43). Consequence for this invariant: the static SPA shell is now publicly servable, so authentication sits at the **API** (every `/api/*` data request needs a valid, role-bearing JWT or is rejected), not the SWA edge — which is why the invariant above is reworded to "no *data/content* without authentication, at the edge OR the API." The intent is unchanged and fully preserved: no song, record, or listable list reaches anyone without a valid token. For this project the softening is near-free — the repo is already public (AGPL), so a downloadable SPA shell exposes nothing the source doesn't already. SWA built-in auth on Standard remains the documented later switch (D43); if it is ever made, the edge-gate form of this invariant reactivates automatically.

## D23 — Vitest as the testing framework; soft-mode CI in scaffolding, hardened at Epic 4.1
**Framework:** [Vitest](https://vitest.dev/). It is the Vite-native choice (we use Vite for the frontend per D18), runs the same TS toolchain end-to-end (no separate Babel/Jest config), is fast (ESM-first), and has a familiar API. Considered Jest (older, heavier config, slower on TS, less alignment with Vite) and node:test (too minimal — no watch UI, weaker mocking). Vitest wins on alignment and ergonomics.

**Pinned from Sprint 0.2** — when shared types first land. The first real code is born testable; no retrofit pass. Test files co-located (`*.test.ts` next to the source) unless a package explicitly diverges. Root `package.json` exposes `npm test` running Vitest across all workspaces.

**CI test gate — soft-then-hard:**
- **Epics 0–3 (scaffolding phase, including auth gate): SOFT.** Epic 2's pipeline runs the tests on every push; red/green is visible in the Actions log and on the PR; but a failure does **NOT** block the merge. Rationale: during scaffolding the velocity cost of a hard gate exceeds the protection it offers — there's almost nothing to regress yet. Tests still get written where useful; they just don't gate.
- **Epic 4 onward: HARD.** Failing tests block merge to `develop`. Rationale: Epic 4 is when real, durable code starts landing (metadata model, API CRUD). Regression risk crosses the threshold where tests must enforce, not advise.

**Critical wiring (matches the supersede-in-place discipline of D22):** "flip the CI test gate from non-blocking to blocking" is an **explicit acceptance criterion in Sprint 4.1**, written into the sprint file as a tracked task — NOT a thing relying on agent memory or the soft→hard date being remembered. This neutralizes the only real failure mode of soft-then-harden: forgetting to harden.

*Implementation note (Sprint 0.3 frontend test setup):* component tests in the frontend workspace use **happy-dom** as the DOM environment (`vitest.test.environment: 'happy-dom'`), alongside `@testing-library/react` for rendering and queries. happy-dom was chosen over jsdom for **faster startup and a smaller install footprint**; it is sufficient for Sprint 0.3's skeleton tests (text rendering, link href, fetch mocking). **Reconsider trigger:** if Sprint 8's real UI work hits a DOM API happy-dom doesn't implement (some SVG corners, certain CSSOM features, edge cases of form validation), flip to jsdom. The flip costs a re-run of every then-existing frontend test against the new environment to catch regressions — non-trivial after Epic 8 lands, cheap before. So: catch it the moment a happy-dom-shaped test failure looks DOM-emulator-related, not weeks later. API workspace tests use Vitest with no DOM environment (Node-only handler functions). Versions pinned via `pnpm-lock.yaml`; ranges in workspace `package.json` files.

*Implementation note (Sprint 0.4 follow-up, 2026-05-24 — Dependabot triage):* happy-dom range bumped from `^15.0.0` to `^20.0.0` (resolved 20.9.0) to remediate three CVEs: **CVE-2025-61927** (Critical — script-evaluation RCE, fixed in 20.0.0), **CVE-2026-34226** (fixed in 20.8.8), **CVE-2026-33943** (fixed in 20.8.9). Breaking changes from v15→v20 reviewed and judged inert for this codebase: v16's parser refactor doesn't affect role/text-based testing-library queries; v17–v19's ESM-only posture matches our `"type": "module"`; v20's headline change — JavaScript evaluation **disabled by default** — is the CVE-2025-61927 fix itself and is safe because our component tests never depend on happy-dom executing `<script>` tags. All 12 tests pass post-bump. The Reconsider trigger above is unchanged.

## D24 — Application Insights as the single failure-observability sink, wired in Epic 1
A budget alert (Epic 1.1) is *cost* observability. **Failure** observability is a separate concern: when a transcode fails, when the queue dead-letters, when the API returns 500, when the deploy errors — where does the human see it? Without an answer, Epic 6/7's reviewer line "a failed transcode produces a diagnosable signal" is unenforceable. Decision: **a single Application Insights instance per environment, wired in Epic 1 alongside the budget alert**, fed by SWA managed functions, the Container App transcoder, and Storage diagnostics. One sink, one place to look. Ingestion cost is trivial at family scale (within or just over the free-tier ingestion quota). Considered separate logging per component (rejected: triples the lookup effort during an incident) and "log to stdout, debug via container logs" (rejected: stdout doesn't follow Storage Queue dead-letter paths, doesn't surface SWA function failures cleanly, and isn't queryable). App Insights' KQL across all three sources is the right shape. Update Epic 6/7 reviewer checks so "diagnosable signal" is verifiable specifically against the App Insights query, not as a vague claim.

**Implementation note (Sprint 6.1 — the transcoder leg):** the transcoder emits **custom events** (`TranscoderStarted`, `TranscodeStarted`, `TranscodeSucceeded`, `TranscodeFailed`, `TranscodeSkipped`) through a small hand-rolled sender (`transcoder/src/telemetry.ts`) that POSTs to the connection string's `{IngestionEndpoint}v2/track`, rather than the App Insights / OpenTelemetry SDKs. Reason: the SDKs **auto-instrument outbound HTTP**, and every storage call's URL embeds the blob name — i.e. the title slug (D8/D32) — so auto-collected dependency telemetry would leak PII by default. The hand-rolled sender sends only an explicit, allowlisted property set (`songId`, `libraryId`, `reason`, `detail`, `mode`, `revision`, `ffmpegVersion` + numeric measurements), enforced at runtime by `pick()`. Sending never throws (a telemetry outage can't fail a transcode). The connection string reaches the app as a Container App **secret** (`appinsights-connection-string`, read from the App Insights resource in `containerapp.bicep` at deploy time — never in the repo/image/outputs). Verified live 2026-12-01: events land in `customEvents` with `cloud_RoleName = slaylist-transcoder`. The failure query lives in `docs/DEVELOPER_GUIDE.md` "Observability".

## D25 — Storage auth posture: connection string for SWA managed-functions API; Managed Identity for the Container App (platform-forced split)
This is platform-forced, not a preference: per MS Learn `azure/static-web-apps/apis-functions` (verified 2026-05-24), Managed Identity is **available for "bring your own functions" but NOT for managed functions**. Our architecture uses managed functions (D18 + D22's Path A′ both depend on it). The same shared-platform constraint that blocks Managed Identity also blocks **Private Endpoints / VNet integration** for outbound calls from SWA managed functions — both require a per-tenant network/identity plane that the shared SWA managed-functions runtime doesn't expose. This second consequence is the foundation D36 (App Insights public-network-access posture) rests on; recording it here so D25 is the canonical source for "what SWA managed functions can and can't do." So:

- **The SWA managed-functions API reads/writes Blob + Table Storage via a connection string** stored in SWA application settings and mirrored as a GitHub Actions secret for CI. Never in code, never in committed config files. From Epic 1.3 forward, the storage account connection string is a real managed secret — this raises the operational stakes of the existing "secrets never in code or in the repo" guardrail (`CLAUDE.md`) from academic to load-bearing.
- **The Container App transcoder uses Managed Identity** to read raw blobs, write finished blobs, and update Table Storage records. No connection string in the transcoder. RBAC role assignments (Storage Blob Data Contributor, Storage Table Data Contributor, scoped to the dev/prod storage account as appropriate) land at Container App creation.

Future path (deferred, see BACKLOG): **bring-your-own functions** is the documented migration to "Managed Identity everywhere," eliminating the connection-string secret entirely. Not now — it costs (Standard tier + a separate Functions resource to manage) and the connection-string posture is well-understood. Cross-references: D7 (dev/prod stores physically separate — the connection string is therefore environment-specific, never shared), D22 (the secret is part of the deploy artifact's configuration, set via SWA app settings).

**Implementation note (scope of the MI half — added at Sprint 1.5 close):** The MI side of this posture applies to **any Azure resource writing/reading storage from inside Azure**, not just the Container App transcoder. Specifically: **Event Grid system topics** use system-assigned MI for queue delivery (Sprint 1.5 creates the topic + MI; Sprint 7.1 grants `Storage Queue Data Message Sender` RBAC paired with subscription creation). Any future workload that touches storage from an Azure resource that supports MI inherits the same pattern: system-assigned MI + scoped RBAC role(s) on the storage account, never a SAS token, never the storage account key. The "connection-string is for SWA managed functions only" carve-out exists because SWA managed functions are the one platform-shared exception where MI isn't available; everywhere else, MI is the rule.

**Implementation note — MI auth path verified end-to-end on 2026-12-01 (Sprint 6.1; deferred from Sprint 1.4).** The real transcoder (`DefaultAzureCredential` → the Container App's system-assigned MI; only `STORAGE_ACCOUNT_NAME` on the app, no key/connection string) read a real uploaded raw blob's properties + bytes, wrote the finished `.m4a` to `finished`, and ETag-conditionally merged the `Songs` record to `ready` — first attempt, **no 403**, so the Sprint 1.4 RBAC (Blob Data Contributor + Table Data Contributor at storage-account scope) is confirmed at the data plane, not just the IAM blade. The D25 config scan of the live app is clean: env = `STORAGE_ACCOUNT_NAME` + `APPLICATIONINSIGHTS_CONNECTION_STRING` (secretRef); the only secret is the App Insights connection string (a telemetry credential, not storage). Sprint 6.1 also added a third MI role — **Storage Queue Data Reader on the `transcode-jobs` queue only** — so KEDA's queue scale rule authenticates as the MI too (`identity: 'system'`; see D4 note).

## D26 — SWA Free tier for both dev and prod now; bumping to Standard for a custom domain is Epic 9's explicit decision
**Both dev and prod on SWA Free for now.** Reasons: zero cost; no dev/prod config divergence; verified-sufficient for the architecture we built (Path A′ gate uses `routes` + `responseOverrides`, both Free-tier features; managed functions support `node:22` on Free per D18). Considered Standard for both (rejected: $9/mo × 2 = $216/year, all to enable features we don't need yet) and Free-dev + Standard-prod (rejected: introduces config divergence between environments, the exact thing D7 told us to avoid for data stores and that the same principle argues for here).

**Standard tier unlocks (most of which we don't need yet):** custom domains, `networking.allowedIpRanges`, bring-your-own functions, restricted-access preview environments, **and custom authentication (a custom Entra `auth` block — see Correction below)**. Of these, **custom domain** is the realistic future trigger — "kids type a memorable URL" rather than "kids type the *.azurestaticapps.net default." That's a real family-UX feature, not a vanity item.

**Epic 9 owns the custom-domain decision explicitly.** Sprint file flags it as a known future fork ("accept the *.azurestaticapps.net URL for prod OR bump prod SWA to Standard for a custom domain"), not something discovered mid-sprint. If chosen, the bump is prod-only — dev stays Free. The dev/prod config-divergence cost is acceptable in that specific case because dev never needs a custom domain.

**Correction (Sprint 3.3 — custom auth is Standard-only; learned the hard way):** The unlock list above originally missed one: **custom authentication** (supplying your own Entra app via the `auth` block in `staticwebapp.config.json`) is **also Standard-only** — Free offers only the pre-configured, any-Microsoft-account providers. This surfaced at Sprint 3.3 deploy-time (Azure's StaticSitesClient rejected the config on Free: *"the auth configuration … is only supported on the Standard SKU"*), exactly the class of platform claim the **verify-don't-assume** discipline (D18/D27/D34/D36/D37) exists to catch *before* deploy — add "custom SWA auth needs Standard" to that checklist. This decision still holds (we stay on Free): family auth moved **client-side to MSAL** with API-side token validation instead of the SWA edge gate (D43). The custom-domain fork at Epic 9 is unchanged — and if prod ever goes Standard for a domain, SWA built-in auth becomes available there as a bonus.

## D27 — ffmpeg codec licensing — libfdk_aac is forbidden
**Title chosen for findability:** a future agent reaching for `libfdk_aac` (the well-known "higher-quality AAC encoder") needs to land on this entry *before* they add it to the Dockerfile. Burying the prohibition inside D9 (titled around the Opus-vs-AAC *format* choice) wouldn't catch them — they're not necessarily re-reading D9 when they're picking an encoder. So this entry stands alone and is titled after the trap.

**Allowed encoders:**
- **Opus output → `libopus`.** BSD-licensed; ships in every standard ffmpeg distribution; fully compatible with AGPL (D15).
- **AAC fallback output → ffmpeg's built-in `aac` encoder.** LGPL; ships in every standard ffmpeg distribution; fully compatible with AGPL.

**Forbidden: `libfdk_aac`.** It is the higher-quality AAC encoder in theory, but it is **non-free**: building ffmpeg with it requires `--enable-libfdk_aac --enable-nonfree`, and the resulting binary is **not redistributable**. Our Dockerfile is committed to a **public** repository (D15) — shipping a non-redistributable binary recipe in a public repo collides directly with the AGPL/public-repo posture. The "quality gap" argument for libfdk_aac is real only at low bitrates (≤64 kbps); at the bitrates we'll use for family music playback (≥128 kbps stereo, decided in Sprint 6.1), the built-in `aac` encoder is sonically indistinguishable. The trade we are *not* making: a few percent of quality at very low bitrates we won't use in exchange for breaking a load-bearing licensing constraint.

**Practical consequence for the Dockerfile (Sprint 6.2):** any standard ffmpeg base image (Debian-based, Alpine-based, or community images like `jrottenberg/ffmpeg` without the `nonfree` variant) is fine. Specifically: **do NOT use any image variant tagged `nonfree`, `gpl-nonfree`, or that documents libfdk_aac as enabled.** Sprint 6.2 verifies the chosen image actually includes the built-in `aac` encoder (and excludes libfdk_aac) with `ffmpeg -encoders` — the same kind of platform-specific verification D18 did for SWA's Node runtime; "ffmpeg has aac" (general fact) is not the same checkable claim as "our image has aac" (specific fact).

**Cross-references:** this entry sits at the intersection of three decisions and is reachable from each:
- **D4** (Container App with ffmpeg in the image) — establishes that ffmpeg ships in a container image we control; D27 constrains *which* ffmpeg.
- **D9** (Opus preferred, AAC fallback) — establishes the formats; D27 names the encoders for each.
- **D15** (AGPL-3.0-or-later, public repo) — establishes the licensing posture that makes libfdk_aac unshippable; D27 is the concrete codec consequence.

**Verification (Sprint 6.1, folding 6.2):** the image is `node:22-bookworm-slim` (digest-pinned) + Debian bookworm's `ffmpeg` package from `main` (built without `--enable-nonfree`). A `RUN` guard in `transcoder/Dockerfile` **fails the build** unless the built-in `aac` and `libopus` encoders are present and `libfdk_aac` is absent — so this is re-verified on every image build, not once. First verified build: `ffmpeg version 5.1.9-0+deb12u1`; encoders `aac`, `opus` (native), `libopus`; no `libfdk_aac`. Recorded in `docs/VERSIONS.md`.

## D28 — Originals kept indefinitely; raw-uploads area IS the canonical archive (overrides the BACKLOG "lean discard" lean)
**Originals are retained forever.** The raw uploaded file is the kids' actual creation; everything downstream (transcoded Opus/AAC, metadata records, derived previews) can be regenerated from it. The transcoded copies cannot regenerate the original. Discarding originals is a one-way door that loses irreplaceable family work the moment a transcode regression, a format change, or a quality-bump motivation lands. Storage cost at family scale is pennies (~10 users uploading occasionally — even hundreds of uploads at ~10 MB each is well under $1/month on Blob Storage Hot tier; orders of magnitude less on Cool/Archive tiers if ever needed).

**Hard guardrail derived from this decision:** the **`raw-uploads` blob area is the canonical archive, NOT transient staging.** No future agent writes a "clean up old raw-uploads" maintenance job, a TTL/lifecycle policy that auto-deletes raw blobs, or a "since the song is `ready`, the raw is unneeded" pruner. That would be deleting the only originals. Lifecycle rules on `raw-uploads`, if any are ever added, are tier-transition only (Hot → Cool → Archive for cost optimization), **never** deletion-class rules. Reflect this in Sprint 1.3's storage account configuration and in `docs/ARCHITECTURE.md`'s description of the raw-uploads area.

Considered (the previous "lean discard" framing): discard raw after successful transcode to save storage. Rejected on the cost/benefit inversion: tiny ongoing cost for keeping vs. irrecoverable loss for discarding, with no operational benefit at family scale. Revisit only if storage ever becomes a material cost line item (estimated: thousands of multi-hundred-MB uploads — not a realistic family-scale scenario).

Cross-references: **D3** (Table Storage as metadata only; the audio file itself is in blob and now explicitly archival), **D8** (filename format is plumbing; the song title lives in metadata — the archive filename's title-slug is for restore readability, the canonical identifier is the shortid), **D33** (Table Storage backup — same "don't lose the kids' stuff" posture extended to metadata).

**Implementation note (scope clarification — added at Sprint 1.5 close):** D28's prohibition targets **automated/scheduled deletion paths**: lifecycle rules, cleanup jobs, programmatic pruners, "since the song is `ready` the raw is unneeded" reapers, anything that runs without an operator at the keyboard. **One-off operator-driven verification operations that upload + immediately delete clearly-marked test artifacts are NOT in scope** — these have an operator present at decision time, run once, leave nothing behind. Sprint 7.1's blob-event-trigger verification is the canonical example: an operator uploads a `_test-event-trigger-<YYYYMMDD-HHMMSS>.txt` artifact to `raw-uploads`, confirms a message lands on the `transcode-jobs` queue, then deletes the test artifact in the same operator session. The `_test-*` prefix marks it as system-internal so `/wrap-sprint`'s D28 check can whitelist the pattern explicitly. *(Sprint 6.4: the transcoder's blob-name guard now accepts the leading `_`, so a `_test-*` raw blob can also run through a transcode end to end — D51.)* If test-artifact buildup ever becomes noticeable (multiple operators / repeated verification runs / forgotten cleanups), formalize a discrete `_test-*` cleanup procedure or move verification to a different storage account — do NOT add a lifecycle rule that pattern-matches `_test-*` (that would be the foot-gun shape D28 forbids).

**Implementation note (Sprint 7.3 — test songs uploaded through the UI):** the `_test-*` carve-out above can't cover them. The app builds the blob name from the title slug, which drops a leading `_`, so a UI upload never carries the `_test-` prefix. Such originals are therefore **kept**, like any other raw. The operator **deactivates** the test songs (`state=deactivated`, hidden from the list, D45) instead of deleting anything. A few KB of kept test originals is the accepted cost. A deletion path keyed on titles would be exactly the shape D28 forbids.

## D29 — TypeScript strict mode pinned from Sprint 0.2 (root tsconfig: `strict: true` + `noUncheckedIndexedAccess: true`)
The single highest-leverage TypeScript configuration. Without `strict: true` from day one, the codebase accumulates implicit `any`s, null/undefined hazards, and silent unchecked-cast bugs that are expensive to retrofit (every offending site has to be tightened individually under the pressure of "now the build is broken in 47 places"). `noUncheckedIndexedAccess: true` is the second-highest-leverage flag — it catches `array[i]` being possibly `undefined`, which is exactly the bug class that produces "works in dev, NPE in prod with one specific data shape" failures.

**Pinned in the root `tsconfig.json` at Sprint 0.2** when the workspaces structure first lands. All workspaces (`/shared`, `/frontend`, `/api`, `/transcoder`) extend the root via `"extends": "../tsconfig.json"`; no workspace overrides these two flags downward without an explicit reviewer-approved exception (and a comment explaining why).

Considered: leaving strictness off "for scaffolding speed" — rejected, the speed gain is illusory (you write the same code; strict mode just tells you which assumptions are wrong, sooner). Considered: `strict: true` only, not `noUncheckedIndexedAccess` — rejected, the second flag's bug class is exactly the kind that hides in family-scale dev data and surfaces with real users. Cheap to add now; expensive to retrofit.

## D30 — Azure deploy auth via GitHub Actions OIDC federation; NO long-lived service-principal client secret
The deploy credential is the highest-blast-radius secret in CI: it has permission to write to Azure resources. Stored long-lived in GitHub Secrets (the classic "service principal + client secret" pattern), it is a single value that — if leaked, forgotten, or rotated incorrectly — can be replayed indefinitely.

**Use OIDC federation instead.** A dedicated Entra app registration is created for deploy with **federated credentials** keyed to this specific GitHub repository and branch (e.g., `repo:rayklundt/slaylist:ref:refs/heads/develop` and `repo:rayklundt/slaylist:ref:refs/heads/main`). At deploy time, GitHub Actions presents a short-lived OIDC token; Azure validates it via the federation; the workflow gets a short-lived access token scoped to the granted RBAC. **No client secret is ever stored in GitHub Secrets.** Nothing to leak, nothing to rotate.

**Public-repo amplification:** for a public repo, a leaked client secret would be the kind of incident that requires immediate rotation under pressure. OIDC removes the artifact that could leak.

Considered: classic SP + client secret (rejected — high-blast-radius long-lived credential, modern Azure docs explicitly recommend OIDC for new setups since 2022). Considered: SP + certificate auth (rejected — still a long-lived credential to manage; OIDC is strictly better). Free, supported, MS-recommended.

**RBAC scope on the federated identity:** Contributor on the dev resource group (Epic 2); Contributor on the prod resource group (Epic 9). NEVER subscription-scope. Cross-references: **D7** (dev/prod separation — the federation has two role assignments, one per RG, not one over both), **D25** (different scope: D25 is runtime app→storage auth; D30 is CI/CD deploy auth — both follow the "no long-lived secret if avoidable" principle).

*Implementation note (Sprint 2.1): the OIDC identifiers — `AZURE_CLIENT_ID` / `AZURE_TENANT_ID` / `AZURE_SUBSCRIPTION_ID` — are stored as GitHub **secrets**, not repo **variables**, even though they are not secrets by the OIDC security model (security is the federation + RBAC, not hiding the IDs; Microsoft's docs normally use variables). Reason: on a **public** repo, GitHub masks secrets in Actions logs but does NOT mask variables, so storing the IDs as secrets prevents an accidental `echo`/verbose-tool dump from turning a tenant/subscription ID into a permanent public recon breadcrumb. This is cautious defense-in-depth (consistent with D17's public-repo threat-model framing), NOT a correctness requirement — `azure/login@v2` consumes them identically as `secrets.*`. The bootstrap script (`scripts/bootstrap-deploy-identity.ps1`, D41) sets all five values as secrets; `gh variable list` stays empty. The IDs do not disappear entirely (the federated-credential subject embeds the public repo name; a tenant ID is sometimes inferable) — this closes the easy exposure (variable list + unmasked logs), not every breadcrumb.*

*Implementation note (Sprint 2.1): **one deploy app per environment, not one shared app** (resolving the one-vs-two question). The bootstrap script (D41) names the app `slaylist-github-deploy-<env>`, so dev and prod are SEPARATE identities — the dev app holds Contributor on the dev RG only, the prod app (Epic 9) on the prod RG only. Why not one shared app: with OIDC, the federated credential gates *which branch can authenticate*, but once authenticated the token carries the app's full RBAC. A single app with both RGs would let a `develop`-branch run obtain a token with prod access — so a compromised/malicious develop run (bad PR, supply-chained action) could deploy to prod. Separate apps make that structurally impossible (the dev identity has zero prod RBAC). The cost is one extra app registration; the gain is real blast-radius containment, which matters most on a public repo where `develop` sees frequent, less-scrutinized merges. Consistent with D7 (dev/prod isolation).*

*Implementation note (Sprint 2.2 — **supersedes the "branch" framing in the two notes above**): the federated credential is keyed to a GitHub **environment**, not a branch. Subject is `repo:<owner>/<repo>:environment:<env>` (e.g. `…:environment:dev`), NOT `…:ref:refs/heads/develop`. WHY: branch-keyed federation meant the deploy workflow could only authenticate when running on `develop`, which made it impossible to test a deploy from a feature branch without a temporary credential. Environment-keyed federation decouples deploy-trust from branch: GitHub mints an OIDC token with the `environment:<env>` subject whenever a job runs `environment: <env>`, and a **GitHub environment deployment-branch policy** controls which branches may use it — **ANY branch for `dev`** (so deploys can be tested from any feature branch), **only `main` for `prod`** (the prod gate). Combined with the two-app split, this is the clean dev-permissive / prod-locked model. **Secrets are ENVIRONMENT-scoped** to match (`gh secret set --env <env>`), so a deploy job (`environment: <env>`) gets exactly its env's secrets and nothing else — a fresh bootstrap creates env-scoped secrets directly (no repo-secrets-then-migrate). The bootstrap script (`scripts/bootstrap-deploy-identity.ps1`, D41) creates the environment + branch policy + env-scoped secrets and removes any superseded branch credential / repo-scoped secret. Still OIDC, still no stored long-lived secret, still per-env two-app (D7). The federated-credential subject no longer embeds a branch, but still embeds the public repo name (the breadcrumb caveat from the secrets note is unchanged).*

## D31 — Public-repo GitHub hardening baseline: secret scanning, push protection, Dependabot, CodeQL — all enabled at Sprint 0.1
Public repos get a set of free GitHub security features that are negligent to leave off:

- **Secret scanning** — detects committed secrets across many providers; alerts on history scans and ongoing pushes.
- **Push protection** — *blocks* secrets at `git push` time before they reach GitHub. This is the critical control: it prevents the permanent-history nightmare that `git filter-repo` after-the-fact only partially mitigates on a public repo (mirrors, forks, indexers may already have the secret).
- **Dependabot security updates** — auto-PRs for dependencies with known vulnerabilities. Per D15/D17 the repo is public and the dep graph is visible; published vulnerabilities apply to us as fast as anyone else.
- **CodeQL code scanning** — SAST for TypeScript; free on public repos; default config is sufficient for our surface.

(Dependabot *version* updates — regular non-security dep refresh — is recommended but optional; can be enabled when dep churn becomes painful to manage manually.)

**Enabled at Sprint 0.1** in the same human-executed pass that creates the repo and configures branch protection — these settings have no meaningful cost (free, near-zero ongoing noise at this scale) and the cost of *not* having push protection is "a secret might already be in your history and you don't know yet."

**IS-4 pair:** the 0.1 guide includes a one-step post-push verification — `gh secret-scanning` (or the equivalent UI check) immediately after the first push, confirming GitHub agrees no secret was detected. If anything is flagged, rotate immediately and remove from history.

Cross-reference: **D17** (public repo from commit one) — these features ARE part of "public repo done right"; not enabling them is a partial implementation of D17.

*Implementation note (Sprint 0.1 close-out):* secret scanning, push protection, and Dependabot security updates enabled successfully at Sprint 0.1. **CodeQL default-setup returned HTTP 404** because GitHub's default-setup endpoint requires detected source languages to configure, and the Sprint 0.1 initial commit is markdown-only. CodeQL retry is tracked as an explicit Sprint 0.2 acceptance criterion (once TypeScript code lands, the endpoint will recognize a language and configure). D31's baseline is unchanged — all four features are required; one is just enabled one sprint later than originally planned.

*Resolution (Sprint 0.2 post-merge):* CodeQL configured successfully against the post-merge develop branch (TypeScript detected). **The correct HTTP verb is `PATCH`, not `PUT`** — the Sprint 0.1 and Sprint 0.2 retry attempts both used PUT, which 404'd for two compounded reasons: (1) Sprint 0.1's repo had no language for the endpoint to recognize anyway, and (2) the verb was wrong even when the language existed. The correct command is:
```
gh api -X PATCH repos/rklundt/SLAYList/code-scanning/default-setup \
  --input <(echo '{"state":"configured","query_suite":"default"}')
```
Verified state: `gh api repos/rklundt/SLAYList/code-scanning/default-setup --jq '.state'` returns `"configured"`. Initial CodeQL scan run queued automatically on configuration. **D31 baseline now 4/4 complete.**

## D32 — No PII in logs: log `ownerOid` not `ownerDisplayName`; log `songId` not `title`; sanitize ffmpeg stderr
D24 made Application Insights the failure-observability sink. Once data lands in App Insights, it is indexed, queryable, retained per the ingestion plan, and difficult to selectively remove. So the "what goes in the log" rule must be tight *before* the first log line.

**Three concrete leak channels at family scale:**

1. **`ownerDisplayName`** — the Entra `preferred_username`, typically an email or handle. PII by D21's explicit framing. **Log `ownerOid` instead** (opaque, non-PII, sufficient for tracing). If a human investigating an incident needs the display name, they can join `ownerOid` to the Table Storage record manually — never put the display name in the log line itself.
2. **Song `title`** — kids name their songs things like "Sophia's Song," "Mom's Birthday Beat," "Ethan vs the Dragon." Titles will contain real first names, family member references, occasional location/event hints. **Log `songId` instead** (uuid-like, non-PII). Same join-at-investigation-time pattern as above.
3. **ffmpeg stderr** — the transcoder captures ffmpeg stderr for diagnostics, but ffmpeg embeds the *input filename* in nearly every line of its output, and the input filename is built from `{title-slug}_{timestamp}_{shortid}.{ext}` (D8). So the title-slug PII rides the stderr capture straight into App Insights. **Two acceptable mitigations** (Sprint 6.1 picks one):
   - **(a)** the transcoder downloads the raw blob into a local path named after the `songId` (not the human filename), runs ffmpeg against the songId-named local file, and renames the *output* to the human-readable finished name at write-to-finished time. ffmpeg's stderr only ever sees the songId.
   - **(b)** the transcoder captures ffmpeg's stderr to memory, substitutes the input filename with the songId in every captured line, then emits the sanitized text to App Insights. The raw stderr never reaches App Insights.

(a) is cleaner — eliminates the leak channel rather than filtering it — and is the recommended default; (b) is acceptable if some upstream constraint requires the human filename for the actual ffmpeg invocation.

   - **Chosen (Sprint 6.1): mitigation (a), plus (b) as defense in depth.** The transcoder downloads into a per-job work dir named `slay-<songId>-<random>` as `<songId>.<ext>`, so ffmpeg/ffprobe only ever see songId paths; the human-readable name exists only as the blob name. Captured stderr is *additionally* sanitized (work-dir path → `<work>`, capped at 2,000 chars) before it can ride into a `TranscodeFailed` `detail`. Two further PII channels closed at the same time: `-map_metadata -1 -map_chapters -1` strips ID3/container tags (titles, artist names) from the output file, and `-loglevel error -hide_banner` keeps routine stderr empty. Telemetry is explicit-field only (D24 note — the SDK auto-instrumentation path was rejected because blob URLs carry the title slug), and errors are reduced to `<stage>:<status>:<code>` — never `err.message`, which for storage errors embeds the request URL. A test with a name-bearing canary blob asserts the name never appears in any emitted event.

**Operational guardrails (also in `CLAUDE.md`):** never use a logging helper that takes "an object" and serializes everything — always log explicit fields, so PII fields can't ride in by default. The `/wrap-sprint` InfoSec check verifies no log statement passes `ownerDisplayName` or `title` (or any field path ending in those) into App Insights telemetry.

Cross-references: **D21** (ownerDisplayName declared PII; the canonical anchor), **D24** (App Insights is the sink), **D7** (dev/prod separate — even dev App Insights gets the same discipline; we do not "relax in dev" because the same code ships to prod).

## D33 — Table Storage backup: nightly export to a separate blob container in the same storage account
Blob Storage has soft-delete + versioning (Sprint 1.3) — accidental deletes and overwrites of audio are recoverable within the retention window. **Table Storage has neither.** No native versioning, no native point-in-time restore. If a bug deletes records (e.g., a faulty cleanup script, a runaway delete-all-where-state=failed query), or if a metadata corruption hits, recovery requires a backup we took ourselves.

**Decision: nightly export of the entire Song table to a `table-backups` blob container in the same storage account.** Implementation in Epic 4 (when the table actually has records to back up — see new Sprint 4.4). Export format: JSON Lines (one record per line) — append-only, easy to diff between days, easy to re-import. Cost at family scale: trivial (a few KB to a few MB per day, retained for a small window).

**Why same storage account, not a separate one?** The realistic recovery scenario at this scale is "bug deleted records" or "operator mistake," not "storage account compromised/deleted." For the latter, a *separate-account* backup is what's needed — that's documented in BACKLOG as a future enhancement (already there). Same-account backup is the right scope now; cross-account is the upgrade.

**Retention:** keep 30 days of nightly backups by default (≈30 small files); tunable in Sprint 4.4 acceptance. Older backups auto-prune via a lifecycle rule on the `table-backups` container — this lifecycle rule deletes *backups* and is fine; it does NOT contradict D28 (which forbids lifecycle deletion on `raw-uploads` specifically).

**Restore procedure documented in `docs/infra` notes at Sprint 4.4 close-out:** how to import a backup file back into the live Table — so a future panicked operator has a checklist, not an improvisation pass.

Cross-references: **D3** (Table Storage as metadata store), **D7** (dev/prod separate — each environment backs up its own table independently), **D28** (originals kept — D33 extends "don't lose the kids' stuff" from audio to metadata).

## D34 — pnpm + pnpm workspaces (supersedes D18's npm choice)
**Switch:** the monorepo uses **pnpm 11.3.0** (pinned via `package.json` `packageManager` field, corepack-compatible) with `pnpm-workspace.yaml` defining the four packages. D18's Node 22 pin and single-version-everywhere principle stand unchanged; only D18's *npm* choice is superseded. Internal workspace deps use the `workspace:*` protocol.

**Benefits accepted (the reason):** pnpm's strict dependency resolution (prevents phantom-dependency bugs — a workspace can only import what it explicitly declares); content-addressable store (faster CI installs at scale); cleaner workspace UX via `workspace:*`; deterministic `pnpm-lock.yaml` distinct from `package-lock.json`.

**Cost accepted (not soft-pedaled):** D18 chose npm specifically to avoid Epic 2 SWA-build friction — SWA's Oryx auto-detects `package-lock.json` and runs `npm ci` for free. With pnpm, Sprint 2.2 takes on extra config — either configure SWA build for pnpm (via `BUILD_FLAGS` to install pnpm before Oryx's npm step), OR install pnpm in the GitHub Actions workflow and bypass Oryx's npm step entirely. D34 is not "D18 was wrong" — it's "we're accepting the cost D18 declined, in exchange for pnpm's benefits."

**Verification is load-bearing, not a formality:** Sprint 2.2 acceptance includes a concrete "verify pnpm + SWA Oryx build works end-to-end on the actual dev SWA deploy" item. If the build proves more painful than expected, that verification is the documented reconsider-point — better caught at Sprint 2.2 than mid-deploy. Same skepticism discipline as D18's SWA-runtime verification and D27's codec verification.

**Implementation notes (from Sprint 0.2 execution):**
- **pnpm requires a filesystem with symlink support.** NTFS on Windows; ext4/APFS on Linux/macOS. exFAT, FAT32, and certain SMB shares fail `pnpm install` with `EISDIR: illegal operation on a directory, symlink ...`. Move the working tree to a supported filesystem rather than reaching for `node-linker=hoisted` (which discards the strict-resolution benefit that justifies D34).
- **pnpm 11 moved most settings out of `package.json`** into `pnpm-workspace.yaml`. Examples in this project: `allowBuilds.esbuild: true` (controls which packages may run postinstall scripts; esbuild needs to install platform-specific native binaries for Vitest). See <https://pnpm.io/settings>. Older `pnpm.onlyBuiltDependencies` in package.json is silently ignored by pnpm 11.
- **Pinned version:** pnpm 11.3.0. Avoid 9.x — it has known Windows install bugs around `@types/node` hoisting that 11.x fixed and (importantly) gave clearer error diagnostics for, including the exFAT-symlink detection above.
- **CI:** `pnpm install --frozen-lockfile` (the pnpm equivalent of `npm ci`) — Sprint 2.2 acceptance.

Cross-references: **D18** (Node 22 pin remains active; only the npm-workspaces portion of D18 is superseded), **Sprint 2.2** acceptance (load-bearing pnpm+SWA build verification), **`docs/DEVELOPER_GUIDE.md`** "Filesystem requirements" section (operationalizes the NTFS/symlink requirement).

**Implementation note (Sprint 2.2/2.3 — pnpm + SWA build/deploy verified end-to-end on the dev SWA, 2026-06-05):** chose **option (b)** — install pnpm in CI, bypass Oryx entirely. The workflow runs `actions/setup-node@v4` (Node 22) **before** `pnpm/action-setup@v4` with `standalone: true`: pnpm 11.3.0 needs Node ≥22.13, but `pnpm/action-setup` is a JS action running under the runner's default Node 20, so `standalone: true` installs `@pnpm/exe` (bundles its own Node) to dodge `ERR_PNPM_UNSUPPORTED_ENGINE`. Build is `pnpm -r run build`; the deploy ships pre-built artifacts (no Oryx). **SWA managed-functions packaging — load-bearing gotcha (Sprint 2.3):** the deployed API needs a **flat, real `node_modules`** (npm-style), NOT pnpm's symlinked `.pnpm` farm. The symlinks do NOT survive StaticSitesClient's zip→upload→backend-extract, so `@azure/functions` is unresolvable on Azure and the host registers **zero functions** — yet the deploy still reports "succeeded" (silent failure; the only signal is an empty `…/functions` list on the SWA resource). The assemble does an isolated `pnpm install --prod --node-linker=hoisted --ignore-workspace` into `api/__deploy`; `--ignore-workspace` forced removing the (unused) `@slaylist/shared` runtime dep — re-adding it in Epic 4 needs bundling/injection (see BACKLOG "Emergent"). Dead-ends recorded so they aren't re-tried: `pnpm deploy --legacy` plants a self-referential symlink to the source tree (drags ~165MB into the zip → "An unknown exception has occurred"); modern injected `pnpm deploy` needs repo-wide `inject-workspace-packages`. `@azure/functions` pinned exact `4.16.0` so the lockfile-bypassing isolated install is reproducible. Full diagrams + the six-fix table live in `docs/DEPLOYMENT_FLOW.md`.

## D35 — Azurite required for local Azure Functions dev (storage health check trap)
**Title chosen for findability:** a future contributor running `pnpm dev` will see func's health-check warnings ("Unable to create client for AzureWebJobsStorage") and may not realize *the entire dev stack will crash within a couple of minutes* if storage isn't reachable — even for HTTP-only Functions that don't actually use storage. Discovered the hard way in Sprint 0.3 verification: the previous dev attempt looked fine for a moment, then both API and frontend exited as `concurrently --kill-others-on-fail` killed the stack after func gave up on storage. Documenting as a standalone entry so the trap is named, not buried in the dev guide.

**The trap:** Azure Functions Core Tools (`func`) always tries to create an Azure Storage client at startup, regardless of whether any of the registered functions actually use blob/queue/table storage. It uses this storage for runtime state (timer-trigger schedules, durable functions state, lease management, log retention). The health check fires every 30 seconds and reports `Unhealthy` when the storage client can't be created. After a small number of unhealthy reports the host considers itself non-viable and exits. Even though our `health` endpoint is HTTP-only and never touches storage, the host's existential dependency is unavoidable.

**The decision:** **`pnpm dev` runs [Azurite](https://github.com/Azure/Azurite) (Microsoft's official Node-based Azure Storage emulator) alongside `func` and the Vite dev server, as a third concurrently-managed process.** Azurite binds three ports — 10000 (blob), 10001 (queue), 10002 (table) — matching real Azure Storage's per-service ports. Local config (`api/local.settings.json`, auto-created from `.example` at first run via a prestart hook) sets `AzureWebJobsStorage="UseDevelopmentStorage=true"`, the magic connection string that points `func` at Azurite on those default ports.

**Why this answer over the alternatives:**
- **Run Azurite separately (manual `azurite` in another terminal):** rejected — violates the "one-command local-run" Sprint 0.3 acceptance, and is an easy thing to forget that produces the exact crash the discipline is trying to prevent.
- **Disable func's storage health check via `host.json`:** technically possible (`healthMonitor.enabled = false`), but masks real health issues system-wide and doesn't help once we actually need storage in Epic 4+. The fix-for-now would have to be undone later.
- **Set `AzureWebJobsStorage=""` (empty):** what we originally tried — func still tries to create a client and still fails the health check. Doesn't work.
- **Skip func entirely, use a plain Express server:** rejected per the broader "use `func` because it's the production runtime" reasoning (matches D18 + D34 — local-dev parity with deployed runtime).

**Implementation details (from Sprint 0.3):**
- Azurite is a root devDep (`azurite` ^3.33.0; resolved 3.35.0).
- Data directory is `.azurite/` at the project root, gitignored — safe to delete to reset emulator state.
- Runs as `azurite --silent --location ./.azurite` so it doesn't add log noise to `pnpm dev`'s combined output.
- `dev.sh`'s port-orphan check covers 10000/10001/10002 so a crashed prior run doesn't block the next start.
- When Epic 4+ adds real blob/table code, Azurite is already the local target — no additional setup needed at that point. Production points at real Azure Storage per D7 / Sprint 1.3 (the storage connection string used in `local.settings.json` is replaced by the real one via SWA app settings / GitHub Actions secrets per D25).

**Cross-references:** **D18** (Azure Functions runtime — Azurite is the local stand-in for the storage that runtime always wants), **D34** (`pnpm dev` orchestration — Azurite is one of the three concurrently-managed processes), **D25** (storage auth posture — Azurite uses the `UseDevelopmentStorage=true` magic string locally; production uses the real connection string per D25), **D7** (dev/prod separate — Azurite is the dev-only emulator; never used in or against production).

## D36 — App Insights stays on public ingestion + public query; Private Endpoints deferred until a real trigger
**Decision:** every App Insights instance in this project (dev today, prod at Sprint 9.1) keeps Azure's default *public network access enabled* posture on **both** the ingestion endpoint and the query endpoint. Private Endpoints / Azure Monitor Private Link Scope (AMPLS) are deliberately **not** adopted.

**Title chosen for findability:** a future agent looking at the portal warning "public network access is enabled — restrict?" or reading a security-review checklist that auto-flags "any AI with public endpoints" needs to find *this entry* before reflexively flipping the switch. Hence the decision is named after the trap rather than buried inside D24 (Observability sink).

**Why public stays on:**

- **Ingestion is forced public by our own architecture.** SWA managed functions can't use Private Endpoints — that's exactly the platform constraint D25 documents (and why we use a connection-string secret instead of Managed Identity for the API). Container App on the consumption tier doesn't support VNet integration (only dedicated workload profiles do). Future frontend browser telemetry (Epic 8+) comes from family members' phones and laptops, which are public-internet endpoints by definition. Locking ingestion down would either break the architecture or force every component to a non-Free tier.
- **Query-side restriction breaks the operator workflow.** The Logs blade in the Azure portal routes through the public query API; disabling public query access means an operator can't open Logs from a laptop anymore, and would need a Bastion / jumpbox in an Azure VNet to inspect a failure. RBAC already enforces *who* can query; network restriction adds friction without adding a meaningful protection on top of authn/authz.
- **The real security boundary isn't the network path.** It's the connection-string secret (D25 — managed as a real secret, never in code, rotation procedure in `docs/DEVELOPER_GUIDE.md`), Azure RBAC for query access, D32 PII discipline for what's allowed in the log line in the first place, and LAW retention auto-expiry as data lifecycle. Adding ~$30–100/mo of Private Endpoint surcharges (one PE per service × dev + prod) plus tier upgrades (SWA Standard, Container App dedicated workload profile) doesn't measurably raise that boundary at family scale.
- **Same answer in prod (Sprint 9.1).** Same architecture → same constraints → same conclusion. Sprint 9.1 should mirror this posture without re-debating it; that's the whole point of recording the decision here.

**Considered and rejected:**
- *"Restrict ingestion to private endpoints, accept the cost."* Rejected at family scale — see cost/architecture bullets above. The cost wouldn't be noise.
- *"Restrict query but not ingestion."* Rejected — removes the portal Logs blade for the operator (you) without adding a protection that RBAC doesn't already provide.
- *"Hybrid: dev stays public for cheap operator workflow, prod goes private."* Rejected — the prod architecture isn't different from dev (same SWA tier as currently planned, same Container App scale-to-zero, same browser telemetry source). The forcing constraints are the same, so the right answer is the same. Hybrid would also create dev/prod config divergence (the thing D7 told us to avoid for data, and the same principle argues against for observability config).

**Reconsider triggers** (when this decision should be revisited, not before):
- **(a)** Migration to bring-your-own functions (BACKLOG entry under "Deferred by design") replaces the iKey + connection-string posture with Managed Identity + private networking. At that point Private Endpoints become *genuinely viable* (not just possible-but-expensive) and the cost/benefit flips.
- **(b)** A connection-string leak or repeated abuse incident demonstrates that the secret-management posture isn't holding. The right first response is rotation + tightening secret handling (D25), not network restriction; but if the pattern repeats, network restriction becomes a justified add-on.
- **(c)** Scale grows enough that ~$30–100/mo in private-networking surcharges is noise rather than roughly doubling the entire infrastructure bill.
- **(d)** A regulatory or compliance regime applies to SLAYList that mandates "no public network paths to monitoring infrastructure." Not applicable today (private family use), but a documented future possibility.

**Cross-references:** **D24** (App Insights as the single failure-observability sink — D36 is the network-posture decision on top of D24's existence decision); **D25** (split storage auth — same platform-forcing logic that makes connection strings the right answer for SWA managed functions also makes public ingestion the right answer for AI); **D32** (PII discipline — what's *in* the log is the data-protection layer, more important than the network path the log travels on); **D17** (public repo — same "design for the realistic threat model, not a worst-case bigger than ours" reasoning applies); BACKLOG "Bring-your-own functions for Managed Identity everywhere" (the migration path that would unlock reconsider trigger (a)).

## D37 — SWA deploy auth: OIDC-primary, deployment token as break-glass fallback only (extends D30 to the SWA-specific case)
**Decision:** the Static Web App deploy in Sprint 2.2 (and prod's equivalent in Sprint 9.2) authenticates via OIDC-authenticated `az staticwebapp deploy` commands, NOT via `Azure/static-web-apps-deploy@v1` plus the SWA deployment token. The SWA deployment token captured at Sprint 1.2 serves as a **documented break-glass fallback** — stored in the gitignored `infra/dev-resources.md` only, never in GitHub Secrets, never referenced by any CI workflow, available for ad-hoc manual deploys from a trusted operator's laptop in an emergency.

**Title chosen for findability:** a future agent setting up the deploy workflow will reflexively reach for `Azure/static-web-apps-deploy@v1` (it's the documented Microsoft default for SWA deploys) and may not realize the token-based pattern that action enforces contradicts D30. This entry stands alone and is titled after the trap so it's findable when someone searches for "SWA deploy" or "deployment token."

**Background:** D30 mandates OIDC federation for Azure deploy credentials, with the explicit goal of no long-lived secrets in GitHub Secrets on a public repo (D17). D30 was written assuming the deploy credential was a single service-principal credential. SWA introduces a separate, SWA-specific credential — the "deployment token" — which is NOT a service-principal client secret but IS a long-lived credential capable of authorizing arbitrary deploys to that specific SWA. Reading D30 strictly, it doesn't directly address the SWA deployment token. Reading D30's intent (no long-lived deploy credentials in CI on a public repo), the SWA deployment token IS the kind of credential D30 wants to avoid.

**Why "OIDC-primary, token as fallback" threads the needle:**
- The `az staticwebapp deploy` command is GA on the Azure CLI, works on SWA Free tier (no Standard-tier requirement per D26), and runs under the OIDC-authenticated `az login` session — the same federated identity that ARM operations use. One auth surface for all CI deploy ops, not two.
- Sprint 1.2's acceptance ("deployment token captured for Epic 2") is still satisfied — we capture it. The capture is to *gitignored local notes*, not GitHub Secrets, so the long-lived credential doesn't enter the high-blast-radius surface D30 was designed to shrink.
- We don't lose the break-glass capability: an operator can `swa deploy --deployment-token <token>` from a laptop in an emergency.
- Public repo amplification (D17): the SWA deployment token, if leaked from CI, can be replayed indefinitely to push arbitrary content to the SWA. For a public repo where deploy automation is visible to anyone scraping, the cost of having that token in CI is precisely the risk D30 was designed to avoid.

**Considered and rejected:**
- *(A) Use the SWA deployment token in CI (the `Azure/static-web-apps-deploy@v1` default pattern).* Rejected: contradicts D30's spirit by storing a long-lived deploy credential in GitHub Secrets on a public repo. This is the path-of-least-resistance default that walks back D30 silently the moment it's adopted; the supersede-in-place discipline exists exactly to prevent that drift.
- *(C) Don't capture the token at all.* Rejected: removes a zero-cost break-glass fallback for purity's sake. Sprint 1.2 acceptance explicitly requires capture; the gitignored-local-notes capture is already the safe form, so refusing to capture buys nothing.

**Verification requirement (Sprint 2.2 acceptance, load-bearing):** "`az staticwebapp deploy` via OIDC works on SWA Free tier" is a platform claim. Per the verify-don't-assume discipline used by **D18** (Node 22 runtime support on SWA managed functions), **D27** (ffmpeg codec availability in the chosen base image), **D34** (pnpm + SWA Oryx build), and **D36** (App Insights public-access posture analysis), Sprint 2.2 must **explicitly verify the OIDC deploy path against the actual dev SWA**, not just assume the platform supports it. The specific Azure CLI version verified to work is pinned as a D37 implementation note at Sprint 2.2's `/close-sprint` (today this entry intentionally leaves the version unpinned because the runner image's `az` version is what matters and that's verified at Sprint 2.2, not now). If it doesn't work, the captured deployment token is the documented fallback; this entry would then be *superseded in place* (rewritten from active rule to a historical note pointing at the superseder), NEVER silently abandoned. Same pattern used elsewhere in this file (D12 → D19, D18 → D34).

**Cross-references:** **D30** (general OIDC federation decision this extends to the SWA-specific case); **D26** (SWA Free tier — relevant because SWA tier sometimes gates auth options; `az staticwebapp deploy` works on Free); **D17** (public repo amplification of long-lived secret risk); **D18 / D27 / D34 / D36** (the verify-don't-assume pattern this follows); Sprint 1.2 acceptance (capture the token); Sprint 2.2 acceptance (verify OIDC path, fall back to token only if needed).

**Implementation note (Sprint 2.2/2.3 — OIDC deploy path verified clean on the dev SWA Free tier, 2026-06-05):** the workflow authenticates via `azure/login@v2` (OIDC, environment-scoped federation per D30) and deploys with **`pnpm exec swa deploy`** (`@azure/static-web-apps-cli` 2.0.9, a lockfile-pinned devDep) — NOT `Azure/static-web-apps-deploy@v1`. The SWA deployment token is fetched at runtime (`az staticwebapp secrets list`), `::add-mask::`'d, and passed to `swa deploy --deployment-token`; it is **never** stored in GitHub Secrets (`gh secret list --env dev` shows exactly 5 — 3 OIDC IDs + 2 connection strings — no SWA token; repo-scoped secrets empty). Verified end-to-end: deploy succeeds, the artifact ships `frontend/dist` + the API + `staticwebapp.config.json`, anonymous access is denied (302 → sign-in), and the `health` function registers + returns 200. The break-glass token was NOT needed — OIDC works on Free tier. (`az` version at verification: the `ubuntu-latest` runner default, June 2026.) This pins the note the verification-requirement paragraph above called for; the entry stays active (not superseded).

## D38 — Storage account public network access stays enabled (extends D36 to the storage-specific case)
**Decision:** the dev storage account `stmusicslaylistdevuse2` (and prod's equivalent at Sprint 9.1) keeps Azure's default *public network access enabled* (Enable from all networks). Private Endpoints / VNet-restricted firewall configurations are deliberately not adopted.

**Title chosen for findability:** a future agent setting up storage (Sprint 9.1 prod, or any future storage account in this project) will see the Azure portal warning *"Enabling public network access will make this resource available publicly"* and reflexively reach to lock it down. This entry stands alone and is titled after the trap so it's findable when someone searches for *"storage public access"*, *"storage firewall"*, or *"storage Private Endpoint"*.

**Background:** D36 (App Insights) and D25 (SWA managed-functions auth posture) establish the principle: SWA managed-functions cannot use Private Endpoints (platform-forced shared infrastructure constraint). D38 extends that principle to the storage account — the SWA managed-functions API reads/writes blobs and tables on this account at Sprint 2.2+, and it can only do so over the public network endpoint (with the connection-string secret per D25 as the auth control).

**Why public access stays on:**
- **Architectural blocker:** SWA managed-functions API cannot reach a Private-Endpoint-only or selected-networks-only storage account. The connection-string-based access path goes through the public endpoint. Locking down storage breaks the deploy.
- **Microsoft doesn't publish SWA managed-functions egress IP ranges** — they're dynamic and shared across the platform. Allowlisting SWA via "Enable from selected networks" therefore isn't feasible. The Azure "trusted services" bypass doesn't include SWA managed-functions either.
- **The real security boundary is the secret, not the network path.** Connection-string secret (D25 hygiene + `docs/DEVELOPER_GUIDE.md` "Secrets — Rotation policy"), Azure RBAC on data-plane operations, **D32** PII discipline for what's in the data, 30-day blob + container soft-delete + blob versioning (Sprint 1.3) for recovery, Storage Diagnostics → LAW for audit (D24's third feeder leg). Network restriction would add ~$15–30/mo in Private Endpoint surcharges with zero practical protection at family scale.

**Considered and rejected:**
- *(A) "Enable from selected networks", allowlist operator's home IP only.* Rejected: breaks SWA managed-functions completely (operator IP isn't SWA; SWA's egress isn't pinnable).
- *(B) "Disable" (private endpoint only).* Rejected: same SWA managed-functions blocker; requires bring-your-own-functions migration to even consider.
- *(C) Use Azure trusted-services bypass + operator IP allowlist.* Rejected: SWA managed-functions aren't on Azure's trusted-services list.

**Reconsider triggers** (same template as D36 + D37):
- **(a)** Migration to **bring-your-own functions** (BACKLOG entry under "Deferred by design") replaces SWA managed-functions and removes the platform constraint. At that point Private Endpoints become *genuinely viable* (not just possible-but-expensive) and the cost/benefit flips.
- **(b)** A connection-string-leak or storage-account-key-leak incident demonstrates the secret-management posture isn't holding. The right first response is rotation + tightening secret handling (D25 procedure), not network restriction; but a recurring pattern justifies network restriction as defense-in-depth.
- **(c)** Scale grows enough that ~$15–30/mo in Private Endpoint surcharges is noise rather than a meaningful percentage of the infrastructure bill.
- **(d)** A regulatory or compliance regime applies to SLAYList that mandates *"no public network paths to data."* Not applicable at family scale.

**Cross-references:** **D24** (App Insights as single failure-observability sink — relevant because Storage Diagnostics is one of its three feeder legs, and what those logs contain is governed by D38's network-posture decision); **D25** (split storage auth posture — D38 is the network-side decision on top of D25's auth-side decision; connection-string for SWA managed-functions, MI for Container App transcoder); **D36** (App Insights public network access — the parallel decision; D38 applies the same logic to storage explicitly); **D28** (raw-uploads canonical archive — the data D38 governs network access for); **D17** (public-repo threat-model framing — same "design for the realistic threat model, not a worst-case bigger than ours" reasoning); BACKLOG "Bring-your-own functions for Managed Identity everywhere" (the migration path that would unlock reconsider trigger (a)).

## D39 — Bicep (not ARM JSON, not Terraform) as the IaC DSL; deploy-time validation against a throwaway RG
**Decision:** Sprint 1.6 captures the dev landing zone in **Bicep** modules under `infra/bicep/` (env-neutral — no per-environment folder; the environment is the `env` parameter). Prod (Sprint 9.1) is the same Bicep set with parameter substitution (`env=prod`). Validation that the captured templates actually re-create the resources is by **deploying to a throwaway RG and comparing `az resource list` output** against the live dev RG — NOT by export-from-portal round-tripping (which produces noisy diffs from portal-only fields and computed values that don't survive redeployment).

**Title chosen for findability:** a future agent asked to add a resource will ask "where do I capture this — ARM JSON? Bicep? Terraform? Pulumi?" This entry stands alone and is titled after the question so it's findable when someone searches for *"IaC"*, *"Bicep"*, *"ARM template"*, or *"Terraform"*.

**Why Bicep:**
- **First-party Azure tool.** Microsoft-authored, ships in the Azure CLI (`az bicep install`), is the modern replacement for ARM JSON. No third-party state file, no provider plugin, no separate registry account.
- **No state file.** ARM deployments are idempotent against the live RG; there's no `terraform.tfstate` to keep in sync, lose, or guard. For a single-RG-per-env family-scale project this is significant friction removed.
- **Compiles to ARM JSON.** When the abstraction leaks, the compiled JSON is right there (`bicep build`) and readable in the portal's deployment history. No mystery layer.
- **Modules + outputs.** Same DRY composition as Terraform modules — the dev landing zone is six small files orchestrated by `main.bicep`, not one 600-line monolith.
- **AKS/Container Apps API parity.** Newest Azure resource API versions ship to Bicep at the same time as ARM JSON — Terraform's `azurerm` provider often lags by months on niche surfaces like CAE workload profiles and EG system topics with MI.

**Considered and rejected:**
- *(A) Raw ARM JSON.* Rejected: verbose, no modules, no comments, no type help. Bicep compiles to this anyway.
- *(B) Terraform.* Rejected for this project: introduces a state file (extra ops surface), third-party provider that lags Azure on new resource versions, and a separate credential/auth flow. Worth it for multi-cloud or org-scale Azure; overkill for a one-family one-RG-per-env setup.
- *(C) Pulumi / CDK for Terraform.* Rejected: same reasoning as Terraform plus a programming-language abstraction that adds runtime/dependency complexity for negligible benefit at this scale.
- *(D) Portal-export-only (no IaC source-of-truth).* Rejected: exports include computed/runtime fields that don't redeploy cleanly, and the export is read-only — there's no edit-then-apply loop, which defeats half the point. The captured-IaC approach makes prod (Sprint 9.1) a parameter substitution instead of a portal-walkthrough repeat.

**Validation posture (Sprint 1.6 acceptance, load-bearing):** "the Bicep faithfully re-creates the live dev RG" is the claim that must be verified, NOT assumed. Per the verify-don't-assume discipline used elsewhere in this file (**D18**, **D27**, **D34**, **D36**, **D37**), Sprint 1.6 validates in **two complementary passes**:

1. **Forward pass — deploy to a throwaway RG.** Deploy `main.bicep` to `rg-music-slaylist-validate-use2` (env=validate), then diff `az resource list` + spot-check key properties against the live dev RG. Proves the templates *create* a faithful copy from nothing (the prod/Sprint-9.1 path).
2. **Reverse pass — `az deployment group what-if` against the live dev RG.** ARM's own dry-run engine computes the exact delta a real deploy *would* apply to dev, changing nothing. This is the authoritative "is it safe to run on the real environment" check, and it catches property-level drift the resource-list diff can't see (the throwaway RG has no pre-existing state to diff against). The two passes found five real Phase-A capture gaps that a single pass would have missed — most importantly a blob soft-delete retention hardcoded to 7 days when dev runs 30 (running the Bicep as-authored would have *shrunk the kids'-songs recovery window*, a data-safety regression). Also corrected: Container App `maxReplicas` (3→1), placeholder image, removal of a placeholder env var dev doesn't carry, and budget-notification key naming.

If a real-RG resource fails to materialize from the Bicep, the Bicep is fixed before merge; if it's a property that genuinely cannot be captured (e.g. a portal-only or computed field), that gap is recorded as a known-limitation note rather than silently accepted.

**Known what-if interpretation notes (so a future reader isn't alarmed by a noisy dry-run):**
- **Computed/read-only/default-applied fields show as spurious deletes.** `stableInboundIP`, `trafficSplitting`, `runningStatus`, `maxInactiveRevisions`, container `defaultEncryptionScope`, blob `allowPermanentDelete`, CAE `peerAuthentication`/mtls, and classic queue `logging` all appear as `Delete` in what-if because the template doesn't set them. ARM does NOT actually remove them on apply — they're platform defaults or read-only status.
- **Array properties and `reference()` expressions show as unevaluated.** Diagnostic-setting `logs`/`metrics`, the Container App `containers` array, and the CAE `customerId` (a `reference()` to the same LAW) show as `Array None→None` or unresolved-expression diffs because what-if can't evaluate them. These were verified equal to dev by direct query.
- **`deploymentAuthPolicy` on the SWA is a real GA ARM property that Bicep 0.43.8's type set does not yet list** (emits BCP037). It is pinned to `DeploymentToken` (matching dev, preserving the D37 break-glass path) with a `#disable-next-line BCP037` directive; the value passes through to ARM correctly (verified on the deployed resource).
- **Role-assignment GUIDs differ between portal-created and Bicep-created assignments.** The Bicep names role assignments deterministically via `guid(scope, principal, roleId)`; dev's existing assignments (created in Sprint 1.4 via portal) carry random GUIDs. A what-if against dev therefore shows the two Bicep assignments as `Create`. **On a *fresh* deploy (prod, Sprint 9.1) this is exactly right.** On a *reconcile of dev*, those creates would hit `RoleAssignmentExists` (409) because Azure rejects a duplicate principal+role+scope even under a new assignment name — so reconciling dev requires deleting the two portal-created assignments first (brief RBAC gap on a scale-to-zero placeholder, acceptable), or leaving dev's RBAC as-is and accepting the template/live divergence on those two resources only. This caveat is dev-reconcile-specific and does NOT affect the prod build.

**Secrets posture:** the Bicep emits **non-sensitive outputs only** (resource IDs, MI Principal IDs, default hostnames). Sensitive material — storage account keys, SWA deployment tokens — is NOT in outputs; operators retrieve those post-deploy via `az storage account keys list` / `az staticwebapp secrets list` and capture them in gitignored notes. (The App Insights connection string, though "non-secret" by Microsoft's telemetry-write-only semantics, is also not output — its only would-be consumer, the placeholder Container App, carries no env vars today, so an output would be dead surface; Sprint 6.1 wires real telemetry via app config at that point.) This keeps deployment logs and ARM history free of secrets per D17 + D32.

**Cross-references:** **D7** (dev/prod physically separate — Bicep parameter substitution is *exactly* how the "same shape, separate accounts" promise is kept honest); **D17** (public-repo hygiene — Bicep files are committed and therefore must use the pattern-derived naming + placeholder-only sensitive material); **D24** (four-feeder observability sink — every diagnostic-setting wiring in the four feeder legs is captured in Bicep so it can't quietly disappear from prod); **D25** (split auth posture — the Container App's MI + RBAC role assignments are codified in `containerapp.bicep`, not portal-clicked at prod time); **D30** (OIDC federation — the same federated identity that GitHub Actions uses for app deploys also runs `az deployment group create`); **D32** (no secrets in logs — driver of the "non-sensitive outputs only" rule); Sprint 7.1 (Event Grid subscription + MI's queue-role assignment is deferred there; this Bicep deliberately omits both); Sprint 9.1 (prod IaC redeploy — `env=prod` parameter, same templates).

## D40 — Storage data-plane diagnostic logs (`StorageRead`/`Write`/`Delete`) stay ON, with a hard re-examination tripwire before Epic 5; object keys embed title-slugs (a D32 surface) but stay inside the family-admin trust boundary
**Decision:** the three storage-service diagnostic settings captured in `storage.bicep` (`diag-blob-to-law`, `diag-table-to-law`, `diag-queue-to-law`) keep their `StorageRead` + `StorageWrite` + `StorageDelete` log categories (plus the `Transaction` metric) streaming to Log Analytics — matching the live dev configuration from Sprint 1.3. They are **not** trimmed to metrics-only at Sprint 1.6.

**Title chosen for findability:** surfaced by `/wrap-sprint` InfoSec at Sprint 1.6. A future agent reviewing logging/PII, or wiring uploads in Epic 5, will ask "is it OK that storage logs capture blob names containing title-slugs?" — this entry is titled after that question.

**The tension (real, flagged skeptically):** Azure storage data-plane logs record the **object key** of every operation. Blob names are `{title-slug}_{timestamp}_{shortid}.{ext}` (see CLAUDE.md / D-filename), and the title-slug is derived from the song title — which **D32** classifies as PII because kids put real names in titles. So once real songs exist, `StorageBlobLogs` in LAW will contain title-slugs (e.g. a song titled "Emma's Jam" → blob `emmas-jam_...` → that slug appears in the log's `Uri`/`ObjectKey`). D32's principle is "the rule must hold *before* the first log line," because indexed log stores are hard to selectively purge.

**Why ACCEPT (keep the categories) rather than trim to metrics-only:**
- **Inside the trust boundary.** LAW is access-controlled by Azure RBAC to the family-admin/owner today — not public, not third-party, not the kids, not listeners. The viewer who could see "emmas-jam" in a log is the parent who already knows the kid's name. D32's weight is about PII reaching places *outside* the trust boundary (public surfaces, third parties, broadly-shared telemetry, the transcoder's ffmpeg-stderr path to App Insights) — not an admin-only audit log in the family's own subscription.
- **Real audit value for a private app holding kids' content.** Data-plane read/write/delete logs are exactly what you'd query to investigate "did a compromised account access the songs?" Trimming to metrics-only loses per-object forensics that a private family library plausibly wants.
- **It's a slug, 30-day retention, family scale.** Lowercased/hyphenated derivative, bounded window, tiny dataset.
- **No active exposure today.** Dev is empty (D28 invariant verified at Sprint 1.3); no real title-slug has ever been logged. The decision is forward-looking, which is why it gets a tripwire rather than urgent action.
- **Keeps the Bicep a faithful capture of dev.** Trimming would make Sprint 1.6's templates intentionally diverge from the live dev config the sprint's mandate is to capture; that posture change belongs in its own deliberation, not bolted onto a capture sprint.

**This decision is the INTERIM posture, not the permanent resolution.** The permanent resolution was already scoped before Sprint 1.6: it is the **Sprint 1.3 `/wrap-sprint` Finding F2** BACKLOG "Emergent" item (the D8↔D32 filename-vs-PII tension), which resolves at **Sprint 5.2** alongside the filename-convention decision and offers three mitigations — the standing recommendation there is **option (b): blob filename = `{shortid}_{timestamp}.{ext}` with the title held in blob metadata only**, which removes the slug from the object key at the source and therefore lets the audit logs stay ON *without* leaking PII (the best of both). D40 does NOT re-litigate that; it only records the Sprint-1.6 IaC-codification call: **capture the diag settings as they exist in dev (categories ON), consciously, with the tripwire below**, rather than silently trimming them inside a capture sprint.

**Considered and rejected as the Sprint-1.6 posture:**
- *Trim to `Transaction` metric only (drop the three log categories) now.* The metric alone still satisfies **D24** failure-observability (success/failure counts); the per-operation logs are forensic. Rejected *at Sprint 1.6* because (a) it sacrifices audit value to remove an exposure that is inside the trust boundary and not yet active (dev empty), (b) it would diverge the capture from live dev mid-capture-sprint, and (c) the source-level fix (option (b) above) is strictly better than category-dropping and is already owned by Sprint 5.2. This remains the **emergency fallback** if a reconsider trigger fires before Sprint 5.2 lands.
- *Redact object keys in the pipeline.* No native Azure knob redacts object keys from storage diagnostic logs; custom log-processing is massive over-engineering at family scale.

**Re-examination tripwire (load-bearing — this is what makes the interim ACCEPT defensible):** **before Epic 5 ships uploads** (the moment real title-slugs first get written and therefore first get logged), the Sprint 5.2 resolution must have landed OR this decision is flipped to the metrics-only fallback. Do not ship a real upload with categories ON and the slug still in the object key. **Reconsider triggers** that flip to the metrics-only fallback immediately, regardless of the Sprint 5.2 timeline:
- **(a)** LAW read access broadens beyond the family-admin/owner — e.g. adding a third-party support engineer, or standing up the deferred two-tier platform-admin role (D20). The trust-boundary argument collapses the moment a non-family principal can read the logs.
- **(b)** A privacy/compliance regime applies that forbids identifying tokens in operational logs.

**Cross-references:** **D32** (no PII in logs — D40 is the storage-diagnostic-logs-specific application of D32's principle, deciding the trust-boundary line explicitly rather than by accident); **D8** (blob filename = title-slug — the *source* of the slug that lands in object keys; option (b) at Sprint 5.2 changes this); **D24** (four-feeder observability sink — the storage diag settings are three of its feeder legs; D40 governs what those legs may carry); **D28** (raw-uploads canonical archive + verified-empty invariant — why there is no active PII in logs today); **D39** (the IaC that codifies these diagnostic settings — D40 is the conscious posture behind one piece of what D39 captures); **D20** (deferred platform-admin role — trigger (a)); **Sprint 1.3 `/wrap-sprint` Finding F2** BACKLOG item + **Sprint 5.2** (the permanent resolution this interim posture defers to); Epic 5 (uploads — the tripwire checkpoint).

## D41 — The OIDC deploy identity is operator-bootstrapped via a committed script, NOT Bicep and NOT manual portal clicks
**Decision:** the GitHub-Actions deploy identity — the Entra app registration + the GitHub federated credential + its Contributor RBAC on the dev RG + the GitHub repo variables/secrets — is provisioned by a **committed, parameterized, idempotent bootstrap script** (`scripts/bootstrap-deploy-identity.*`), run **once per environment** by an operator with their own credentials. It is NOT captured in the landing-zone Bicep (D39), and NOT a manual portal walkthrough.

**Title chosen for findability:** a future agent setting up prod deploy auth (Epic 9), or asked "why isn't the deploy identity in the Bicep like everything else?", lands here.

**Why not Bicep (the D39 default for infra):**
- **Wrong plane.** Bicep is an **ARM** language — it deploys `Microsoft.*` Azure *resources*. An Entra app registration + federated credential are **Microsoft Graph / Entra ID** directory objects, outside ARM. The `Microsoft.Graph` Bicep extension exists but is **preview**, adds a dependency, and requires the deploying principal to hold Graph `Application.ReadWrite` directory permissions — a higher privilege than ARM Contributor.
- **Bootstrap chicken-and-egg.** This is *the deploy credential* — the identity GitHub Actions uses to run our Bicep. It cannot be created by the pipeline it enables; the first one must be provisioned out-of-band by an operator. It is "level 0," the seed the Epic 1 Bicep itself stands on.
- **One-time, no churn.** Created once per environment (dev now, prod at Epic 9), never reconciled or drift-checked. IaC's payoff is on things recreated/churned often; a seed credential doesn't clear that bar.
- **Privilege smell + RBAC loop.** Putting it in the landing-zone Bicep means the infra deploy would manage *its own deployer's identity and permissions* — a loop to avoid. The deploy identity's own Contributor RBAC (an ARM resource that *could* be Bicep) is therefore kept **in the bootstrap script with the identity it grants**, not in the landing-zone Bicep.

**Why not manual portal clicks:**
- **Audit + reproducibility.** A committed script is version-controlled, code-reviewed, and diff-able; a portal walkthrough is none of those.
- **Prod-repeatability.** Epic 9 prod = run the **same script with prod parameters** (`-Env prod`, prod RG, `main` branch federated subject), not a re-click of a 20-step guide.
- **Manual-error reduction.** The script encodes the exact federated-credential subject, the dev-RG-only scope (D7/D30), and the "no client secret / SWA token not in GitHub Secrets" posture (D37) so they can't be fat-fingered.

**Why a script is the right middle ground:** it captures the *spirit* of IaC (version-controlled, reviewable, idempotent, parameterized, prod = same code) without misusing Bicep for non-ARM Graph objects. This is the standard "bootstrap/seed credential" pattern (Terraform has the identical bootstrap problem and solves it the same way — a seed step outside the managed state).

**Requirements on the script (Sprint 2.1):**
- **Idempotent** — safe to re-run; checks existence before create (app, federated credential, role assignment, each variable/secret).
- **Parameterized** by environment / resource group / repo / branch so prod is a parameter substitution.
- **No secrets in the committed file (D17)** — the storage + App Insights connection strings it loads into GitHub Secrets are read from the gitignored `infra/dev-resources.md` (or operator-supplied parameters / prompts), never hardcoded. Tenant/subscription/app IDs are passed in or read from gitignored notes, not committed.
- **SPDX header (D15)** — it's a source file.

**Considered and rejected:**
- *(A) Microsoft.Graph Bicep extension.* Rejected for the bootstrap credential: preview maturity on the most foundational piece, plus the Graph-privilege escalation and the bootstrap chicken-and-egg remain.
- *(B) Manual portal walkthrough (the original Sprint 2.1 framing).* Rejected: no audit trail, not prod-repeatable, fat-finger-prone for the exact thing (federated subject, RBAC scope) that must be precise.
- *(C) Put the deploy identity's RBAC (only) in the landing-zone Bicep.* Rejected: creates the "infra manages its own deployer" loop and a principalId dependency on an out-of-band object; cleaner to keep the identity and its grant together in the bootstrap.

**Cross-references:** **D30** (OIDC federation — D41 is *how* D30's identity gets provisioned); **D37** (SWA deploy token stays out of GitHub Secrets — the script enforces this); **D39** (Bicep for the ARM landing zone — D41 is the explicit carve-out for the non-ARM Graph identity, and the reason the deploy identity is the one piece of infra *not* in `infra/bicep/`); **D7** (RBAC on dev RG only, not subscription — the script scopes it); **D17** (no secrets/identifiers in the committed script); Epic 9 / Sprint 9.x (prod deploy identity = same script, prod params).

**Implementation note (Sprint 2.1 language + idempotency; Sprint 2.2 env-model):** the script is **PowerShell** (`scripts/bootstrap-deploy-identity.ps1`) — chosen for the Windows-first operator environment with `az`/`gh` CLIs available; ASCII-only and Windows-PowerShell-5.1-compatible. Idempotent by design (check-then-create on every step; a duplicate-app guard + AAD-replication retry were added after a first-run eventual-consistency duplicate surfaced and was cleaned up). Carries no secrets/GUIDs (operator-supplied params + gitignored notes). Sprint 2.2 reworked it from branch-keyed to **environment-keyed** federation + env-scoped secrets (see the D30 implementation notes) and added `-RunUpToStep N`. Verified working against dev at Sprint 2.1 Phase B; re-run as the prod bootstrap (`-Env prod`) at Epic 9.

## D42 — User-auth Entra app registration is per-environment (separate dev/prod apps), provisioned by a bootstrap script

**Decision:** the custom Entra **app registration** that backs the Static Web App's login provider (Epic 3) is created **once per environment** — `slaylist-auth-dev` now, `slaylist-auth-prod` at Epic 9 — NOT one shared app registration spanning dev and prod. Like the deploy identity (D41), it is a Microsoft Graph object, so it is provisioned by a committed, idempotent **bootstrap script** (`scripts/bootstrap-auth-app.ps1`), NOT Bicep and NOT manual portal clicks. Decided at Sprint 3.1 planning.

**Why per-environment (the one-vs-two question):**
- **Blast-radius isolation (D7's principle, applied to identity).** Each app's role *assignments* and its (Sprint 3.3) client secret + redirect URI are environment-local. A dev test-account assignment can never grant prod access; a leaked dev client secret can't be used against prod logins; a dev redirect-URI misconfiguration can't touch prod.
- **Consistency with the deploy identity (D41/D7 two-app model).** The deploy app is already per-environment for the same reason; the auth app follows suit so the whole identity surface has one isolation story.
- **Clean test-vs-family separation.** Dev gets the owner's admin/test accounts assigned; prod gets the real family. One shared app would mix them and make a dev-test admin assignment also a prod admin.

**Cost accepted:** two app registrations to manage, and a family member who tests *both* environments must be assigned in each. At family scale this barely applies — the family uses prod; dev is for the owner's testing.

**Rejected — one shared app registration (dev + prod) with multiple redirect URIs:** simpler assignment (assign a person once, works in both), but it collapses the dev/prod isolation D7 exists to preserve — shared role assignments, a shared secret, and a shared redirect-URI surface. The simplicity isn't worth weakening the boundary on a public-repo project where dev sees frequent, less-scrutinized changes.

**Roles (D20):** the script defines exactly three app roles — `listener` / `uploader` / `admin` — whose `value` strings match `shared/src/types.ts` `ROLES`. A single library-scoped `admin`, NOT a platform/global admin (the two-tier admin model stays deferred per D20). The Entra roles are app-global (they carry no `libraryId`); library-scoped authorization is enforced in the API layer (Epic 3.3+), not in the role. The role IDs are fixed (hardcoded) in the script for idempotency — they are role-definition identifiers, not environment GUIDs, so committing them is fine (D17). A single-tenant audience (`AzureADMyOrg`) plus `appRoleAssignmentRequired=true` are the two layers that get from "any Microsoft account" (Epic 2) to "hand-picked family only"; the deployed gate isn't pointed at this provider until Sprint 3.3.

**Cross-references:** **D2** (Entra, no local passwords — this is the custom-provider realization); **D7** (dev/prod isolation — the core reason for per-env); **D11** (auth before features); **D20** (library-scoped authz + deferred two-tier admin — why a single `admin` role); **D22** (the gate this strengthens — the redirect swaps to this provider at Sprint 3.3, not 3.1); **D41** (the deploy-identity bootstrap-script precedent + the Graph-object-not-Bicep carve-out CLAUDE.md extends to this app); Sprint 3.3 (SWA wiring + client secret + redirect URI), Epic 9 (prod app via the same script).

**Updated (Sprint 3.3 — mechanism changed, decision unchanged):** this per-environment registration decision still holds, but *how* the SPA uses the app changed: not a SWA built-in custom provider (Standard-only — D26 corrected) but **client-side MSAL** (D43). So the registration now carries SPA redirect URIs + an exposed API scope (active), with the Web redirect + client secret kept **dormant** for a possible future built-in-auth switch. Where this entry says "client secret + redirect URI (Sprint 3.3)" or "the redirect swaps to this provider," read D43 for the current mechanism.

## D43 — Client-side MSAL for the family phase; SWA built-in auth (Standard) is the documented later switch

**Decision (Sprint 3.3):** authenticate the SPA with **client-side MSAL** (authorization-code + PKCE, a public client — no secret in the browser) against the custom Entra app (D42), and have the **API validate the bearer token itself**. Do NOT use SWA's built-in custom authentication, because it requires the **Standard SKU** (D26 corrected) and the app is family-only and not being rolled out — paying ~$9/mo/env to edge-gate a static shell that is already public source (AGPL) isn't worth it. SWA built-in auth on Standard stays the **documented later switch** for if/when the app is rolled out more widely.

**Mechanism:**
- The SPA (MSAL) requests an **access token for an exposed API scope** on the same registration (`api://<clientId>/access_as_user`; single app = client + resource), with `requestedAccessTokenVersion=2` so the token carries the v2 issuer. It sends the token to `/api/*` in a **custom header** (`X-SLAYLIST-Authorization: Bearer <token>`), **not** `Authorization` — SWA reserves that header for its internal Functions link and overwrites it (D44).
- The API's `getCaller` (`api/src/auth.ts`) validates the JWT with **`jose`** — Entra JWKS signature, issuer (`https://login.microsoftonline.com/<tenant>/v2.0`), audience (the client id / `api://` App ID URI), expiry — then maps `oid` → `ownerOid` and the `roles` claim → `role`. Every data endpoint calls it and rejects `null` (server-side authz, never trusting the UI — InfoSec). `jose` is a real runtime dep (pure-JS/Web-Crypto, flat-installs clean in the stripped SWA-functions artifact); `@slaylist/shared` stays a type-only import.
- Family restriction and roles are **unchanged** from D42: single-tenant audience + `appRoleAssignmentRequired=true` + the three app roles. These are provider-agnostic — they ride in the token whether MSAL or SWA built-in drives the login.

**The reversibility seam (why the later switch stays cheap):** everything downstream depends only on `getCaller(request) -> Caller` + `callerHasRole`, never on *how* the identity was derived. Switching to SWA built-in auth on Standard is a contained change: (1) swap `getCaller`'s body to decode the SWA-injected `x-ms-client-principal` header instead of validating a bearer JWT; (2) re-add the `auth` block + edge gate to `staticwebapp.config.json`; (3) point the registration back at the Web redirect + client secret (both kept **dormant/pre-provisioned** now — the Web redirect stays registered and `AAD_CLIENT_SECRET` stays in GitHub secrets, just not pushed to SWA app settings); (4) bump the SKU. Roles, assignments, `me.ts`, and every future endpoint are untouched. The D22 edge-gate invariant form reactivates automatically.

**D22 consequence:** this moves authentication from the SWA edge to the API, so D22's invariant was reworded in place to "no *data/content* without authentication, at the edge OR the API" (see D22 Revision). Intent preserved: no data reaches anyone without a valid, role-bearing token; the public static shell leaks nothing the public repo doesn't.

**Lesson recorded:** the root cause was assuming custom SWA auth works on Free — a platform claim that should have been on the **verify-don't-assume** list (D18/D27/D34/D36/D37) and wasn't, so it failed at deploy-time instead of at `/start-sprint`. "Custom SWA auth needs Standard" is now in D26.

**Rejected alternatives:** (a) **upgrade dev+prod to Standard** and keep SWA built-in auth as originally designed — cleaner (zero new auth code, edge gate intact) but ~$9/mo/env for a family app not being rolled out; kept as the documented later switch. (b) **stay Free with the pre-configured any-Microsoft-account gate** — no family restriction, no roles; violates the D22 corollary intent for real content. (c) **hybrid edge gate + MSAL** — double login, bad UX, no real benefit over API-side validation.

**Cross-references:** **D22** (invariant reworded by this), **D26** (custom auth = Standard, the constraint this routes around), **D42** (the registration this builds on; mechanism updated), **D2** (Entra, no local passwords), **D20** (library-scoped roles ride the validated token), **D25** (SWA managed-functions platform constraints — same family of "what SWA can/can't do"), **D32** (log `ownerOid`, never name/email — `getCaller` honors this), **D44** (the SPA→API token travels in a custom header, not `Authorization`), Sprint 3.3 (implementation), Epic 9 (if prod goes Standard for a domain, built-in auth becomes available there).

## D44 — The SPA→API bearer token travels in a custom header (`X-SLAYLIST-Authorization`), because SWA reserves `Authorization`

**Decision (Sprint 3.3):** the SPA sends the user's access token to the managed-functions API in a **custom header, `X-SLAYLIST-Authorization: Bearer <token>`**, and `getCaller` (`api/src/auth.ts`) reads the token from there (falling back to `Authorization` only for local dev). It does **not** use the standard `Authorization` header.

**Why (root cause, verified live on dev 2026-11-06):** Azure Static Web Apps **reserves and overwrites the `Authorization` header** on the internal hop from the SWA front end to the managed Functions host. A request that set `Authorization: Bearer <user-token>` arrived at our function carrying a *different*, platform-injected token instead — audience `https://<funcapp>.azurewebsites.net/azurefunctions`, issuer `https://<funcapp>.scm.azurewebsites.net`. So `getCaller` was always validating Azure's internal link token, never the user's, and every `/api/*` call failed with `401` even for a correctly signed-in, role-bearing user. Confirmed with a temporary `/api/authdebug` endpoint: with **no** client `Authorization` header the function still saw `Authorization: Bearer eyJ…` (the platform token), and a client-sent dummy was discarded — while a custom header passed through **untouched**. `x-ms-*` is likewise SWA-reserved, so the custom name deliberately avoids that prefix.

**Consequence / seam note:** this is purely a transport detail in front of the `getCaller` seam (D43) — `Caller`, `callerHasRole`, roles, assignments, and every consumer are unchanged. The future SWA-built-in-auth switch (D43) actually *removes* this concern: built-in auth injects `x-ms-client-principal` (which SWA populates itself), so the custom header goes away when `getCaller`'s body is swapped. Until then, any new client→API call must use `X-SLAYLIST-Authorization`, never `Authorization`.

**Verify-don't-assume:** "SWA forwards the client `Authorization` header to managed functions" was an unstated assumption that cost a debugging cycle at test-time — add **"SWA reserves/overwrites `Authorization` (and `x-ms-*`) to managed functions; carry app tokens in a custom header"** to the verify-don't-assume checklist alongside D18/D26/D27/D34/D36/D37.

**Cross-references:** **D43** (the MSAL/bearer model this is the transport for), **D25** (SWA managed-functions platform constraints — same "what SWA does to requests" family), **D22** (the gate this header carries), Sprint 3.3 (implementation + live verification).

## D45 — Song records map onto Table Storage as `PartitionKey = libraryId`, `RowKey = id`

**Decision (Sprint 4.1):** the `Song` record (`shared/src/types.ts`) persists to the `Songs` table (dev account `stmusicslaylistdevuse2`, provisioned Sprint 1.3) with:
- **`PartitionKey` = `libraryId`** — the application-level library label (D19). One value today, `'slaylist-home'`; never assumed-single.
- **`RowKey` = `id`** — the unique song id (also drives the blob shortid, D8). Unique within its partition.
- Every other `Song` field is a plain entity property. Optional fields (`createdByKid`, `genre`, `deactivatedAt`, `blobPath`, `format`, `sizeBytes`, `durationSec`) are simply **absent** when unset, not stored as null. Timestamps (`createdAt`, `deactivatedAt`) are **ISO-8601 strings**, distinct from Azure Tables' own system `Timestamp` property.

**Why this mapping:**
- **Library-scoping is structural, not just checked in code (D20).** Because the library is the partition, every read/write names a single `PartitionKey`, so a query can only ever see one library's records — cross-library isolation falls out of the storage layout, and it's impossible to accidentally write a query that reaches across libraries. The D20 "always ask can-this-person-act-within-this-`libraryId`" check and the storage key agree.
- **"List all songs in a library" is a single-partition query** — the cheapest, fastest access pattern Table Storage offers, and it's the app's primary read (Epic 4.3 list screen, Epic 8 playback). No cross-partition scan.
- **No hot-partition risk at family scale** (~tens to low-hundreds of records in one partition). The per-record-write property that made us pick Table Storage over a shared JSON file (D3) is preserved: two uploaders writing different `RowKey`s in the same partition never collide.

**Reserved-name note:** Azure Tables reserves the property names `PartitionKey`, `RowKey`, `Timestamp`, and `ETag`. Our `id` becomes `RowKey` and our `libraryId` becomes `PartitionKey`; our `createdAt` is a *separate* app field and must not be conflated with the system `Timestamp` (which is set by the service, not us).

**Rejected alternatives:**
- **`PartitionKey = ownerOid`** — scatters one library's songs across as many partitions as there are uploaders, turning the primary "list all songs" read into a cross-partition scan, and makes library-scoping a code-only check rather than a structural guarantee. Rejected.
- **`PartitionKey = "songs"` (a single constant)** — works at small scale but throws away the library dimension that D19/D20 require be first-class, and would need a schema migration the day multi-library (deferred, not designed-out) arrives. Rejected.
- **Composite keys** (e.g. `RowKey = "{state}_{id}"`) to make state-filtered reads cheaper — premature; at family scale a client-side or property filter on `state` is fine, and baking state into the key makes the common "flip state" update a delete-plus-insert. Rejected; revisit only if list reads ever get expensive.

**Scope note:** this decision is the *key mapping*. The repository/data-access code that reads and writes these entities lands in **Sprint 4.2**; this sprint only documents the schema and hardens the test gate.

**Cross-references:** **D3** (Table Storage, not a JSON file — the per-record-write reasoning), **D19** (`libraryId` everywhere, supersedes D12), **D20** (library-scoped authz — now also library-scoped storage), **D8** (title is metadata, `id`/filename is plumbing), **D33** (the nightly backup in Sprint 4.4 exports this table), Sprint 1.3 (the `Songs` table provisioned), Sprint 4.2 (the CRUD operations against this mapping).

## D46 — API runtime constants are mirrored from `@slaylist/shared` with a drift-guard test (the deployed artifact can't import shared's runtime values)

**Decision (Sprint 4.2):** API code that runs in the deployed SWA managed-functions artifact imports only **types** from `@slaylist/shared` (erased by the compiler), and reads the few runtime **constant values** it needs (today `DEFAULT_LIBRARY_ID` and `SONG_STATES`) from a small local mirror, `api/src/shared-runtime.ts`. A test, `api/src/shared-runtime.test.ts`, imports the real values from `@slaylist/shared` (available in-workspace at test time) and asserts the mirror is identical, so any drift fails the hard CI gate (D23). Single-source-of-truth is preserved by the test, not by a runtime import.

**Why not a direct runtime import:** the deploy assembles the managed-functions app with an isolated, lockfile-bypassing prod install (`pnpm install --prod --node-linker=hoisted --ignore-workspace`, see `.github/workflows/deploy-dev.yml`) that **strips `@slaylist/shared`** — it's a `workspace:*` dependency with no published/compiled artifact, so a runtime `import { DEFAULT_LIBRARY_ID } from '@slaylist/shared'` would be unresolvable on Azure and ZERO functions would register (the same class of silent packaging failure as the pnpm-symlink issue in Sprint 2.3). Since Sprint 3.3 the API has deliberately kept shared **type-only** for exactly this reason; D46 extends that posture to the runtime constants Epic 4 introduced. Verified at build: the compiled `api/dist` contains no `from '@slaylist/shared'` statement, and `@azure/data-tables` resolves flat in the assembled artifact.

**Why not change the packaging (bundle shared / give it a build + copy its `dist` into the artifact):** that's a change to the fragile, load-bearing deploy pipeline (Epic 2/3 history: symlinks, flat `node_modules`, isolated installs). Doing it mid-feature-sprint, behind an autonomous merge, risks a silent zero-functions deploy. Deferred as the clean future path.

**FUTURE (the mirror collapses):** when the API gains a bundling/own-functions build that inlines workspace deps (the "bring-your-own-functions" migration in BACKLOG), `shared-runtime.ts` is deleted and its two consumers import the values directly from `@slaylist/shared`. Until then the mirror + drift test is the contained, zero-pipeline-risk way to use shared constants at runtime.

**Rejected alternatives:** (a) **duplicate the constants inline** at each use site — the divergence risk the Solution-Architect reviewer exists to catch; rejected in favor of one mirror file guarded by a test. (b) **make `@slaylist/shared` a real runtime dependency** of the API — requires the packaging change above; deferred. (c) **read the library id from an app setting / env var** — adds deploy-config surface for a value that is a code constant today, and doesn't help with `SONG_STATES`; rejected.

**Cross-references:** **D43** (the API-stays-type-only-on-shared posture this extends), **D45** (the key mapping whose `DEFAULT_LIBRARY_ID`/`SONG_STATES` this makes available at runtime), **D23** (the hard CI gate that makes the drift test load-bearing), **D34** (the pnpm/isolated-install packaging constraints), Sprint 2.3 (the flat-`node_modules` / zero-functions failure mode this avoids), Sprint 4.2 (implementation).

## D47 — The nightly Table backup runs as a GitHub Actions scheduled workflow (not a Container App Job / Logic App / Function timer)

**Decision (Sprint 4.4):** implement D33's nightly `Songs`-table export as a **GitHub Actions scheduled workflow** (`.github/workflows/backup-dev.yml`, nightly cron + `workflow_dispatch`) that runs a Node script (`api/scripts/backup-songs-table.mjs`) exporting the full table to a dated JSON Lines blob in the `table-backups` container. It authenticates with the **storage connection string** (`AZURE_STORAGE_CONNECTION_STRING`, already a CI secret — the D25 connection-string posture), restores via a companion script (`restore-songs-table.mjs`), and prunes after 30 days via a lifecycle rule on the container (in `storage.bicep`).

**Why GitHub Actions over the three options D33/Sprint-4.4 floated:**
- **No new Azure resource.** The job lives entirely in GitHub. There is no standing Azure compute to provision, secure, or pay for — the only Azure-side artifact is the free 30-day prune rule. This is the single biggest win at family scale.
- **Reuses existing auth.** The storage connection string is already a CI secret (wired for the SWA deploy). No new identity, RBAC, or connection object.
- **Trivially disableable — the stated "how do I turn this off if the app flops" requirement.** One toggle in the repo's Actions tab (or delete the workflow file, or the repo) stops it completely, with nothing left running or billing in Azure. A Container App Job / Logic App / Function would each leave an Azure resource to find and delete.
- **Verifiable within the project's existing tooling.** `workflow_dispatch` runs the exact nightly path on demand against real dev storage; the export/restore *logic* is pure-function unit-tested and was exercised end-to-end (export → drop a record → restore) against Azurite.

**Rejected alternatives:**
- **Container App Job (cron)** — the D25-*cleanest* auth (it would reuse the existing Container App's Managed Identity, which already holds Blob + Table Data Contributor). Rejected for now because it needs a **container image**, and the image-build/push pipeline is Epic 6.0 — using it in Epic 4 drags that pipeline forward prematurely. This stays the natural upgrade **if** the backup ever wants MI instead of a connection string (e.g. once the transcoder image pipeline exists).
- **Logic App (Consumption)** — no image, but the Azure **Table Storage connector's Managed-Identity support is weak**, so it would likely fall back to a connection string anyway (losing the only reason to prefer it over Actions) or require intricate HTTP-action calls with continuation-token paging; and it adds a new resource type that's fiddly to express/validate in Bicep. Rejected.
- **Azure Function timer trigger** — SWA managed functions are HTTP-only (no timer), so this needs a **separate Function App** (new infra + MI), more than the job warrants. Rejected.

**Auth-posture note (why connection string is acceptable here):** D33 suggested "MI if Container App/Function; system-assigned MI if Logic App." None of those is the chosen host. A GitHub Actions job using the connection string mirrors the **D25 SWA-managed-functions half** (connection-string auth for a GitHub/platform-hosted caller), which the project already accepts. The connection string stays a CI secret, never in the repo.

**Phase B (operator, live dev):** the workflow + scripts ship and run on merge (and were verified on demand), but the **Bicep prune rule must be applied to live dev** by an operator (`az deployment group create` / `infra/bicep/drift-check.ps1`), like every infra change since Sprint 1.7 — the deploy pipeline only ships the SWA app, not arbitrary Bicep. Until applied, backups simply accumulate (harmless; no auto-prune). The restore runbook is `infra/restore-songs-table.md`.

**Cross-references:** **D33** (the backup requirement this implements), **D25** (the connection-string auth posture this follows), **D28** (the prune rule is backup-pruning on `table-backups`, explicitly NOT the forbidden deletion on `raw-uploads`), **D39** (Bicep is the infra source of truth — the prune rule is captured there), **D7** (dev/prod separate — prod gets its own backup wiring at Epic 9), Sprint 1.3 (the `table-backups` container), Sprint 6.0 (the Container App Job upgrade path if MI is ever wanted), Sprint 4.4 (implementation).

## D48 — Repo lives in the `klundt-org` GitHub org; secret scanning is layered (GitHub-native + CI gitleaks)

**Context (2026-11-17):** the public repo was transferred from the personal account `rklundt/SLAYList` to the organization `klundt-org/SLAYList`. Two unavoidable consequences of *any* GitHub repo transfer had to be handled, plus a secret-scanning hardening the owner asked for.

**Decisions:**

1. **OIDC deploy trust is re-pointed, not rebuilt.** The federated credential's subject is keyed to the repo identity, so the transfer silently invalidates it and breaks the deploy pipeline. Fix: re-run the idempotent `scripts/bootstrap-deploy-identity.ps1` with `-RepoOwner klundt-org` (now its default), which creates the correctly-subjected credential and re-asserts the GitHub environment + env-scoped secrets. No new identity, no new app — the two-app-per-env model (D7/D41) is unchanged.

   **Subtlety found live (2026-11-17), now baked into the script:** `klundt-org` has GitHub's **immutable OIDC subject** setting ON (`use_immutable_subject: true`). GitHub therefore stamps the subject with immutable **numeric** org/repo IDs — `repo:klundt-org@357821715/SLAYList@1248598665:environment:dev` — **not** the mutable path `repo:klundt-org/SLAYList:…`. The first re-point used the name-based path and the deploy failed with `AADSTS700213: No matching federated identity record found`. **Decision (owner-approved): keep immutable subjects ON and match the credential to them** — it's a transfer/rename *hardening* (a re-created or renamed repo path can't silently inherit the trust), and the numeric IDs never change on future moves, so it's strictly more robust than opting out. The alternative (disabling `use_immutable_subject` to fall back to the name-based path) was rejected: it would weaken a security default for a one-line convenience. The bootstrap script now **reads `repos/<repo>/actions/oidc/customization/sub` and builds the subject from GitHub's own `sub_claim_prefix`**, so it matches whatever mode the org is in (immutable or name-based) with no hardcoding, and its cleanup step prunes any stale env credential whose subject doesn't match the resolved one (e.g. the name-based cred left behind here). The old `rklundt`-subjected and the transient name-based `klundt-org` credentials were deleted.

2. **GitHub-native secret scanning + push protection are layer 1 — free on public repos.** The transfer reset them to *disabled*; they were re-enabled via the API. These stay free for **public** repos regardless of the org's plan (an org plan not "including" GitHub Advanced Security secret scanning is a red herring for a public repo). Push protection (blocks the secret at commit time) remains the critical control (D31).

3. **A CI `secret-scan` job is layer 2 (new).** A pinned `gitleaks git` full-history scan runs on every PR / push to `develop` (`.github/workflows/ci.yml`), added as a required `develop` status check alongside `unit-tests`. Rationale: defense-in-depth independent of GitHub's hosted feature (survives any future plan/visibility change), catches secrets anywhere in *history* (not just the incoming diff), and is reproducible/pinned like the rest of the stack. **The gitleaks GitHub Action is deliberately NOT used** — it requires a paid license for organization accounts; the pinned binary (MIT CLI) has no such gate. `.gitleaks.toml` uses `[extend] useDefault = true` and allowlists only documentation paths that quote secret-SHAPED placeholders (the storage guides, the wrap-sprint D25 "forbidden shapes" list, the `.example` notes) so prose about secrets doesn't trip the scan.

**Cross-references:** **D31** (the repo-security baseline this extends), **D30/D41** (the OIDC deploy identity + its bootstrap script that gets re-pointed), **D7** (two-app-per-env blast-radius model, unchanged by the move), **D15** (the AGPL §13 source link, re-pointed to the new org URL). Historical sprint records (the Sprint 0.1 guides, earlier VERSIONS rows) keep the old `rklundt/SLAYList` URL as the accurate record of what was true then — GitHub redirects the old path, and supersede-in-place means history isn't rewritten.

## D49 — Transcoder image: PUBLIC GHCR; the running image is a CD-managed artifact, not Bicep-tracked

**Context (Sprint 6.0):** Epic 6 needs a container registry for the transcoder image and a pipeline that builds → pushes → updates the dev Container App revision. The sprint's open scoping question was the registry choice (ACR vs. GHCR vs. Docker Hub) and how the deployed image relates to the Bicep (D39).

**Decisions:**

1. **Registry = PUBLIC GitHub Container Registry** (`ghcr.io/klundt-org/slaylist-transcoder`). The image contains only already-public (AGPL, D15) code + public tooling (and, from Sprint 6.2, a standard free-codec ffmpeg per D27) — **no secrets and no family data are ever baked into it** (runtime storage auth is MI + RBAC, D25; telemetry config is injected at runtime, not built in). So a *public* image exposes nothing the public repo doesn't already, and it collapses the credential story to near-zero:
   - **Push** from GitHub Actions uses the **automatic `GITHUB_TOKEN`** (`permissions: packages: write`) — no stored PAT, no secret to rotate.
   - **Pull** by the dev Container App needs **no registry credential** (public image).
   - **Update** the revision reuses the **existing OIDC deploy identity** (Contributor on the dev RG, D30) — no new RBAC, so the bootstrap script (D41) is untouched (the sprint's "GHCR ⇒ no Azure-RBAC change" path; here, not even a GitHub secret).
   - **Rejected:** *Private GHCR + a non-expiring classic PAT* (reintroduces exactly the long-lived-secret risk D30/D25 spent effort eliminating — a leaked never-expiring token is valid forever). *Private via ACR + managed-identity pull* (the clean way to get a private image with no token, and the right choice **if** private ever matters) — rejected for now only because private buys ~nothing here (the code is already public) while ACR adds an Azure resource + ~$5/mo. ACR remains the documented upgrade if a private image is ever wanted. *Docker Hub* (separate account + pull-rate limits; GHCR is same-login, zero-friction for a GitHub-hosted project).

2. **The running image is a CD-managed artifact; Bicep owns only the Container App *shell* (D39 implementation note).** The live image **digest** changes every push; Bicep cannot track a value that moves every commit without being rewritten every commit, which would defeat D39's reviewable-PR-per-infra-change model and *still* not prevent the drift. So the split mirrors Epic 2 exactly: **Bicep provisions the Container App resource (identity, CPU/scale, MI + RBAC); the CD workflow (`deploy-transcoder-dev.yml`) sets the image** via `az containerapp update --image …@<digest>` — the same way Bicep makes the empty SWA and the deploy workflow ships the *site content* into it. `containerAppImage` in `containerapp.bicep`/`main.bicep` now defaults to `ghcr.io/klundt-org/slaylist-transcoder:dev` (the bootstrap image a fresh deploy, incl. prod at Sprint 9.1, starts with before its first CD run). The live digest differing from that `:dev` tag is **expected, documented drift — not drift to "fix"** — surfaced in `drift-check.ps1`'s always-shown REVIEW note, consistent with the benign-drift notes D39 already carries (computed fields, role-assignment GUIDs).

3. **Deploy by immutable digest, tag with both `:dev` and `:sha-<gitsha>`.** The moving `:dev` tag is the human-readable "current dev image"; the immutable `:sha-<gitsha>` (and the digest the revision is actually pinned to) make every revision reproducible and rollback-able.

**No D22 interaction:** the transcoder Container App has **no ingress** (queue-driven, `ingress: null`), so there is no public edge to gate — D22 is satisfied vacuously (the sprint is backend, not user-facing).

**Prod (Epic 9):** the prod image pipeline mirrors this (its own `deploy-transcoder-prod.yml` or a parameterized reuse) against the prod Container App; same public-GHCR posture unless a private image is wanted then (→ ACR per decision 1).

**Cross-references:** **D4** (Container App for transcoding — the resource this image runs on), **D39** (Bicep IaC source-of-truth — this is the shell-vs-artifact implementation note), **D25** (MI + RBAC runtime storage auth — why no secret is in the image), **D27** (ffmpeg codec licensing — constrains the *real* image base at Sprint 6.2), **D30/D41** (OIDC deploy identity + bootstrap — reused unchanged, no registry RBAC added), **D15/D17** (public-repo posture — why a public image is safe).

## D50 — Transcoder runtime shape: Debian-slim Node + distro ffmpeg, esbuild-bundled, manual one-shot trigger until Epic 7

**Context (Sprint 6.1, folding 6.2 + 6.3):** the real transcoder needed a base image, a way to get `@slaylist/shared` into an image whose Docker build context is `./transcoder`, and a manual trigger to satisfy Epic 6's exit criterion before the Epic 7 event chain exists.

**Decisions:**

1. **Base image = `node:22-bookworm-slim`, pinned by digest, + Debian's `ffmpeg` package.** One image carries both the Node 22 runtime (D18) and ffmpeg (D4). Debian `main`'s ffmpeg is built without `--enable-nonfree`, so it is D27-clean by construction, and the Dockerfile's encoder guard proves it every build. **Rejected:** *Alpine* (musl; ffmpeg from community repos; fewer guarantees about the codec build); *a community ffmpeg image + Node layered on top* (two upstreams to trust and track, often ships `nonfree` variants side by side — the exact D27 trap); *a static ffmpeg binary download* (an unsigned artifact fetched at build time — weaker provenance than the distro package). The digest pin makes builds reproducible; bumping it is a deliberate change re-recorded in `docs/VERSIONS.md`.
2. **The image ships an esbuild bundle (`dist/index.mjs`), built on the CI runner before `docker build`.** `shared` + the Azure SDKs are inlined into one ESM file (with a `createRequire` banner for the SDKs' CJS internals), so the image has no `node_modules`, no pnpm, no workspace. This is the transcoder's answer to the "a deployed artifact can't see the workspace" problem that D46 solved for the API by *mirroring* — here bundling is possible because the image is ours, so the transcoder uses the real `@slaylist/shared` (`Song`, `OUTPUT_FORMAT`, `AUDIO_FORMATS`) with no mirror and no drift risk. Consequence: a `shared/**` change must rebuild the image (the deploy workflow's path filter includes it).
3. **Manual trigger = the `TRANSCODE_ONESHOT_BLOB` env var**, applied by an operator with `--min-replicas 1` and removed afterwards (procedure in `docs/DEVELOPER_GUIDE.md` "Transcoder manual one-shot"). It is transient operator config — deliberately **not** in Bicep (D39 owns the steady state; a one-shot is not steady state). The job is idempotent: it acts only on a `processing` record via an ETag-conditional merge and skips anything else, so a replica restart re-running the same one-shot is harmless. Epic 7 replaces the trigger with the queue consumer, calling the same `runTranscode`.
4. **Failure semantics:** any error after the record is identified flips it to `failed` with a short `reason` (`<stage>:<status>:<code>`, never an error message — D32); nothing is left in `processing` by an error path unless the `failed` write *itself* fails (e.g. storage outage), in which case the `TranscodeFailed` event's reason carries a `;failed-flip:<code>` suffix so the stuck record is findable in App Insights. A record that is not `processing`, or changed underneath (HTTP 412), is a `TranscodeSkipped`, not a failure. Whether a failure is *transient* (retry) or *permanent* (`failed` now) is Epic 7's call, once the queue's dequeue count + poison queue (D6) exist — Sprint 6.1 treats every failure as final because there is no retry mechanism yet. **Live-verified on dev 2026-12-01** (a one-time operator check on a corrupt input) — the record went to `failed`, and `TranscodeFailed` was queryable in App Insights with `reason=encode:ffmpeg-exit-1` and a `detail` naming only `<work>/<songId>.mp3` (D32 mitigation (a) holds in real ffmpeg stderr). The test record and its blobs were removed in the same session under D28's operator carve-out. The same check also exposed that a `_test-*` raw blob is rejected by the transcoder's blob-name guard (`invalid-blob-name`) before reaching ffmpeg; reconciled in Sprint 6.4 (the guard now accepts a leading `_` — D51).

**Superseded in part (Sprint 7.2):** decision 3, the manual one-shot trigger, is **retired**: its code path is removed and the queue consumer (D6 note) is the only trigger. Operator re-runs are now a queue re-drive (DEVELOPER_GUIDE "Transcoder queue operations"). Decision 4's failure semantics gained the transient/permanent split described in the D6 note. Decisions 1, 2 and 4 otherwise stand.

**Cross-references:** **D4** (Container App + ffmpeg; scale-rule note), **D9** (AAC/.m4a output), **D18** (Node 22), **D24** (telemetry leg), **D25** (MI), **D27** (codec guard), **D28** (raw never deleted — the transcoder's storage interface has no delete), **D32** (songId-named work files), **D46** (the API's mirror approach this deliberately does not need), **D49** (image pipeline).

## D51 — Three test tiers: unit (every change), integration (path-filtered, real deps, no cloud), live (operator-run)

**Context (Sprint 6.4, emergent at the 6.1 wrap):**
- Until 6.4 every test in the repo was a unit test with mocked I/O.
- Sprint 6.1's "bad input → `failed`" path was unit-tested against a *fake* encoder. So nothing automated showed that the real ffmpeg in our image exits non-zero on a corrupt file, or that its stderr stays free of tag text. It was proven once, by hand, on dev.
- The owner asked for a deliberate split: both kinds must exist, and a change that doesn't need the slow tier must not run it.

**Decision:**
1. **Unit:** `*.test.ts(x)` with every I/O boundary faked. It runs on every change via `pnpm test` and is the **required** `unit-tests` check in `ci.yml` (D23's hard gate).
2. **Integration:** `*.int.test.ts` using real dependencies but **no cloud** (real ffmpeg inside the built image; Azurite where storage is the seam).
   - It has its own `vitest.integration.config.ts` and a `test:integration` script, and every unit config `exclude`s `*.int.test.*`, so neither tier runs the other.
   - In CI it runs in `ci-integration.yml`, **path-filtered** to the code it covers.
   - The transcoder suite runs **inside the built image** and is also a **hard gate in `deploy-transcoder-dev.yml` before the image is pushed**. A codec or ffmpeg regression in the base image fails before any registry or Container App change.
   - With no ffmpeg present, the suite skips loudly locally and fails in CI (`REQUIRE_FFMPEG=1`), so CI can never go green by skipping.
3. **Live verification:** operator-run against **dev** from the DEVELOPER_GUIDE runbooks, with evidence recorded at `/wrap-sprint`. **Never in CI.** CI would need write access to live data, and D28 means raw test files accumulate.

**Rejected:**
- *Integration tests inside `pnpm test`:* every edit would pay for a Docker build plus real ffmpeg. This is the over-running the owner wanted to avoid.
- *`ci-integration` as a required branch-protection check:* a path-filtered required check never reports on PRs that don't touch its paths, so those PRs would block forever. The pre-push gate in the deploy workflow gives the hard guarantee where it matters (no untested image reaches dev).
- *Automated live tests against dev in CI:* the reasons in tier 3.

**Implementation notes (Sprint 6.4):**
- `transcoder/src/ffmpeg.int.test.ts` covers:
  - valid input → AAC `.m4a` at ~160 kbps, faststart, tags stripped;
  - corrupt input → `FfmpegError` with the work directory scrubbed;
  - the timeout kill;
  - full `runTranscode` with real ffmpeg + telemetry: a tagged corrupt file → `failed`, with neither the tag text nor the title-slug blob name reaching emitted telemetry (D32).
- `transcoder/scripts/integration-in-image.sh` runs the suite in an image by mounting the checkout at the same path, so the image itself carries no test tooling.
- **Audit of existing tests (Sprint 6.4):** all 144 pre-existing tests are true unit tests. The one that references Azurite (`api/src/songs/repo.test.ts`) only mocks `TableClient`, so nothing needed to move tiers.
- **Verified:** the transcoder suite passed 5/5 inside the built image in `ci-integration` on the 6.4 PR (2026-12-01; `REQUIRE_FFMPEG=1`, so no test could skip).
- **D28 alignment:** the transcoder's blob-name guard now accepts a leading `_`, so the `_test-*` operator artifacts can run end to end. A leading `.` or `-`, `/`, and `..` stay rejected.

**Implementation notes (Sprint 6.5):**
- The in-image run now uses the image's `node` user with the checkout mounted read-only (Vitest's cache goes to the OS temp dir; `--configLoader runner` avoids a config temp file). CI exercises the same user as production.
- A developer can run the integration tier locally without Docker or a machine-wide ffmpeg: `scripts/install-ffmpeg-local.ps1` puts a pinned, checksum-verified ffmpeg 5.1.2 into the gitignored `.tools/`, and the integration config adds it to `PATH` for the test run only. The image stays the canonical ffmpeg (bugfix-level skew: 5.1.2 local vs. Debian 5.1.x).
- `.github/dependabot.yml` proposes base-image digest bumps; each runs `ci-integration` before merge, and the deploy gate re-runs it before push.

**Cross-references:** **D23** (Vitest; the unit tier's hard gate), **D27** (codec guard — integration now also proves the encoder behaves), **D28** (operator test artifacts), **D32** (no PII in telemetry — asserted against real ffmpeg output), **D50** (transcoder runtime shape).

## D52 — Playback: short-lived signed links to the finished blob, behind a swappable `PlaybackSource` contract

**Decision (Sprint 8.1, owner choice):** a client plays a song by asking `GET /api/songs/{id}/play`. The API checks the bearer token and role (any of listener/uploader/admin), reads the record from the **caller's own library** (D20), and requires the song to be `ready`. A `deactivated` song is 404, so deactivated songs stop playing. It then returns a `PlaybackSource`.

Today that is `{ kind: 'signed-url', url, expiresAt, cacheKey, contentType }`. The URL is a **service SAS** for exactly one blob in `finished`:
- **read-only**, **HTTPS-only**, valid for **60 minutes** (plus a 5-minute clock-skew start);
- signed with the account key from the API's connection string. SWA managed functions have no Managed Identity, so a user-delegation SAS isn't available (D25).

The browser plays it straight from Blob Storage: it starts at once, range requests make seeking work, and the API never sits in the audio path.

**Owner constraint: don't paint us into a corner.** The mechanism is deliberately swappable:
- `PlaybackSource` (in `@slaylist/shared`) is a **discriminated union**. The player switches on `kind` and the device cache (Sprint 8.2) keys on `cacheKey`, so neither depends on *how* the bytes arrive.
- **The documented alternative** is the API streaming the bytes behind the normal bearer token (`GET /api/songs/{id}/audio`). It adds a `kind` (e.g. `'api-stream'`), a server switch in `functions/play.ts`, and one player branch that fetches with the bearer header into a `Blob` URL. Nothing else changes.
- Switch if a signed link ever proves too loose (links shared outside the family, a need for per-play revocation) or if the platform makes streaming through the API cheap.
- `cacheKey` = `songId:etag` of the finished blob. It's stable across link refreshes and changes only if the audio itself changes (re-transcode), per the BACKLOG "key on blobPath + etag" note.

**D22 relationship (clarification, not a carve-out):** D22 says nothing is served to the public internet without authentication. A signed link is issued **only** to an authenticated, role-checked, library-scoped caller. The SAS is itself the credential: one file, read-only, about an hour. The `finished` container stays private, so an unsigned or expired URL is refused by Storage. The residual risk is that anyone holding a live link can play that one song until it expires. The owner accepted this for a family app.

**Guards:**
- The record's `blobPath` must be **this song's** D8 finished name (flat, ending `_<shortid>.m4a|opus`). PATCH lets an uploader edit `blobPath`, so without the check they could point their song at another song's file, or another library's (D20), and get a link to it.
- The `/play` response is `Cache-Control: no-store`.
- Logs carry `ownerOid` + `songId` + outcome only: never the URL (bearer-like), the blob name or the title (D32).

**Rejected:**
- *API proxies the bytes (now):* the owner preferred the instant-start, seekable, API-out-of-the-path option for phones. Kept as the documented switch above.
- *Public-read `finished` container:* violates D22 outright.
- *Long-lived or container-wide SAS:* a leaked link would expose every song, indefinitely.
- *User-delegation SAS:* needs an Entra identity on the API, which SWA managed functions can't have (D25). Revisit if the API ever moves off managed functions.

**Implementation notes (Sprint 8.1):**
- `api/src/functions/play.ts` and `api/src/songs/finishedStore.ts`; `frontend/src/player/Player.tsx`.
- The player handles three cases:
  - an expired link (one re-ask, then resume at the same position);
  - autoplay blocked after the round-trip (iOS: the song stays loaded and the player says "tap play");
  - a not-ready or not-found song (plain-words message).
- Only `ready` rows get a Play button.
- Playing via `<audio src>` needs no Storage CORS. Sprint 8.2's Cache-API work fetches with `fetch()` and will need a CORS rule for the SWA origin (Bicep, storage module).
- **Deactivation is not instant for a link already issued.** A deactivated song gets no *new* link (404), but a link handed out just before can still play that one file until it expires, so for at most about an hour. The owner accepts this. If instant revocation is ever needed, that is the trigger for the `'api-stream'` switch above. (Rotating the storage key also kills every outstanding link, as an emergency lever.)
- **Live-verified on dev 2026-12-02:** a signed-in family member played a song; anonymous `/play` → 401; the unsigned blob URL is refused by Storage.

**Cross-references:** **D8** (filename is plumbing), **D10** (no CDN; browser caching is the egress lever), **D13** (PWA, Cache API in 8.2), **D20** (library-scoped authz), **D22** (auth invariant), **D25** (connection-string auth on the SWA API), **D32** (no PII in logs).

## D53 — Device audio cache: Cache API keyed on `cacheKey`, download once then play locally

**Decision (Sprint 8.2):** the player keeps each song's finished audio on the device, in the browser's **Cache API** (`slaylist-audio-v1`), keyed on the `cacheKey` from `/play` (`songId:etag`, D52).
- **First play (miss):** `fetch()` the whole file once through the signed link, store it, and play it from a local `blob:` URL.
- **Replay (hit):** play from the device with no download.

**Why not the HTTP cache:** the signed link (D52) changes on every `/play` call, so the browser's HTTP cache sees a new URL each time and never recognises a replay. A content key that survives link refreshes is the only way replays stay local. This is the primary egress lever (ARCHITECTURE "Caching / cost", D10).

**Guards and freshness:**
- **Every play still asks `/play` first.** That keeps auth, role, library scope (D20) and `ready` on every play (D22/D52). A cached copy is never played without a fresh yes from the API.
- **Deactivation:** a 404 from `/play` drops that song from the device (`forgetSong`), so a deactivated song stops playing and doesn't linger.
- **Re-transcode:** new audio has a new etag, so a new `cacheKey`. Storing it deletes the song's old copy, which leaves one copy per song and nothing stale forever.
- **Never blocks playback:** with no Cache API, a CORS or network failure, or a full device, the player streams the signed link exactly as in 8.1.
- **Bump the cache name** (`-v2`) to drop every cached song at once, for example after an output-format change (D9).

**CORS (infra):** a `fetch()` to Blob Storage needs a CORS rule, unlike `<audio src>`. The Bicep storage module gains `playbackCorsOrigins` (`main.bicep` passes the SWA's own https origin). The rule allows `GET`/`HEAD` from that origin only and exposes `content-length`/`content-type`/`etag`. **CORS is not access control.** The `finished` container stays private and every request still needs a valid signed link. A custom domain bound to the SWA later (Epic 9) must be added to the origin list.

**Trade-off accepted:** a first play waits for the whole file before starting (about 3–6 MB at 160 kbps, a second or two on Wi-Fi or 4G) instead of streaming at once. Streaming *and* caching would download the song twice on first play, which works against the egress goal. Kids replay songs a lot, so instant replays win.

**Rejected:**
- *Stable URL plus HTTP `Cache-Control`:* needs a non-expiring or per-song stable link, which is the long-lived SAS D52 rejected.
- *Service Worker now:* the Cache API works from the page. A service worker (offline, background download) belongs with the PWA work (D13, Sprint 8.3 or later), and it can reuse this same cache and keys.
- *Stream and cache in parallel:* doubles first-play egress.

**Deferred (BACKLOG):** a cap on total cached audio (LRU eviction). The browser's own storage quota is the backstop at family scale.

- **Sign-out clears every cached song** (`clearDeviceAudio`), so a shared device keeps no family audio after the family member signs out.

**Live-verified on dev 2026-12-02:** the first play made one storage download and stored the song; after a reload, the replay made zero storage downloads (only the `/play` check) and played from the device. CORS: the app origin gets `Access-Control-Allow-Origin`, any other origin doesn't.

**Implementation:** `frontend/src/player/audioCache.ts` (`localAudioUrl`, `forgetSong`, `clearDeviceAudio`); `Player.tsx` uses it and revokes `blob:` URLs when replaced; `infra/bicep/storage.bicep` CORS rule.

**Cross-references:** **D10** (no CDN; browser caching is the lever), **D13** (PWA), **D20**, **D22**, **D52** (playback contract and `cacheKey`).

## D54 — Families, personal libraries and per-song visibility (planned for Epic 11; will supersede D19/D20 when built)

**Status: accepted 2026-12-19 (owner decision). Families built in Sprint 11.1 (see D56); libraries and visibility not yet built.** D19 (one library, `'slaylist-home'`) and D20 (authz = role within a library) **stay in force until Sprint 11.2 ships**. At that close, D19/D20 and the CLAUDE.md guardrails that cite them are superseded in place, never deleted. This entry also replaces the 2026-12-03 Epic 11 outline ("library = person, the family library becomes a shared playlist").

**Decision:**
- **Families** are groups of people; each member is a **parent** or a **kid**. They live in Table Storage (D3) as app data, managed in the app by parents and the site admin. Built for one family; the model allows several per person later.
- **Personal libraries:** each uploader gets one, created on first upload. Listeners never get one but hear what is shared with their family.
- **Per-song visibility, set by the uploader:** *just me*, *family* (default), *family + public*. The uploader's choice always wins.
- **Parent control:** per kid, *not allowed* (default) / *allowed with my approval* / *allowed* to choose *family + public*.
- **Playlists never widen access:** a listener hears a playlist song only if that song's own visibility already allows them. Public = any signed-in user, never anonymous (D22 unchanged).

**Why:** the owner raised the consent problem directly: one family member uploads, another adds it to a playlist and shares it publicly, and the uploader never agreed. Putting visibility on the song, owned by the uploader and enforced on every play, makes that impossible by construction. Kids' song titles often carry names (D32's reason), so a parent gate on going public is required, defaulting to off.

**Why families in app data, not Entra groups:** Entra groups would ride in the token for free, but every family change would mean editing Entra, and that gets awkward once outsiders sign in with Google (Epic 11.5). Entra app roles keep the coarse job (`uploader`, site `admin`); who-is-family is app data.

**Rejected:**
- *Keep one shared family library* (D19 as-is): no "just me" option, and no per-person ownership to hang visibility on.
- *Library = person, family becomes a shared playlist* (2026-12-03 outline): a playlist could then widen a song's audience, which is exactly the consent problem.
- *Visibility on the playlist only:* same problem.

**Consequences:** every access check (`/songs`, `/play`, upload) changes from "role in library" to "owner, family member, or public-allowed", with `/play` still asked before every play (D52/D53), so a lowered visibility takes effect at once. The library partition (ARCHITECTURE "Data model") becomes per person, so family listings query each member's library. Plan: `.sprints/epic-11-libraries-playlists/SPRINTS.md`.

## D55 — Song lifecycle: hide, restore, delete forever (keeps the original); writes are owner-scoped

**Decision (Sprint 10.1, owner choice 2026-12-23):**
- **Hide** (`POST /api/songs/{id}/deactivate`): the owning uploader or an admin. Sets `state=deactivated` and `deactivatedAt`. A hidden song vanishes from the list and `/play` returns 404, so it stops playing and leaves devices (D52/D53).
- **Restore** (`POST /api/songs/{id}/restore`): admin only. Back to `ready` if a finished copy is recorded, otherwise `failed`, since a song hidden mid-transcode never got one. Clears `deactivatedAt`.
- **Delete forever** (`DELETE /api/songs/{id}`): admin only, and only for a song that is already hidden, so nothing is destroyed in one tap. Deletes the **finished copy** and the **record**. The **original in `raw-uploads` is kept** (D28), so a deleted song can be rebuilt from the archive. Blob soft-delete also covers the finished copy for its retention window, and the nightly table backup (D33) holds the record for 30 days.
- **Hidden songs are admin-only to read:** `includeDeactivated` is ignored for non-admins, and `GET /api/songs/{id}` is 404 for them.
- **Writes are owner-scoped** (resolves the Sprint 4.2 BACKLOG open question): an uploader may change only their own songs, while an admin may change any song **in their library** (D20, never cross-library). `PATCH` no longer lets a non-admin change `state` or `deactivatedAt`; that goes through `/deactivate`.
- **Transcoder:** a record deleted mid-job (hidden, then deleted, before the transcode finished) is treated like a changed record and skipped, not dead-lettered. The small orphaned finished copy is accepted, as in the existing D6 conflict note.

**Why:** take-down must exist before anything can be shared beyond the family (D54, Epic 11). Keeping originals honours D28: the kids' creations are never destroyed, only removed from the app.

**Rejected:**
- *Delete everything, including the original:* contradicts D28 and is irreversible. The owner chose to keep it.
- *One-step delete:* too easy to destroy a song by accident on a phone.
- *Uploader restore:* restore is an admin action, keeping the hidden list admin-only. A kid who hides a song by mistake asks a parent.

**Implementation:** `api/src/functions/songs.ts` (handlers, `canManage`, `visibleTo`), `api/src/songs/repo.ts` (`delete`), `api/src/songs/finishedStore.ts` (`deleteFinished`, `finished` container only), `frontend/src/songs/SongList.tsx`, `transcoder/src/storage.ts`.

**Cross-references:** **D6**, **D20**, **D21** (`ownerOid` is the authz key), **D28**, **D32**, **D33**, **D45**, **D52**, **D53**, **D54**.

## D56 — Families: invite and accept, Parent/Guardian and kid, strictest public setting wins

**Decision (Sprint 11.1, owner choices 2026-12-24).** This builds the families part of D54. D19/D20 are unchanged until 11.2.
- **Consent:** a Parent/Guardian (or the admin) *invites* someone. The person is `invited` and nothing about them changes until they tap **Join**. **No thanks** removes the invite. In the owner's words, without consent "we could just start adding anyone."
- **Two member types:** **Parent/Guardian** (`guardian`) and **Kid** (`kid`). D54 said "parent"; the owner chose "Parent/Guardian". Being a Parent/Guardian is family data and is separate from the Entra role: a Parent/Guardian can be a listener, and a kid can be an uploader.
- **Who manages a family:** its active Parent/Guardians, plus the site admin for any family (D54: "managed in the app by parents and the site admin"). A family always keeps at least one active Parent/Guardian, so the last one can't leave, be removed or be made a kid (409).
- **The kid's public setting:** *not allowed* (default) / *with my approval* / *allowed*, set per family. **When a kid is in several families, the strictest setting wins.** In the owner's words (lightly edited): adults and kids can belong to more than one family. Parent/Guardians set whether a kid may share songs on public playlists. If a kid is allowed in one family and not in another, we can't allow it both ways, so for safety the strictest setting applies. If that isn't acceptable, the kid would need to leave the family with the stricter setting. Only *active* memberships count, so a pending invite can't restrict a kid. The setting is recorded now and takes effect with public playlists (11.3/11.4).
- **Nicknames:** a Parent/Guardian sets a member's nickname. Songs carry it as `ownerNickname` in API responses (never stored on the song), shown to people in the uploader's families.
- **Storage:** three Table Storage tables (D3):
  - `People` (PK `person`, RK oid): the display name, recorded by `GET /api/me` so people who have signed in can be invited.
  - `Families` (PK `family`, RK familyId): name, creator, creation time.
  - `FamilyMembers` (PK familyId, RK oid): kind, status, nickname, setting, inviter.
  - "Which families am I in" is a RowKey scan, which is fine at family scale.
- **No seed script:** the admin creates the family in the app, so no family names are ever written to the repo (D17).
- **Who can see the people list:** only the admin and active Parent/Guardians. An invitee sees only themselves and who invited them until they join.

**Rejected:**
- *Adding members directly, without consent:* the owner's objection above.
- *A seed script for today's family:* it would put names in a public repo.
- *Entra groups:* see D54.
- *Most permissive or per-family settings for a kid in several families:* a looser family could then publish what a stricter one forbids.

**Known limit (for 11.5):** the invite picker lists everyone who has signed in. That is fine while sign-in is restricted to assigned accounts (D44). Once open sign-up exists it would expose strangers, so 11.5 must replace it (for example, invite by exact email or by code). BACKLOG tracks this.

**Implementation:** `api/src/families/` (`repo.ts`, `rules.ts`, `nicknames.ts`), `api/src/functions/families.ts`, `api/src/functions/me.ts` (records the person), `frontend/src/family/FamilyPage.tsx`, `infra/bicep/storage.bicep` (`familyTables`).

**Cross-references:** **D3**, **D17**, **D20**, **D21** (`ownerOid` is the key), **D22**, **D32**, **D33**, **D44**, **D54**.
