// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequest, InvocationContext } from '@azure/functions';
import type { Caller } from '../auth.js';
import type { Song } from '@slaylist/shared';

vi.mock('../auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth.js')>();
  return { ...actual, getCaller: vi.fn() };
});
vi.mock('../songs/repo.js', () => ({ getSongsRepository: vi.fn() }));
vi.mock('../songs/finishedStore.js', () => ({ signFinished: vi.fn() }));

const { getCaller } = await import('../auth.js');
const { getSongsRepository } = await import('../songs/repo.js');
const { signFinished } = await import('../songs/finishedStore.js');
const { playSong, isOwnFinishedBlob } = await import('./play.js');

const mockGetCaller = vi.mocked(getCaller);
const mockSign = vi.mocked(signFinished);
let repoGet: ReturnType<typeof vi.fn>;

const SONG_ID = 'song_abc123';
// D32 canary: the blob name embeds a "kid's name".
const BLOB = 'kidname-rainbow_20261202-101500_abc123.m4a';
const SIGNED_URL = 'https://acct.blob.core.windows.net/finished/x?sig=SECRET';

function song(over: Partial<Song> = {}): Song {
  return {
    id: SONG_ID,
    libraryId: 'slaylist-home',
    title: 'Kidname Rainbow',
    ownerOid: 'oid-up',
    ownerDisplayName: 'kid@example.com',
    state: 'ready',
    createdAt: '2026-12-02T00:00:00Z',
    blobPath: BLOB,
    format: 'm4a',
    ...over,
  };
}

const req = (id = SONG_ID) => ({ params: { id }, headers: new Map() }) as unknown as HttpRequest;
const logs: string[] = [];
const ctx = { log: (l: string) => logs.push(l) } as unknown as InvocationContext;
const listener: Caller = { ownerOid: 'oid-ls', role: 'listener' };

beforeEach(() => {
  repoGet = vi.fn(async () => song());
  vi.mocked(getSongsRepository).mockResolvedValue({ get: repoGet } as never);
  mockSign.mockResolvedValue({ url: SIGNED_URL, expiresAt: '2026-12-02T01:00:00.000Z', etag: '0x8DE', contentType: 'audio/mp4' });
  mockGetCaller.mockResolvedValue(listener);
  logs.length = 0;
});
afterEach(() => vi.clearAllMocks());

describe('GET /api/songs/{id}/play (Sprint 8.1, D52)', () => {
  it('401 when unauthenticated; nothing is signed', async () => {
    mockGetCaller.mockResolvedValue(null);
    expect((await playSong(req(), ctx)).status).toBe(401);
    expect(mockSign).not.toHaveBeenCalled();
  });

  it('a listener gets a signed-url PlaybackSource with a stable cacheKey, never cached', async () => {
    const res = await playSong(req(), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({
      kind: 'signed-url',
      url: SIGNED_URL,
      expiresAt: '2026-12-02T01:00:00.000Z',
      cacheKey: `${SONG_ID}:0x8DE`,
      contentType: 'audio/mp4',
    });
    expect((res.headers as Record<string, string>)['Cache-Control']).toBe('no-store');
    expect(mockSign).toHaveBeenCalledWith(BLOB);
  });

  it('reads from the caller library only (D20)', async () => {
    await playSong(req(), ctx);
    expect(repoGet).toHaveBeenCalledWith('slaylist-home', SONG_ID);
  });

  it('404 for a missing or deactivated song', async () => {
    repoGet.mockResolvedValueOnce(null);
    expect((await playSong(req(), ctx)).status).toBe(404);
    repoGet.mockResolvedValueOnce(song({ state: 'deactivated' }));
    expect((await playSong(req(), ctx)).status).toBe(404);
    expect(mockSign).not.toHaveBeenCalled();
  });

  it.each(['processing', 'failed'] as const)('409 when the song is %s: only ready songs play', async (state) => {
    repoGet.mockResolvedValueOnce(song({ state }));
    expect((await playSong(req(), ctx)).status).toBe(409);
    expect(mockSign).not.toHaveBeenCalled();
  });

  it("409 (and no link) when blobPath points at another song's file", async () => {
    repoGet.mockResolvedValueOnce(song({ blobPath: 'other_20261202-101500_zzz999.m4a' }));
    expect((await playSong(req(), ctx)).status).toBe(409);
    expect(mockSign).not.toHaveBeenCalled();
  });

  it('409 when the finished blob is gone', async () => {
    mockSign.mockResolvedValueOnce(null);
    expect((await playSong(req(), ctx)).status).toBe(409);
  });

  it('D32: logs carry no title, blob name or URL', async () => {
    await playSong(req(), ctx);
    const all = logs.join('\n');
    expect(all).not.toMatch(/kidname|Rainbow|SECRET|blob\.core/i);
    expect(all).toContain('signed');
  });
});

describe('isOwnFinishedBlob', () => {
  it.each([
    [BLOB, true],
    ['kidname-rainbow_20261202-101500_abc123.opus', true],
    ['x_20261202-101500_abc1234.m4a', false], // different short id
    ['x_20261202-101500_abc123.mp3', false], // not a finished format
    ['../raw-uploads/x_abc123.m4a', false],
    ['sub/x_20261202-101500_abc123.m4a', false],
    ['x_20261202-101500_abc123.m4a?sig=1', false],
  ])('%s -> %s', (path, ok) => {
    expect(isOwnFinishedBlob(path, SONG_ID)).toBe(ok);
  });
});
