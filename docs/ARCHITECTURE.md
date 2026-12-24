# Architecture

This is the settled architecture. It was arrived at deliberately. Before changing anything here, read `DECISIONS.md` — most "obvious improvements" were already considered.

> **Scope — what this doc is (and isn't).** This is the **system architecture**: which Azure resources exist and why, how *app data* flows through them (upload → transcode → ready), the data model, observability, and why dev/prod are separated. It owns the *design intent* of the branch→environment mapping (`develop`→dev, `main`→prod). It does **not** cover the *mechanics* of how a push actually deploys, or how a live request is authenticated — that operational layer (CI/CD pipeline + the D22 runtime auth gate) lives in [`DEPLOYMENT_FLOW.md`](DEPLOYMENT_FLOW.md).

## The goal (never lose sight of this)

A private, login-gated family music library. Kids upload songs they made, play them on their devices. Not commercial, not public, not for sale. Small now (~10 users, 1–2 uploaders). Should be cheap at rest and not painful to grow.

## Components

```
                         ┌─────────────────────┐
   Browser (kids) ─────► │  Static Web App      │
   - React/TS PWA        │  - React/TS frontend │
   - caches audio        │  - light TS API      │
   locally for replay    └──────────┬───────────┘
                                     │
        login/roles ◄── Entra ID     │ writes raw file,
                                     │ creates "processing" record
                                     ▼
                         ┌─────────────────────┐
                         │  Blob Storage         │
                         │  - raw-uploads area   │──┐ blob-created event
                         │  - finished area      │  │
                         └───────────────────────┘  ▼
                         ┌─────────────────────┐  ┌──────────────┐
                         │  Table Storage       │  │  Event Grid  │
                         │  - song records      │  └──────┬───────┘
                         │  - state, owner, etc. │         │ routes to
                         └─────────▲─────────────┘         ▼
                                   │ flips record    ┌──────────────┐
                                   │ to ready/failed  │  Queue       │
                                   │                  └──────┬───────┘
                                   │                         │ wakes (scale-from-zero)
                         ┌─────────┴───────────┐             ▼
                         │  Container App       │ ◄───────────┘
                         │  - ffmpeg transcoder │
                         │  - scale-to-zero     │
                         └──────────────────────┘
```

## The core loop

1. Uploader (authenticated, role-checked) uploads a file via the app.
2. API validates it (format allowlist, size cap), writes the raw file to the raw-uploads blob area, and creates a Table Storage record in state `processing`.
3. The raw-file-landing emits a blob-created event to Event Grid.
4. Event Grid routes it to the queue.
5. The queue wakes the Container App from zero.
6. The Container App runs ffmpeg, writes the finished AAC/.m4a to the finished area, and flips the record to `ready` (or `failed` on error, via retry/dead-letter).
7. The app shows the song as ready; listeners play it, and the browser caches it for cheap repeat plays.

## Why each component (short)

- **Static Web App**: free/cheap hosting for a static frontend + integrated light API; built-in Entra auth; built-in staging environment. Right-sized.
- **Blob Storage**: cheap durable storage for audio. Soft-delete + versioning = recovery net behind app-level deletes. The **`raw-uploads` area is the canonical archive of the kids' work (D28)** — finished/transcoded copies are derivative and can be regenerated; originals cannot, and are retained indefinitely. No deletion-class lifecycle rule ever runs on `raw-uploads`. The `finished` area holds derived copies and can have lifecycle rules in the future without data-loss risk.
- **Table Storage**: near-free key/value store for song records. Per-record writes mean two uploaders never collide — no locking needed. (This is why we did NOT use a shared JSON file.) Note: Table Storage has neither soft-delete nor versioning, so the metadata-loss recovery posture is a **nightly export to a separate `table-backups` blob container in the same storage account (D33)** — implemented in Sprint 4.4.
- **Container App (ffmpeg)**: needs more horsepower and easy native-binary (ffmpeg) packaging than a consumption Function gives, but scales to zero so idle cost ≈ nothing. App Service was rejected: always-on billing, no clean scale-to-zero.
- **Event Grid + queue**: blob storage cannot call compute directly; it emits events. The queue adds retry-on-failure and is the scale-from-zero trigger for the Container App. Storage Queue to start (Service Bus is the heavier upgrade if ever outgrown). **Note:** Storage Queue has no native dead-letter primitive — the "retry + dead-letter → `failed`" behavior in Epic 7 is implemented in the transcoder (max-dequeue-count + a separate poison queue + explicit move logic), not configured on the queue. Service Bus's native DLQ is the concrete upgrade trigger if hand-rolled DLQ becomes painful. See **D6** for the full reasoning.
- **Entra ID**: no local passwords to hold or get wrong. Roles ride in the token.

## Observability

**Application Insights** is the single failure-observability sink per environment (D24). Workspace-based — backed by a Log Analytics workspace in the same RG, where the telemetry data physically lives. Fed by **four feeder legs**: SWA managed functions, the Container App transcoder, Storage diagnostics (blob + table + queue sub-resources), and Event Grid topic diagnostics (Delivery + Publish Failures). One place to look when something fails. Created in Sprint 1.1 (dev) and Sprint 9.1 (prod); feeder legs wired progressively through Epic 1 (Storage at 1.3, Container App env-link at 1.4, Event Grid + queue at 1.5) and Epic 2 (SWA at 2.2). Public network access on both ingestion and query stays enabled per **D36** — the connection-string secret (D25) + Azure RBAC + D32 PII discipline + LAW retention auto-expiry are what protects the sink, not the network path. Private Endpoints are a documented future option once the bring-your-own-functions migration (BACKLOG) unlocks Managed-Identity-everywhere.

**Cost observability is a separate concern.** A small RG-scoped budget alert (Sprint 1.1: $15/mo dev at $5 / $12 / $15 rungs; prod TBD at Sprint 9.1) watches spend independently. The two answer different questions — "what failed?" vs "what cost?" — and have separate notification paths; don't conflate.

## Dev / Prod separation

- **Data stores: physically separate** per environment (separate storage accounts → separate blobs AND tables; separate queues; separate Container Apps). Reason: blast radius. Dev mistakes must never reach prod data.
- **Static Web App: use its built-in environments** (production vs. staging) — designed for this.
- **Container App: two separate apps** (dev + prod), not channels in one. Scale-to-zero makes two ≈ the cost of one.
- Branches: `develop` deploys to dev, `main` deploys to prod. Human gates both merges.
- **Infrastructure as code (D39):** the landing zone is captured as **env-neutral Bicep** under `infra/bicep/` (modules orchestrated by `main.bicep`). There is no per-environment folder — the environment is the `env` parameter (`dev`/`prod`/`validate`), so prod (Sprint 9.1) is the same templates with `env=prod`, not a separate copy. This is what keeps the "same shape, separate accounts" promise honest. Every infra change updates the Bicep in the same sprint; portal-only drift is forbidden (see CLAUDE.md guardrail).

> **The CI/CD pipeline and the runtime auth gate have their own diagrammed reference: [`DEPLOYMENT_FLOW.md`](DEPLOYMENT_FLOW.md).** This section is *why* dev/prod are separate; `DEPLOYMENT_FLOW.md` is *how* a push reaches the live SWA (OIDC deploy flow) and *what* an anonymous request hits (the D22 gate).

## Data model (song record)

| Field | Notes |
|---|---|
| `id` | unique id (also drives the blob short-id) |
| `libraryId` | application-level library label (D19, supersedes D12). Always present; one value today (`'slaylist-home'`); never assume one library. **Not** the Entra tenant ID. |
| `title` | display name; NOT the filename |
| `ownerOid` | Entra `oid` claim of the uploader. Stable, opaque. **The only field used for authorization** — see D21. |
| `ownerDisplayName` | Entra `preferred_username` (display only, never used in authz; PII — see hygiene rules) |
| `createdByKid` | optional metadata: which kid made the song (distinct from `ownerDisplayName`, which is "which login uploaded it") |
| `genre` | for later search |
| `state` | `processing` / `ready` / `failed` / `deactivated` |
| `createdAt`, `deactivatedAt` | timestamps |
| `blobPath` | pointer to finished file |
| `format`, `sizeBytes`, `durationSec` | filled by transcoder |

Filename convention: `{title-slug}_{yyyyMMdd-HHmmss}_{shortid}.{ext}` — readable for restore, unique by shortid.

### Table Storage key mapping (D45)

The record above persists to the `Songs` table with **`PartitionKey = libraryId`** and **`RowKey = id`**:

| Table property | Source field | Notes |
|---|---|---|
| `PartitionKey` | `libraryId` | One value today (`'slaylist-home'`); never assumed-single (D19). The library *is* the partition. |
| `RowKey` | `id` | Unique within the partition; drives the blob shortid (D8). |
| (entity properties) | all other `Song` fields | Optional fields absent when unset (not null); `createdAt`/`deactivatedAt` are ISO-8601 strings. |

Making the library the partition is deliberate: library-scoping (D20) becomes **structural** — a query always names one `PartitionKey`, so it can only see one library's records — and the primary "list all songs in a library" read (Epic 4.3, Epic 8) is a single-partition query, the cheapest Table Storage offers. Reserved names (`PartitionKey`/`RowKey`/`Timestamp`/`ETag`) are Azure's; our `createdAt` is a separate app field from the system `Timestamp`. Rejected alternatives (`PartitionKey = ownerOid`, a single constant partition, composite state-in-key) are in D45. The data-access code lands in Sprint 4.2.

### Family tables (D56, Sprint 11.1)

Families are app data in three more tables in the same storage account:

| Table | PartitionKey | RowKey | Holds |
|---|---|---|---|
| `People` | `person` | Entra `oid` | display name, first/last seen (written by `GET /api/me`, so a signed-in person can be invited) |
| `Families` | `family` | `familyId` (`fam_…`) | name, creator, created time |
| `FamilyMembers` | `familyId` | member `oid` | `guardian`/`kid`, `invited`/`active`, nickname, the kid's public setting, inviter |

Members join only by accepting an invite. A kid's effective public setting is the strictest across their active families. Until 11.2 these tables change nothing about who can see or play a song. Today they only supply the nickname shown on songs.

## Audio format

**Decided in Sprint 6.1: AAC in an `.m4a` container at 160 kbps** is the single, consistent output (D9 resolution). Opus (smaller, open) was the original preference, but AAC/.m4a plays everywhere — including the older Apple devices the kids use — and the size difference doesn't matter at family scale. The input allowlist stays permissive (mp3/wav/m4a/flac/ogg/opus); the transcoder converts every upload to the one output with ffmpeg's built-in `aac` encoder (D27). Switching to Opus later is a one-constant change in `shared` (`OUTPUT_FORMAT`) plus a re-transcode from the kept originals (D28); `libopus` stays in the image for that reason.

*Original framing (pre-6.1), kept for the record:* Opus preferred; AAC/.m4a the max-compatibility fallback; decide one as the default in Epic 6.

## Caching / cost

- The device keeps finished audio so repeat plays don't re-hit Azure egress. This is the primary cost lever. *(Sprint 8.2, D53: the signed link changes on every play, so the HTTP cache can't recognise a replay. The app stores each song in the browser's Cache API under its `cacheKey` (`songId:etag`) instead. Every play still asks `/play` first, so auth and deactivation are enforced.)*
- No CDN now (family scale doesn't need it; it's the listener-scale upgrade).
- Budget alert turned on in Epic 1 — free insurance against surprises.

## Deferred / growth (do NOT build now, do NOT design out)

- Database beyond Table Storage (only if Table Storage is ever outgrown).
- CDN (only for many-listener scale).
- Multi-library (data model stays library-aware via `libraryId`; build single-library — D19). The two-tier admin model (library admin vs. platform admin) lands with this — see D20.
- Self-service public-provider login for non-family listeners (Entra Model A covers the family now).
- Android Play Store wrapper (build PWA-shaped now; wrap later — no rebuild needed).
- Separate-account backup (soft-delete + versioning covers the start).
- Service Bus (only if Storage Queue outgrown).
