// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The barebones "all songs" list (Sprint 4.3) — reads real metadata from the API and shows
 * title / owner / genre / state. Deactivated records are already filtered out server-side (D45), so
 * this just renders the list it's given. Sprint 8.1: `ready` rows get a Play button (only `ready`
 * songs are playable; the API enforces it too).
 *
 * Sprint 8.3: a mobile-first list (one row per song: a big Play button, the title, then owner and
 * genre underneath) instead of a five-column table that didn't fit a phone.
 */

import type { Song } from '@slaylist/shared';
import { useSongs } from './useSongs.js';

export function SongList({
  reloadKey = 0,
  onPlay,
  playingId,
}: {
  reloadKey?: number;
  onPlay?: (song: Song) => void;
  playingId?: string;
}) {
  const state = useSongs(reloadKey);

  if (state.status === 'loading') return <p>Loading songs…</p>;
  if (state.status === 'error') return <p>Couldn’t load songs just now. Try refreshing the page.</p>;
  if (state.songs.length === 0) return <p>No songs yet.</p>;

  return (
    <ul className="song-list">
      {state.songs.map((song) => {
        const playing = song.id === playingId;
        return (
          <li key={song.id} className={playing ? 'song is-playing' : 'song'} aria-current={playing || undefined}>
            {onPlay &&
              (song.state === 'ready' ? (
                <button type="button" className="play-button" onClick={() => onPlay(song)} aria-label={`Play ${song.title}`}>
                  {playing ? '♪' : '▶'}
                </button>
              ) : (
                <span className="play-spacer" aria-hidden="true" />
              ))}
            <div className="song-main">
              <span className="song-title">{song.title}</span>
              <span className="song-meta">
                <span className="song-owner">{song.ownerDisplayName}</span>
                {song.genre && <span className="song-genre">{song.genre}</span>}
              </span>
            </div>
            <span className={`state state-${song.state}`}>{song.state}</span>
          </li>
        );
      })}
    </ul>
  );
}
