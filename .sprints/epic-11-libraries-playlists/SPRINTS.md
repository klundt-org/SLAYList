# Epic 11 — Families, personal libraries & playlists (planned, not started)

**Goal:** each uploader owns a personal library. Songs are shared with the family by a per-song setting the uploader controls. Playlists let people gather and share songs without ever widening who can hear a song. Revised 2026-12-19 from the owner's direction (the 2026-12-03 outline is superseded; see D54).

**Exit criterion:** an uploader's songs live in their own library and reach the family by default. A parent controls whether each kid may offer songs to public playlists. A user builds a playlist, shares it with family, specific people or everyone signed in, and listeners hear only the songs the uploaders allowed. Public playlists can be found by search.

**Order:** after Epic 10's song-management work (deactivate/take-down must exist before anything can go public). Epic 9 (prod) is on hold by owner choice (cost; not prod-ready); Epic 11 can be built and proven on dev first.

## The model (owner decisions, binding; recorded as D54)

**Families**
- A **family** is a group of people. Each member is a **parent** or a **kid**.
- Families live in the app's own data (Azure Table Storage, D3), not in Entra. Entra app roles keep their job: whether you can upload (`uploader`), and the site-wide `admin`.
- Built for one family today; the data model allows a person to belong to more than one later (two households, grandparents).
- Parents (and the site admin) manage their family in the app.

**Personal libraries**
- Each **uploader** gets a personal library, created on their first upload. Listeners never get one.
- Every song lives in its uploader's library.
- A listener still hears everything shared with their family.

**Song visibility** (set per song by the uploader; the uploader's choice always wins)
- **Just me** — only the uploader. Uploading without sharing to the family.
- **Family** — every member of the uploader's family, listeners included. **The default.**
- **Family + public** — family, and the song may appear in public playlists (heard by any signed-in user).
- The uploader can change it any time. Lowering it removes the song from every playlist above that level at once (every play already re-checks access, D52/D53).

**Parent control over kids going public** (per kid, set by a parent)
- **Not allowed** (default for kids) — the "Family + public" option never appears for that kid.
- **Allowed with my approval** — the kid can choose it, but each song waits until a parent in their family approves.
- **Allowed** — for an older kid the parent trusts.

**Playlists**
- Owned by one person. Visible to **just me / family / specific people / public** (public = any signed-in user, never anonymous; D22).
- **A playlist never widens access.** A listener hears a playlist song only if the song's own visibility already allows them. A public playlist holding family-only songs shows outsiders only its public-allowed songs.
- Making a playlist public warns its owner which songs won't show to others.

## Sprint outline (to be detailed at /start-sprint)
- ✅ **11.1 Families** — family and membership tables; Parent/Guardian and kid; the per-kid public setting; a simple family page for Parent/Guardians and the admin. *Built differently from this outline (owner, 2026-12-24): no seed script. The admin creates the family in the app, so no names go in the repo, and members join only by accepting an invite. See `11.1-families.md` and D56.*
- **11.2 Personal libraries + song visibility** — library per uploader (created on first upload); move today's songs into their uploaders' libraries as **Family** (nothing anyone can see changes); the upload form and "my songs" get the visibility choice; rewrite every access check (`/songs`, `/play`, upload) from "role in library" to "owner, family member, or public-allowed". Close-sprint updates the CLAUDE.md `libraryId`/library-scoped-authz guardrails in place (supersede, never delete).
- **11.3 Playlists** — create, rename, order, delete; just me / family / specific people / public; the narrowing rule enforced server-side; a playlists page; play a playlist straight through.
- **11.4 Parent approval** — the kid's request, the parent's approve/decline, and the take-down path (uploader, parent or admin can pull a song from public at any time).
- **11.5 Open sign-up** (Microsoft/Google; revisits D2/D43/D44). A new person gets their own library but no family until a parent adds them, so they see only public playlists. See BACKLOG.
- **11.6 Search public playlists.**

## Design notes for /start-sprint (not yet decided)
- **Partitioning:** today `PartitionKey = libraryId` makes library scoping structural (ARCHITECTURE "Data model"). With personal libraries, listing family songs means one query per family member's library, fine at family scale. `/play` needs a `songId → library` lookup (encode the library in the id, or a small index table). Decide in 11.2.
- **Specific-people sharing** needs a way to pick people. Start with family members; anyone else after 11.5.
- **Egress:** public playlists mean more listeners, which is when the CDN backlog item starts to pay off (D10).

## Future, not in this epic
- **Teaser plays before sign-in** (a few plays for anonymous visitors). This **changes D22**, the always-on auth invariant, so it needs its own decision entry and owner sign-off when proposed.
