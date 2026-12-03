# Epic 11 — Personal libraries & playlists (planned, not started)

**Goal:** each person owns a library of their own songs, and sharing happens through playlists. Recorded 2026-12-03 from the owner's direction. Sprint files are filled in when the epic starts.

**Exit criterion:** a signed-in user uploads into their own library, builds playlists, shares one with specific people or makes it public, and finds public playlists by search.

**Owner definitions (binding for this epic):**
- **Private** playlist: only its owner.
- **Shared** playlist: the specific users it is shared with.
- **Public** playlist: **any signed-in user**, regardless of family group or sharing. Public **never** means anonymous. D22 stays: nothing plays or lists without sign-in.
- The family library becomes a **shared playlist** (or group), so nothing the family has today disappears.

**Decisions this epic must reopen, explicitly (never silently):**
- **D19/D20:** library = person, not family. Authz moves from "role in library" to "owner, shared with you, or public". Every check changes, `/play` included (D52).
- **D2/D43/D44:** open sign-up with Microsoft/Google, default uploader in your own library. See the BACKLOG item. It comes last in this epic, after per-user libraries exist.
- **Kids' content going public:** parent/admin approval to make a kid's playlist public, plus report and take-down. Song titles often carry kids' names (D32's reason).
- **Search:** Table Storage (D3) is fine for a small public-playlist index. Real search at scale means a search service or the BACKLOG "database beyond Table Storage" item.
- **Egress:** public playlists mean more listeners, which is when the CDN backlog item starts to pay off (D10).

## Sprint outline (to be detailed at /start-sprint)
- 11.1 Per-user libraries: a library per person, created on first sign-in. Migrate today's family songs to each uploader's library, plus a family shared playlist.
- 11.2 Playlists: create, edit, order; private / shared-with-users / public. Authz rewrite (D20 successor).
- 11.3 Playlist page: my playlists, shared with me, public; play a playlist.
- 11.4 Search public playlists.
- 11.5 Open sign-up (Microsoft/Google, default uploader in own library). Revisits D2; see BACKLOG.

## Future, not in this epic
- **Teaser plays before sign-in** (a few plays for anonymous visitors). This **changes D22**, the always-on auth invariant, so it needs its own decision entry and owner sign-off when proposed.
