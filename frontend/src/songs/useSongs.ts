// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Loads the library's songs from `GET /api/songs` (Sprint 4.3).
 *
 * The API already scopes the list to the caller's library and hides `deactivated` records by
 * default (D20/D45), so the client just renders what it receives. Returns a small state machine:
 * loading -> ready(songs) | error. PII (D32): errors are logged without any song title/owner.
 *
 * Sprint 7.3 — while any song is `processing`, the list re-checks itself so `ready`/`failed`
 * appears with no manual refresh. Back-off 5 s -> 30 s; it stops as soon as nothing is
 * processing, so an idle library costs zero requests. A failed background re-check keeps the list
 * already on screen (it just tries again on the next tick) rather than flipping to the error state.
 */

import { useEffect, useState } from 'react';
import { InteractionRequiredAuthError } from '@azure/msal-browser';
import type { Song } from '@slaylist/shared';
import { useApiFetch } from '../api/client.js';

export type SongsState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; songs: Song[] };

/** First re-check delay while something is processing, and the back-off ceiling. */
export const POLL_MIN_MS = 5_000;
export const POLL_MAX_MS = 30_000;

/**
 * `includeHidden` (Sprint 10.1) asks for deactivated songs too. The API honours it for admins only;
 * for anyone else it is ignored server-side.
 */
export function useSongs(reloadKey = 0, includeHidden = false): SongsState {
  const apiFetch = useApiFetch();
  const [state, setState] = useState<SongsState>({ status: 'loading' });
  // Bumped by the processing re-check timer; `poll.n` 0 = a foreground load.
  const [poll, setPoll] = useState({ n: 0, delay: POLL_MIN_MS });

  // A new upload (reloadKey bump) or a filter change restarts the back-off at its fastest.
  useEffect(() => {
    setPoll({ n: 0, delay: POLL_MIN_MS });
  }, [reloadKey, includeHidden]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch(includeHidden ? '/api/songs?includeDeactivated=true' : '/api/songs');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { songs: Song[] };
        if (!cancelled) setState({ status: 'ready', songs: body.songs });
      } catch (err) {
        if (err instanceof InteractionRequiredAuthError) return; // a redirect is in flight
        if (cancelled) return;
        console.error('Song list fetch failed', err); // D32: no PII in the log
        // Background re-check: keep what's on screen; the next tick retries.
        setState((prev) => (poll.n > 0 && prev.status === 'ready' ? prev : { status: 'error' }));
      }
    })();
    return () => {
      cancelled = true;
    };
    // reloadKey bump re-runs the fetch (e.g. after an upload adds a record); poll.n re-checks.
  }, [apiFetch, reloadKey, includeHidden, poll.n]);

  const anyProcessing = state.status === 'ready' && state.songs.some((s) => s.state === 'processing');
  useEffect(() => {
    if (!anyProcessing) return;
    const t = setTimeout(
      () => setPoll((p) => ({ n: p.n + 1, delay: Math.min(Math.round(p.delay * 1.5), POLL_MAX_MS) })),
      poll.delay,
    );
    return () => clearTimeout(t);
  }, [anyProcessing, state, poll.delay]);

  return state;
}
