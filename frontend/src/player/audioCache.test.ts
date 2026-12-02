// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackSource } from '@slaylist/shared';
import { AUDIO_CACHE, clearDeviceAudio, forgetSong, localAudioUrl } from './audioCache.js';

/** A minimal in-memory CacheStorage: enough of the Cache API for these tests. */
function fakeCaches(opts: { putFails?: boolean } = {}) {
  const stores = new Map<string, Map<string, Response>>();
  const abs = (k: string | Request) => new URL(typeof k === 'string' ? k : k.url, 'http://localhost/').href;
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name)!;
    return {
      match: async (k: string) => m.get(abs(k))?.clone(),
      put: async (k: string, r: Response) => {
        if (opts.putFails) throw new DOMException('full', 'QuotaExceededError');
        m.set(abs(k), r);
      },
      delete: async (k: Request) => m.delete(abs(k)),
      keys: async () => [...m.keys()].map((u) => new Request(u)),
    } as unknown as Cache;
  };
  return { stores, storage: { open } as unknown as CacheStorage };
}

const src = (cacheKey = 'song_1:0x1', n = 1): PlaybackSource => ({
  kind: 'signed-url',
  url: `https://acct.blob.core.windows.net/finished/x.m4a?sig=${n}`,
  expiresAt: '2026-12-02T01:00:00.000Z',
  cacheKey,
  contentType: 'audio/mp4',
});

let fetchMock: ReturnType<typeof vi.fn>;
let made = 0;

beforeEach(() => {
  made = 0;
  fetchMock = vi.fn(async () => new Response(new Blob(['AUDIO']), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => `blob:local/${++made}`, revokeObjectURL: () => undefined }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('audioCache (Sprint 8.2, D53)', () => {
  it('no Cache API: returns null so the player streams the link', async () => {
    vi.stubGlobal('caches', undefined);
    expect(await localAudioUrl(src())).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('downloads once, then replays from the device with no download', async () => {
    const { storage } = fakeCaches();
    vi.stubGlobal('caches', storage);
    const first = await localAudioUrl(src());
    expect(first).toEqual({ url: 'blob:local/1', fromCache: false });
    expect(fetchMock).toHaveBeenCalledWith(src().url, { mode: 'cors', credentials: 'omit' });

    // A fresh signed link for the same audio (same cacheKey) is a cache hit.
    const again = await localAudioUrl(src('song_1:0x1', 2));
    expect(again?.fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-transcoded audio (new etag) replaces the old copy; other songs are untouched', async () => {
    const { storage, stores } = fakeCaches();
    vi.stubGlobal('caches', storage);
    await localAudioUrl(src('song_1:0x1'));
    await localAudioUrl(src('song_2:0x9'));
    await localAudioUrl(src('song_1:0x2'));
    const keys = [...stores.get(AUDIO_CACHE)!.keys()].map((u) => decodeURIComponent(new URL(u).pathname));
    expect(keys.sort()).toEqual(['/__audio/song_1:0x2', '/__audio/song_2:0x9']);
  });

  it('a failed download (CORS, network, 403) falls back to streaming', async () => {
    vi.stubGlobal('caches', fakeCaches().storage);
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await localAudioUrl(src())).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response('no', { status: 403 }));
    expect(await localAudioUrl(src())).toBeNull();
  });

  it('a full device (quota) still plays what was downloaded', async () => {
    vi.stubGlobal('caches', fakeCaches({ putFails: true }).storage);
    expect(await localAudioUrl(src())).toEqual({ url: 'blob:local/1', fromCache: false });
  });

  it('clearDeviceAudio (sign-out) drops every cached song', async () => {
    const del = vi.fn(async () => true);
    vi.stubGlobal('caches', { delete: del });
    await clearDeviceAudio();
    expect(del).toHaveBeenCalledWith(AUDIO_CACHE);
    vi.stubGlobal('caches', undefined);
    await expect(clearDeviceAudio()).resolves.toBeUndefined();
  });

  it('forgetSong drops only that song', async () => {
    const { storage, stores } = fakeCaches();
    vi.stubGlobal('caches', storage);
    await localAudioUrl(src('song_1:0x1'));
    await localAudioUrl(src('song_2:0x9'));
    await forgetSong('song_1');
    expect(stores.get(AUDIO_CACHE)!.size).toBe(1);
    expect(await localAudioUrl(src('song_1:0x1'))).toEqual({ url: expect.any(String), fromCache: false });
  });
});
