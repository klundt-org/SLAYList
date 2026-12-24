// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequest, InvocationContext } from '@azure/functions';
import type { Caller } from '../auth.js';
import type { Song } from '@slaylist/shared';

// Mock the auth seam (keep the real callerHasRole; stub getCaller) and the repo factory.
vi.mock('../auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth.js')>();
  return { ...actual, getCaller: vi.fn() };
});
vi.mock('../songs/repo.js', () => ({ getSongsRepository: vi.fn() }));
vi.mock('../songs/finishedStore.js', () => ({ deleteFinished: vi.fn() }));
const families = vi.hoisted(() => ({ listMembershipsOf: vi.fn(async () => [] as unknown[]), listMembers: vi.fn(async () => [] as unknown[]) }));
vi.mock('../families/repo.js', () => ({ getFamiliesRepository: vi.fn(async () => families) }));

const { getCaller } = await import('../auth.js');
const { getSongsRepository } = await import('../songs/repo.js');
const { deleteFinished } = await import('../songs/finishedStore.js');
const { createSong, listSongs, getSong, updateSong, deactivateSong, restoreSong, deleteSong } = await import('./songs.js');
const mockDeleteFinished = vi.mocked(deleteFinished);

const mockGetCaller = vi.mocked(getCaller);
const mockGetRepo = vi.mocked(getSongsRepository);

