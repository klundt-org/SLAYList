# Epic 8 — Playback & Listener Experience

**Goal:** The first epic that delivers the actual emotional goal — kids hearing their songs on their devices.

**Exit criterion:** your kids can log in and play their songs on a phone.

**Guardrails:** browser-cache the audio (egress saver + PWA groundwork, D13). Mobile-first.

---

## Sprint 8.1 — Audio player + serve from finished blob  **[Agent]**
- As a listener, I want to play a `ready` song from the library.
Acceptance: player plays finished audio; only `ready` songs are playable; access is authenticated.

> **Done (2026-12-02).** Playback was verified live on dev by a signed-in family member. Only `ready` songs get a Play button, and the API refuses anything else with 409. Access needs a valid, role-bearing token (anonymous → 401), and the audio comes through a short-lived signed link to one file in the private `finished` container (D52). The wrap review found one race: a link refresh for a song the listener had already moved past could take over the player. It was fixed in-sprint with a test.

## Sprint 8.2 — Browser/Cache-API local caching  **[Agent]**
- As the owner, I want repeat plays served from the device cache so they don't re-hit Azure egress.
Acceptance: correct cache headers; replays serve locally; this lays the PWA caching groundwork.

> **Done (2026-12-02).** Replays serve locally: verified live on dev, where a replay made zero storage downloads. "Correct cache headers" became a content key (D53): the signed link changes every play, so the HTTP cache can't recognise a replay. The audio goes into the Cache API under `songId:etag` instead, while `/play` stays `no-store`. Freshness is covered three ways: every play asks `/play` first, a deactivated song is dropped, and a re-transcode replaces the copy. The same cache and keys are what a PWA service worker would use. The wrap review added one fix in-sprint: sign-out clears the device's cached songs. An LRU size cap is deferred (BACKLOG, LOW).

## Sprint 8.3 — Mobile-first polish  **[Agent]**
- As a kid, I want it to feel good on a phone/tablet.
Acceptance: touch-friendly, responsive; basic PWA manifest so it's installable to the home screen.

---
### Reviewer focus (/wrap-sprint)
- Support (lead): genuinely usable by kids on a phone; clear states (playing, loading, failed).
- Infosec: finished audio access still authenticated/authorized — not a public URL anyone can hit; signed/scoped access as appropriate.
- Sr dev: caching correct (no stale-forever; deactivated songs stop playing).
- Solution architect: PWA-shaped per D13; no desktop-only assumptions blocking the Android path.
- DevOps: egress actually reduced by caching (sanity-check).
