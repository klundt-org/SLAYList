// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 8.2: keep finished audio on the device so replays don't re-download it from Azure (D53).
 *
 * The signed link changes on every `/play` call, so the browser's HTTP cache can't recognise a
 * replay. Instead the audio goes into the Cache API under the song's `cacheKey` (`songId:etag`).
 * That key stays the same across link refreshes and changes only if the audio itself changes.
 *
 * - **Every play still asks `/play` first.** That is the auth, role and `ready` check (D52), so a
 *   deactivated song stops playing even when its audio is still on the device (`forgetSong` drops it).
 * - **Miss:** download the whole file once, store it, and play it from memory. A replay costs no egress.
 * - **Anything goes wrong** (no Cache API, CORS, quota, network): return `null` and the caller
 *   streams the signed link exactly as in 8.1. Caching never stops a song from playing.
 *
 * PII (D32): nothing here logs; keys hold the opaque songId and the blob etag, never a title.
 */

import type { PlaybackSource } from '@slaylist/shared';

/** Bump the version to drop every cached song at once (for example after a format change). */
export const AUDIO_CACHE = 'slaylist-audio-v1';

const PREFIX = '/__audio/';
const keyUrl = (cacheKey: string) => `${PREFIX}${encodeURIComponent(cacheKey)}`;
const songOf = (cacheKey: string) => cacheKey.slice(0, cacheKey.lastIndexOf(':'));

function cacheStorage(): CacheStorage | null {
  try {
    return typeof caches === 'undefined' ? null : caches;
  } catch {
    return null; // some private modes throw on access
  }
}

/** Cached keys (decoded `cacheKey`s) belonging to `songId`. */
async function keysFor(cache: Cache, songId: string): Promise<Array<{ req: Request; key: string }>> {
  const out: Array<{ req: Request; key: string }> = [];
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith(PREFIX)) continue;
    const key = decodeURIComponent(path.slice(PREFIX.length));
    if (songOf(key) === songId) out.push({ req, key });
  }
  return out;
}

export type LocalAudio = { url: string; fromCache: boolean };

/**
 * A local `blob:` URL for this song's audio, from the device cache or freshly downloaded into it.
 * `null` means "stream `source.url` instead". The caller revokes the URL when done with it.
 */
export async function localAudioUrl(source: PlaybackSource): Promise<LocalAudio | null> {
  const storage = cacheStorage();
  if (!storage || source.kind !== 'signed-url') return null;
  try {
    const cache = await storage.open(AUDIO_CACHE);
    const hit = await cache.match(keyUrl(source.cacheKey));
    if (hit) return { url: URL.createObjectURL(await hit.blob()), fromCache: true };

    const res = await fetch(source.url, { mode: 'cors', credentials: 'omit' });
    if (!res.ok) return null;
    const blob = await res.blob();
    try {
      // A re-transcoded song has a new etag: drop its old copy so the device keeps one per song.
      for (const old of await keysFor(cache, songOf(source.cacheKey))) await cache.delete(old.req);
      await cache.put(keyUrl(source.cacheKey), new Response(blob, { headers: { 'Content-Type': source.contentType } }));
    } catch {
      // Quota or a private mode: still play what we downloaded.
    }
    return { url: URL.createObjectURL(blob), fromCache: false };
  } catch {
    return null;
  }
}

/** Drop every cached song from the device (on sign-out, so a shared device keeps no family audio). Never throws. */
export async function clearDeviceAudio(): Promise<void> {
  try {
    await cacheStorage()?.delete(AUDIO_CACHE);
  } catch {
    // best effort
  }
}

/** Drop a song's audio from the device (it was deactivated or deleted). Never throws. */
export async function forgetSong(songId: string): Promise<void> {
  const storage = cacheStorage();
  if (!storage) return;
  try {
    const cache = await storage.open(AUDIO_CACHE);
    for (const k of await keysFor(cache, songId)) await cache.delete(k.req);
  } catch {
    // best effort
  }
}