type RepoMock = {
  create: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

let repo: RepoMock;

function useRepo(): RepoMock {
  const r: RepoMock = { create: vi.fn(), get: vi.fn(), list: vi.fn(), update: vi.fn(), upsert: vi.fn(), delete: vi.fn() };
  // The handlers only call these methods; cast through unknown for the test double.
  mockGetRepo.mockResolvedValue(r as unknown as Awaited<ReturnType<typeof getSongsRepository>>);
  return r;
}

function req(opts: { body?: unknown; bad?: boolean; query?: Record<string, string>; params?: Record<string, string> } = {}): HttpRequest {
  return {
    json: async () => {
      if (opts.bad) throw new Error('invalid json');
      return opts.body;
    },
    query: new URLSearchParams(opts.query ?? {}),
    params: opts.params ?? {},
    headers: new Map(),
  } as unknown as HttpRequest;
}

const ctx = { log: vi.fn(), warn: vi.fn() } as unknown as InvocationContext;

const uploader: Caller = { ownerOid: 'oid-up', role: 'uploader' };
const listener: Caller = { ownerOid: 'oid-ls', role: 'listener' };
const admin: Caller = { ownerOid: 'oid-ad', role: 'admin' };

/** A stored song (fake data per the public-repo hygiene rules). */
function stored(over: Partial<Song> = {}): Song {
  return {
    id: 'song_x',
    libraryId: 'slaylist-home',
    title: 'Test Song',
    ownerOid: 'oid-up',
    ownerDisplayName: 'test-uploader@example.com',
    state: 'ready',
    createdAt: '2026-12-01T00:00:00Z',
    blobPath: 'test-song_20261201-000000_abc123.m4a',
    ...over,
  };
}

beforeEach(() => {
  repo = useRepo();
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/songs (create)', () => {
  it('401 when unauthenticated', async () => {
    mockGetCaller.mockResolvedValue(null);
    const res = await createSong(req({ body: { title: 'x', ownerDisplayName: 'd@example.com' } }), ctx);
    expect(res.status).toBe(401);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('403 when the role cannot write (listener)', async () => {
    mockGetCaller.mockResolvedValue(listener);
    const res = await createSong(req({ body: { title: 'x', ownerDisplayName: 'd@example.com' } }), ctx);
    expect(res.status).toBe(403);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('400 when title is missing', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    const res = await createSong(req({ body: { ownerDisplayName: 'd@example.com' } }), ctx);
    expect(res.status).toBe(400);
  });

  it('201 sets server-owned fields (ownerOid from token, state, id, libraryId)', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    repo.create.mockImplementation(async (s: Song) => s);
    const res = await createSong(
      req({ body: { title: 'My Song', ownerDisplayName: 'd@example.com', genre: 'pop', ownerOid: 'HACKER' } }),
      ctx,
    );
    expect(res.status).toBe(201);
    const saved = (res.jsonBody as Song);
    expect(saved.ownerOid).toBe('oid-up'); // from the token, NOT the client-supplied "HACKER"
    expect(saved.state).toBe('processing');
    expect(saved.libraryId).toBe('slaylist-home');
    expect(saved.id).toMatch(/^song_/);
    expect(saved.genre).toBe('pop');
    expect(repo.create).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/songs (list)', () => {
  it('401 when unauthenticated', async () => {
    mockGetCaller.mockResolvedValue(null);
    expect((await listSongs(req(), ctx)).status).toBe(401);
  });

  it('200 returns the library songs; excludes deactivated by default', async () => {
    mockGetCaller.mockResolvedValue(listener); // listeners may list
    repo.list.mockResolvedValue([{ id: 'song_a' }]);
    const res = await listSongs(req(), ctx);
    expect(res.status).toBe(200);
    expect((res.jsonBody as { songs: unknown[] }).songs).toHaveLength(1);
    expect(repo.list).toHaveBeenCalledWith('slaylist-home', { includeDeactivated: false });
  });

  it('adds family nicknames for people in the caller\'s active families (Sprint 11.1)', async () => {
    mockGetCaller.mockResolvedValue(listener);
    repo.list.mockResolvedValue([stored({ ownerOid: 'oid-kid' }), stored({ id: 'song_y', ownerOid: 'oid-stranger' })]);
    families.listMembershipsOf.mockResolvedValueOnce([{ familyId: 'fam_1', oid: 'oid-ls', status: 'active' }]);
    families.listMembers.mockResolvedValueOnce([
      { familyId: 'fam_1', oid: 'oid-kid', status: 'active', nickname: 'Kiddo' },
      { familyId: 'fam_1', oid: 'oid-ls', status: 'active' },
    ]);
    const res = await listSongs(req(), ctx);
    const songs = (res.jsonBody as { songs: Song[] }).songs;
    expect(songs[0]!.ownerNickname).toBe('Kiddo');
    expect(songs[1]!.ownerNickname).toBeUndefined();
    expect(vi.mocked(ctx.log).mock.calls.flat().join(' ')).not.toContain('Kiddo');
  });

  it('still lists songs when the families lookup fails', async () => {
    mockGetCaller.mockResolvedValue(listener);
    repo.list.mockResolvedValue([stored()]);
    families.listMembershipsOf.mockRejectedValueOnce(Object.assign(new Error('boom'), { statusCode: 503 }));
    const res = await listSongs(req(), ctx);
    expect(res.status).toBe(200);
    expect(ctx.warn).toHaveBeenCalled();
  });

  it('passes includeDeactivated=true through for an admin', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.list.mockResolvedValue([]);
    await listSongs(req({ query: { includeDeactivated: 'true' } }), ctx);
    expect(repo.list).toHaveBeenCalledWith('slaylist-home', { includeDeactivated: true });
  });

  it('ignores includeDeactivated for a non-admin (hidden songs are admin-only)', async () => {
    for (const who of [uploader, listener]) {
      mockGetCaller.mockResolvedValue(who);
      repo.list.mockResolvedValue([]);
      await listSongs(req({ query: { includeDeactivated: 'true' } }), ctx);
      expect(repo.list).toHaveBeenLastCalledWith('slaylist-home', { includeDeactivated: false });
    }
  });
});

describe('GET /api/songs/{id} (read)', () => {
  it('404 when the record is absent', async () => {
    mockGetCaller.mockResolvedValue(listener);
    repo.get.mockResolvedValue(null);
    const res = await getSong(req({ params: { id: 'song_x' } }), ctx);
    expect(res.status).toBe(404);
  });

  it('200 returns the record, scoped to the caller library', async () => {
    mockGetCaller.mockResolvedValue(listener);
    repo.get.mockResolvedValue({ id: 'song_x', libraryId: 'slaylist-home' });
    const res = await getSong(req({ params: { id: 'song_x' } }), ctx);
    expect(res.status).toBe(200);
    expect(repo.get).toHaveBeenCalledWith('slaylist-home', 'song_x');
  });

  it('404 for a hidden song unless the caller is an admin', async () => {
    repo.get.mockResolvedValue(stored({ state: 'deactivated' }));
    mockGetCaller.mockResolvedValue(uploader);
    expect((await getSong(req({ params: { id: 'song_x' } }), ctx)).status).toBe(404);
    mockGetCaller.mockResolvedValue(admin);
    expect((await getSong(req({ params: { id: 'song_x' } }), ctx)).status).toBe(200);
  });
});

describe('PATCH /api/songs/{id} (update)', () => {
  it('403 when the role cannot write', async () => {
    mockGetCaller.mockResolvedValue(listener);
    const res = await updateSong(req({ params: { id: 'song_x' }, body: { state: 'ready' } }), ctx);
    expect(res.status).toBe(403);
  });

  it('400 on an invalid state value', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    const res = await updateSong(req({ params: { id: 'song_x' }, body: { state: 'bogus' } }), ctx);
    expect(res.status).toBe(400);
  });

  it('400 when no updatable fields are provided', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    const res = await updateSong(req({ params: { id: 'song_x' }, body: { unknownField: 1 } }), ctx);
    expect(res.status).toBe(400);
  });

  it('404 when the record does not exist', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    repo.get.mockResolvedValue(null);
    const res = await updateSong(req({ params: { id: 'missing' }, body: { genre: 'pop' } }), ctx);
    expect(res.status).toBe(404);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('200 applies the patch to the uploader\'s own song, library-scoped', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    repo.get.mockResolvedValue(stored());
    repo.update.mockResolvedValue(stored({ genre: 'pop' }));
    const res = await updateSong(req({ params: { id: 'song_x' }, body: { genre: 'pop' } }), ctx);
    expect(res.status).toBe(200);
    expect(repo.update).toHaveBeenCalledWith('slaylist-home', 'song_x', { genre: 'pop' });
  });

  it('403 when an uploader edits someone else\'s song (owner-scoped since 10.1)', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    repo.get.mockResolvedValue(stored({ ownerOid: 'oid-someone-else' }));
    const res = await updateSong(req({ params: { id: 'song_x' }, body: { genre: 'pop' } }), ctx);
    expect(res.status).toBe(403);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('an admin may edit any song in the library', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(stored({ ownerOid: 'oid-someone-else' }));
    repo.update.mockResolvedValue(stored({ state: 'ready' }));
    const res = await updateSong(req({ params: { id: 'song_x' }, body: { state: 'ready' } }), ctx);
    expect(res.status).toBe(200);
  });

  it('400 when a non-admin tries to change the state through PATCH', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    repo.get.mockResolvedValue(stored());
    const res = await updateSong(req({ params: { id: 'song_x' }, body: { state: 'deactivated' } }), ctx);
    expect(res.status).toBe(400);
    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe('POST /api/songs/{id}/deactivate (Sprint 10.1)', () => {
  const call = () => deactivateSong(req({ params: { id: 'song_x' } }), ctx);

  it('401 / 403 for anonymous and listeners', async () => {
    mockGetCaller.mockResolvedValue(null);
    expect((await call()).status).toBe(401);
    mockGetCaller.mockResolvedValue(listener);
    expect((await call()).status).toBe(403);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('an uploader hides their own song', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    repo.get.mockResolvedValue(stored());
    repo.update.mockImplementation(async (_l: string, _i: string, patch: Partial<Song>) => stored(patch));
    const res = await call();
    expect(res.status).toBe(200);
    expect((res.jsonBody as Song).state).toBe('deactivated');
    const [lib, id, patch] = repo.update.mock.calls[0]!;
    expect([lib, id]).toEqual(['slaylist-home', 'song_x']);
    expect(patch.state).toBe('deactivated');
    expect(typeof patch.deactivatedAt).toBe('string');
  });

  it('403 when an uploader tries to hide someone else\'s song', async () => {
    mockGetCaller.mockResolvedValue(uploader);
    repo.get.mockResolvedValue(stored({ ownerOid: 'oid-someone-else' }));
    expect((await call()).status).toBe(403);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('an admin hides anyone\'s song', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(stored({ ownerOid: 'oid-someone-else' }));
    repo.update.mockResolvedValue(stored({ state: 'deactivated' }));
    expect((await call()).status).toBe(200);
  });

  it('is a no-op on an already hidden song (admin) and 404 for a non-admin', async () => {
    repo.get.mockResolvedValue(stored({ state: 'deactivated' }));
    mockGetCaller.mockResolvedValue(admin);
    expect((await call()).status).toBe(200);
    mockGetCaller.mockResolvedValue(uploader);
    expect((await call()).status).toBe(404);
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('404 when the song does not exist', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });
});

describe('POST /api/songs/{id}/restore (Sprint 10.1, admin)', () => {
  const call = () => restoreSong(req({ params: { id: 'song_x' } }), ctx);

  it('403 for uploaders (even the owner) and listeners', async () => {
    for (const who of [uploader, listener]) {
      mockGetCaller.mockResolvedValue(who);
      expect((await call()).status).toBe(403);
    }
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it('brings a hidden song back to ready and drops deactivatedAt', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(stored({ state: 'deactivated', deactivatedAt: '2026-12-02T00:00:00Z' }));
    const res = await call();
    expect(res.status).toBe(200);
    const saved = repo.upsert.mock.calls[0]![0] as Song;
    expect(saved.state).toBe('ready');
    expect(saved.deactivatedAt).toBeUndefined();
  });

  it('a hidden song with no finished copy comes back as failed', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(stored({ state: 'deactivated', blobPath: undefined }));
    await call();
    expect((repo.upsert.mock.calls[0]![0] as Song).state).toBe('failed');
  });

  it('409 when the song is not hidden', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(stored());
    expect((await call()).status).toBe(409);
    expect(repo.upsert).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/songs/{id} (Sprint 10.1, admin delete forever)', () => {
  const call = () => deleteSong(req({ params: { id: 'song_x' } }), ctx);

  it('403 for uploaders (even the owner) and listeners', async () => {
    for (const who of [uploader, listener]) {
      mockGetCaller.mockResolvedValue(who);
      expect((await call()).status).toBe(403);
    }
    expect(repo.delete).not.toHaveBeenCalled();
    expect(mockDeleteFinished).not.toHaveBeenCalled();
  });

  it('409 unless the song is hidden first (no one-tap delete)', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(stored());
    expect((await call()).status).toBe(409);
    expect(repo.delete).not.toHaveBeenCalled();
    expect(mockDeleteFinished).not.toHaveBeenCalled();
  });

  it('deletes the finished copy and the record of a hidden song; never logs the blob name', async () => {
    mockGetCaller.mockResolvedValue(admin);
    const song = stored({ state: 'deactivated' });
    repo.get.mockResolvedValue(song);
    mockDeleteFinished.mockResolvedValue(true);
    const res = await call();
    expect(res.status).toBe(204);
    expect(mockDeleteFinished).toHaveBeenCalledWith(song.blobPath);
    expect(repo.delete).toHaveBeenCalledWith('slaylist-home', 'song_x');
    const logged = vi.mocked(ctx.log).mock.calls.flat().join(' ');
    expect(logged).not.toContain(song.blobPath!);
    expect(logged).not.toContain(song.title);
  });

  it('skips the blob when there is no finished copy', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(stored({ state: 'deactivated', blobPath: undefined }));
    expect((await call()).status).toBe(204);
    expect(mockDeleteFinished).not.toHaveBeenCalled();
    expect(repo.delete).toHaveBeenCalled();
  });

  it('404 when the song does not exist', async () => {
    mockGetCaller.mockResolvedValue(admin);
    repo.get.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });
});
