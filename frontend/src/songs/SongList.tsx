// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The barebones "all songs" list (Sprint 4.3) — reads real metadata from the API and shows
 * title / owner / genre / state. Deactivated records are filtered out server-side (D45) unless an
 * admin asks for them. Sprint 8.1: `ready` rows get a Play button (only `ready` songs are
 * playable; the API enforces it too).
 *
 * Sprint 8.3: a mobile-first list (one row per song: a big Play button, the title, then owner and
 * genre underneath) instead of a five-column table that didn't fit a phone.
 *
 * Sprint 10.1: the hide / restore / delete-forever actions. An uploader sees "Hide" on their own
 * songs, an admin on every song. With "Show hidden songs" on, an admin sees hidden songs with
 * "Restore" and "Delete forever". Each action asks first. These buttons are UX only: the API checks
 * the role and ownership itself on every call. PII (D32): errors are logged without titles.
 */

import { useState } from 'react';
import { InteractionRequiredAuthError } from '@azure/msal-browser';
import type { Song } from '@slaylist/shared';
import { useApiFetch } from '../api/client.js';
import { useSongs } from './useSongs.js';

export type SongAction = 'hide' | 'restore' | 'delete';

/** Who is looking at the list, for deciding which actions to offer. */
export interface Viewer {
  role: string;
  ownerOid?: string;
}

/** Labels shown instead of the raw state names. */
const STATE_LABEL: Record<string, string> = { deactivated: 'hidden' };

const CONFIRM: Record<SongAction, (song: Song, viewer: Viewer) => string> = {
  hide: (song, viewer) =>
    `Hide “${song.title}”? It won’t show up or play for anyone.` +
    (viewer.role === 'admin' ? ' You can bring it back from “Show hidden songs”.' : ' Ask an admin if you want it back.'),
  restore: (song) => `Bring back “${song.title}”?`,
  delete: (song) =>
    `Delete “${song.title}” forever? It can’t be played again. The original upload is kept in the archive.`,
};

const FAILED: Record<SongAction, string> = {
  hide: 'Couldn’t hide that song. Try again.',
  restore: 'Couldn’t bring that song back. Try again.',
  delete: 'Couldn’t delete that song. Try again.',
};

function canHide(song: Song, viewer?: Viewer): boolean {
  if (!viewer || song.state === 'deactivated') return false;
  return viewer.role === 'admin' || (viewer.role === 'uploader' && !!viewer.ownerOid && song.ownerOid === viewer.ownerOid);
}

export function SongList({
  reloadKey = 0,
  onPlay,
  playingId,
  viewer,
  includeHidden = false,
  onChanged,
}: {
  reloadKey?: number;
  onPlay?: (song: Song) => void;
  playingId?: string;
  viewer?: Viewer;
  includeHidden?: boolean;
  onChanged?: (song: Song, action: SongAction) => void;
}) {
  const apiFetch = useApiFetch();
  const [ownReload, setOwnReload] = useState(0);
  const state = useSongs(reloadKey + ownReload, includeHidden);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(song: Song, action: SongAction) {
    if (!viewer || !window.confirm(CONFIRM[action](song, viewer))) return;
    setBusyId(song.id);
    setError(null);
    try {
      const path = `/api/songs/${encodeURIComponent(song.id)}`;
      const res =
        action === 'delete'
          ? await apiFetch(path, { method: 'DELETE' })
          : await apiFetch(`${path}/${action === 'hide' ? 'deactivate' : 'restore'}`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setOwnReload((n) => n + 1);
      onChanged?.(song, action);
    } catch (err) {
      if (err instanceof InteractionRequiredAuthError) return; // a redirect is in flight
      console.error(`Song ${action} failed`, err); // D32: no title in the log
      setError(FAILED[action]);
    } finally {
      setBusyId(null);
    }
  }

  if (state.status === 'loading') return <p>Loading songs…</p>;
  if (state.status === 'error') return <p>Couldn’t load songs just now. Try refreshing the page.</p>;
  if (state.songs.length === 0) return <p>{includeHidden ? 'No songs, hidden or otherwise.' : 'No songs yet.'}</p>;

  const isAdmin = viewer?.role === 'admin';

  return (
    <>
      {error && (
        <p className="song-error" role="alert">
          {error}
        </p>
      )}
      <ul className="song-list">
        {state.songs.map((song) => {
          const playing = song.id === playingId;
          const hidden = song.state === 'deactivated';
          const busy = busyId === song.id;
          const classes = ['song', playing && 'is-playing', hidden && 'is-hidden'].filter(Boolean).join(' ');
          return (
            <li key={song.id} className={classes} aria-current={playing || undefined}>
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
                  <span className="song-owner">{song.ownerNickname || song.ownerDisplayName}</span>
                  {song.genre && <span className="song-genre">{song.genre}</span>}
                </span>
                {(canHide(song, viewer) || (hidden && isAdmin)) && (
                  <span className="song-actions">
                    {canHide(song, viewer) && (
                      <button type="button" className="button-small" disabled={busy} onClick={() => void act(song, 'hide')} aria-label={`Hide ${song.title}`}>
                        Hide
                      </button>
                    )}
                    {hidden && isAdmin && (
                      <>
                        <button type="button" className="button-small" disabled={busy} onClick={() => void act(song, 'restore')} aria-label={`Restore ${song.title}`}>
                          Restore
                        </button>
                        <button type="button" className="button-small button-danger" disabled={busy} onClick={() => void act(song, 'delete')} aria-label={`Delete ${song.title} forever`}>
                          Delete forever
                        </button>
                      </>
                    )}
                  </span>
                )}
              </div>
              <span className={`state state-${song.state}`}>{STATE_LABEL[song.state] ?? song.state}</span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
