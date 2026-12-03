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

> **Done (2026-12-03).** The layout is mobile-first: songs are rows with a 44px ▶ button, long titles truncate instead of widening the page, the player sticks to the bottom of the screen clear of the iPhone home indicator, inputs are 16px so iOS doesn't zoom, and light/dark follow the device. A web app manifest and icons make it installable; SWA serves the manifest as `application/manifest+json`. Checked live on dev at phone width with no horizontal overflow, and the owner confirmed the signed-in app looks right. Trying an actual home-screen install is left for prod (owner choice). No service worker yet: Chrome and Safari install without one, and offline play stays a later PWA step (D13).

## Sprint 8.4 — Splash page  **[Agent]**  *(added 2026-12-03, owner request)*
- As a visitor, I want a welcoming landing page that says what SLAYList is, with a clear Sign in button, instead of being sent straight to a bare sign-in prompt.
Acceptance: anonymous visitors see a branded, mobile-first splash page (name, a short line, Sign in). Nothing redirects to Microsoft until they tap Sign in. No song data or API call before sign-in (D22). The AGPL source link stays visible. The signed-in flow is unchanged.
Note: the page is the future home of any teaser, but teaser plays before sign-in change D22 and are **not** in scope (Epic 11 notes).

> **Done (2026-12-03).** Signed-out visitors see a splash: the app icon, the name, a one-line tagline, a large Sign in button, and a note that only family accounts can sign in. The footer source link stays. The redirect to Microsoft starts only on the tap, and nothing calls the API before sign-in (tested, and confirmed in a phone-width production build with no API or Microsoft requests). While previewing, the sprint found and fixed a real bug: a failed or cancelled sign-in redirect made MSAL's startup throw, leaving a blank page. Startup (`auth/bootstrap.ts`) now never rejects, so the splash shows and the visitor can try again; only MSAL's error code is logged (D32).

---
### Reviewer focus (/wrap-sprint)
- Support (lead): genuinely usable by kids on a phone; clear states (playing, loading, failed).
- Infosec: finished audio access still authenticated/authorized — not a public URL anyone can hit; signed/scoped access as appropriate.
- Sr dev: caching correct (no stale-forever; deactivated songs stop playing).
- Solution architect: PWA-shaped per D13; no desktop-only assumptions blocking the Android path.
- DevOps: egress actually reduced by caching (sanity-check).
