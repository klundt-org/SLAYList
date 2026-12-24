// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState } from 'react';
import { AuthenticatedTemplate, UnauthenticatedTemplate, useMsal } from '@azure/msal-react';
import { InteractionRequiredAuthError } from '@azure/msal-browser';
import { loginRequest } from './auth/msalConfig.js';
import { useApiFetch } from './api/client.js';
import type { Song } from '@slaylist/shared';
import { Player } from './player/Player.js';
import { clearDeviceAudio, forgetSong } from './player/audioCache.js';
import { SongList, type SongAction } from './songs/SongList.js';
import { UploadForm } from './upload/UploadForm.js';
import { FamilyPage, InviteBanner, useFamilies } from './family/FamilyPage.js';

/**
 * Sprint 3.4 — the login gate + role proof.
 *
 * The app now REQUIRES login to show anything beyond the sign-in gate — this retires the
 * Epic-2→Epic-3 "trivial skeleton only" window (the D22 corollary). Anonymous visitors see only the
 * branded gate + the AGPL §13 source-link footer; signed-in users see their resolved role (the
 * end-to-end proof) plus a dev health indicator.
 *
 * IMPORTANT — this client gate is UX, not the security boundary (D22/D43/D44). The real gate is the
 * API: every `/api/*` data request validates the bearer token and returns 401 without a valid,
 * role-bearing one (`api/src/auth.ts`). A determined anonymous client can still fetch the static
 * shell — which holds no family data. Never treat the UI gate as the access control.
 *
 * PII (D32): nothing here logs a name/email; the role string carries no PII. Sprint 8.3 made the
 * layout mobile-first (`App.css`) and installable (`public/manifest.webmanifest`); the player
 * (Sprint 8.1) lives in `player/Player.tsx`. Sprint 8.4 turned the anonymous view into a splash page.
 */

type HealthState = 'loading' | 'ok' | 'unreachable';

const SOURCE_REPO_URL = 'https://github.com/klundt-org/SLAYList';

export function App() {
  return (
    <main className="app">
      <UnauthenticatedTemplate>
        <Splash />
      </UnauthenticatedTemplate>
      <AuthenticatedTemplate>
        <header className="app-header">
          <h1>SLAYList</h1>
          <SignOutButton />
        </header>
        <SignedInApp />
      </AuthenticatedTemplate>

      <footer className="footer">
        <a href={SOURCE_REPO_URL} rel="noopener noreferrer">
          Source code (AGPL-3.0-or-later)
        </a>
      </footer>
    </main>
  );
}

/**
 * Sprint 8.4 — the anonymous view: a splash page with one action, Sign in.
 *
 * Nothing here calls the API or redirects to Microsoft on its own (D22): the visitor sees the brand
 * and a button, and the sign-in redirect starts only when they tap it. This is also where a future
 * teaser would go, but teaser plays before sign-in would change D22 and need their own decision.
 */
function Splash() {
  const { instance } = useMsal();
  return (
    <section className="splash">
      <img className="splash-icon" src="/icon-192.png" alt="" width={96} height={96} />
      <h1>SLAYList</h1>
      <p className="splash-tagline">The songs we make, on every phone, tablet and laptop.</p>
      <p>Private family music library. Please sign in to continue.</p>
      <button
        type="button"
        className="button-big"
        onClick={() => void instance.loginRedirect({ ...loginRequest, prompt: 'select_account' })}
      >
        Sign in
      </button>
      <p className="splash-fine">Only family accounts can sign in.</p>
    </section>
  );
}

/** Sign out: clears the device's cached songs first (D53), then signs out of Microsoft. */
function SignOutButton() {
  const { instance } = useMsal();
  return (
    <button type="button" className="button-quiet" onClick={() => void clearDeviceAudio().then(() => instance.logoutRedirect())}>
      Sign out
    </button>
  );
}

