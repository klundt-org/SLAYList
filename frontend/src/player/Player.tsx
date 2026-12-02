// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 8.1 — the audio player.
 *
 * Asks the API how to play the chosen song (`GET /api/songs/{id}/play` → `PlaybackSource`, D52)
 * and plays it in one `<audio>` element. It switches on `source.kind`, so a future delivery
 * mechanism adds a branch here and nothing else changes.
 *
 * - Only `ready` songs get a Play button (SongList). The API enforces it too (409).
 * - The signed link expires after about an hour. If the element errors on a link we already
 *   played, we ask for a fresh one once and resume where it stopped (a long pause outlives the link).
 * - A browser that blocks autoplay after the network round-trip (iOS Safari can) leaves the song
 *   loaded with its controls visible, so one more tap starts it.
 *
 * PII (D32): the console only ever gets the songId and the error kind, never the title or the URL.
 * Real mobile-first styling is Sprint 8.3.
 */

import { useEffect, useRef, useState } from 'react';
import type { PlaybackSource, Song } from '@slaylist/shared';
import { useApiFetch } from '../api/client.js';

type Status =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready' }
  | { kind: 'tap-to-play' }
  | { kind: 'error'; message: string };

/** Plain-words messages for a family member on a phone. */
function messageFor(status: number): string {
  if (status === 409) return 'This song isn’t ready to play yet.';
  if (status === 404) return 'This song isn’t available any more.';
  if (status === 401 || status === 403) return 'You don’t have access to play this song.';
  return 'Couldn’t play this song just now. Try again in a moment.';
}

export function Player({ song }: { song: Song | null }) {
  const apiFetch = useApiFetch();
  const audioRef = useRef<HTMLAudioElement>(null);
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  // One refresh per loaded source: a second error on a fresh link is a real failure.
  const refreshedRef = useRef(false);
  // The song currently loaded: a late refresh for a song the listener has moved past is dropped.
  const currentIdRef = useRef<string | null>(null);

  async function fetchSource(id: string): Promise<PlaybackSource | { error: string }> {
    const res = await apiFetch(`/api/songs/${encodeURIComponent(id)}/play`);
    if (!res.ok) return { error: messageFor(res.status) };
    return (await res.json()) as PlaybackSource;
  }

  async function start(audio: HTMLAudioElement, source: PlaybackSource, resumeAt = 0) {
    switch (source.kind) {
      case 'signed-url':
        audio.src = source.url;
        break;
    }
    if (resumeAt > 0) audio.currentTime = resumeAt;
    try {
      await audio.play();
      setStatus({ kind: 'ready' });
    } catch (err) {
      setStatus((err as { name?: string }).name === 'NotAllowedError' ? { kind: 'tap-to-play' } : { kind: 'ready' });
    }
  }

  useEffect(() => {
    const audio = audioRef.current;
    if (!song || !audio) return;
    let cancelled = false;
    refreshedRef.current = false;
    currentIdRef.current = song.id;
    audio.pause();
    setStatus({ kind: 'loading' });
    (async () => {
      try {
        const source = await fetchSource(song.id);
        if (cancelled) return;
        if ('error' in source) return setStatus({ kind: 'error', message: source.error });
        await start(audio, source);
      } catch (err) {
        if (cancelled) return;
        console.error('Playback request failed', { songId: song.id, name: (err as Error)?.name }); // D32
        setStatus({ kind: 'error', message: messageFor(0) });
      }
    })();
    return () => {
      cancelled = true;
    };
    // apiFetch is stable per account; a new song id is the only trigger.
  }, [song?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The element failed mid-play: most likely the link expired. Re-ask once and resume. */
  async function onAudioError() {
    const audio = audioRef.current;
    if (!song || !audio || status.kind === 'loading') return;
    const id = song.id;
    if (refreshedRef.current) {
      console.error('Audio element error', { songId: song.id, code: audio.error?.code }); // D32
      setStatus({ kind: 'error', message: messageFor(0) });
      return;
    }
    refreshedRef.current = true;
    const resumeAt = audio.currentTime;
    try {
      const source = await fetchSource(id);
      if (currentIdRef.current !== id) return; // the listener picked another song meanwhile
      if ('error' in source) return setStatus({ kind: 'error', message: source.error });
      await start(audio, source, resumeAt);
    } catch {
      if (currentIdRef.current !== id) return;
      setStatus({ kind: 'error', message: messageFor(0) });
    }
  }

  return (
    <section className="player" aria-label="Player" hidden={!song}>
      {song && <p className="player-title">{song.title}</p>}
      {status.kind === 'loading' && <p className="player-note">Loading…</p>}
      {status.kind === 'tap-to-play' && <p className="player-note">Tap play to start.</p>}
      {status.kind === 'error' && (
        <p className="player-error" role="alert">
          {status.message}
        </p>
      )}
      <audio ref={audioRef} controls preload="none" onError={() => void onAudioError()} />
    </section>
  );
}