/** Signed-in view: songs + player first (the point of the app), then upload for uploaders. */
function SignedInApp() {
  const { role, ownerOid } = useRole();
  const health = useHealth();
  const [reloadKey, setReloadKey] = useState(0);
  const [playing, setPlaying] = useState<Song | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  // Sprint 11.1: two views, Songs (the point of the app) and Family.
  const [view, setView] = useState<'songs' | 'family'>('songs');
  const families = useFamilies();
  const refreshSongs = () => setReloadKey((k) => k + 1); // nicknames may have changed

  // Sprint 10.1: a song that was just hidden or deleted stops playing and leaves the device (D53).
  function onSongChanged(song: Song, action: SongAction) {
    if (action === 'restore') return;
    if (playing?.id === song.id) setPlaying(null);
    void forgetSong(song.id);
  }

  // 'loading' | 'error' | 'none' are UI states, not real roles (roles are listener/uploader/admin).
  const isRealRole = role !== 'loading' && role !== 'error' && role !== 'none';
  const canUpload = role === 'uploader' || role === 'admin';

  return (
    <section className="auth">
      {role === 'loading' && <p>Signed in. Checking your role…</p>}
      {role === 'error' && <p>Signed in, but we couldn’t load your role just now. Try refreshing the page.</p>}
      {role === 'none' && (
        <p>Signed in — but your account doesn’t have a role yet. Ask an admin to grant you access.</p>
      )}
      {isRealRole && (
        <p className="whoami">
          Signed in as <span className="role">{role}</span>
        </p>
      )}

      {isRealRole && <InviteBanner load={families.load} reload={families.reload} onJoined={refreshSongs} />}

      {isRealRole && (
        <nav className="view-switch" aria-label="Views">
          <button type="button" aria-pressed={view === 'songs'} onClick={() => setView('songs')}>
            Songs
          </button>
          <button type="button" aria-pressed={view === 'family'} onClick={() => setView('family')}>
            Family
          </button>
        </nav>
      )}

      {isRealRole && view === 'family' && (
        <FamilyPage load={families.load} reload={families.reload} role={role} ownerOid={ownerOid} onChanged={refreshSongs} />
      )}

      {/* The song list reads real metadata (Sprint 4.3). Only shown once a real role resolves —
          an account with no role gets 403 from /api/songs, so there's nothing to list.
          Sprint 8.3: the player comes after the list so it can stick to the bottom of the screen.
          Sprint 11.1: kept mounted (hidden) on the Family view so the list keeps its state. */}
      {isRealRole && (
        <section className="songs" hidden={view !== 'songs'}>
          <h2>Songs</h2>
          {role === 'admin' && (
            <label className="show-hidden">
              <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
              Show hidden songs
            </label>
          )}
          <SongList
            reloadKey={reloadKey}
            onPlay={setPlaying}
            playingId={playing?.id}
            viewer={{ role, ownerOid }}
            includeHidden={role === 'admin' && showHidden}
            onChanged={onSongChanged}
          />
        </section>
      )}

      {/* Upload form (Sprint 5.2) — uploader/admin only (the API enforces the role too). */}
      {canUpload && view === 'songs' && <UploadForm onUploaded={() => setReloadKey((k) => k + 1)} />}

      {/* Sprint 11.1: outside the views, so it stays on screen (and pausable) on the Family view. */}
      {isRealRole && <Player song={playing} />}

      {import.meta.env.DEV && (
        <p>
          API: <span className={`status status-${health}`}>{healthLabel(health)}</span>
        </p>
      )}
    </section>
  );
}

/**
 * Read GET /api/me (through the shared authenticated client) to resolve the caller's role.
 * Returns the role string, or a UI sentinel ('loading' | 'error' | 'none'), plus the caller's
 * opaque `ownerOid` (Sprint 10.1: used to offer "Hide" on their own songs).
 */
function useRole(): { role: string; ownerOid?: string } {
  const apiFetch = useApiFetch();
  const [role, setRole] = useState<string>('loading');
  const [ownerOid, setOwnerOid] = useState<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch('/api/me');
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const body = (await res.json()) as { role?: string | null; ownerOid?: string };
        if (!cancelled) {
          setRole(body.role ?? 'none');
          setOwnerOid(typeof body.ownerOid === 'string' ? body.ownerOid : undefined);
        }
      } catch (err) {
        if (err instanceof InteractionRequiredAuthError) return; // a redirect is in flight
        if (!cancelled) {
          setRole('error');
          // D32: nothing here is PII — the role lookup carries no name/email.
          console.error('Role lookup failed', err);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch]);

  return { role, ownerOid };
}

function useHealth(): HealthState {
  const [health, setHealth] = useState<HealthState>('loading');
  useEffect(() => {
    // Dev-only wiring indicator (see the render guard below) — don't even fetch in the built app,
    // where the role round-trip already proves the frontend↔API wire and the family user has no
    // use for "API: ok".
    if (!import.meta.env.DEV) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/health');
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const body = (await res.json()) as { status?: string };
        if (!cancelled) {
          setHealth(body.status === 'ok' ? 'ok' : 'unreachable');
        }
      } catch (err) {
        if (!cancelled) {
          setHealth('unreachable');
          console.error('Health check fetch failed', err);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return health;
}

function healthLabel(state: HealthState): string {
  switch (state) {
    case 'loading':
      return 'checking…';
    case 'ok':
      return 'ok';
    case 'unreachable':
      return 'unreachable';
  }
}
