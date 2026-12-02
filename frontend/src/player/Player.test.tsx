// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Song } from '@slaylist/shared';

// One stable MSAL object: useApiFetch memoizes on it.
const msal = vi.hoisted(() => ({
  instance: { acquireTokenSilent: async () => ({ accessToken: 'test-token' }) },
  accounts: [{ homeAccountId: 'a1', username: 'listener@example.com' }],
}));
vi.mock('@azure/msal-react', () => ({ useMsal: () => msal }));
// The device cache is unit-tested in audioCache.test.ts; here it defaults to "not available".
const cacheMock = vi.hoisted(() => ({ localAudioUrl: vi.fn(), forgetSong: vi.fn() }));
vi.mock('./audioCache.js', () => cacheMock);

const { Player } = await import('./Player.js');
const { SongList } = await import('../songs/SongList.js');

const song = (over: Partial<Song> = {}): Song => ({
  id: 'song_1',
  libraryId: 'slaylist-home',
  title: 'Test Song',
  ownerOid: 'oid',
  ownerDisplayName: 'someone',
  state: 'ready',
  createdAt: '2026-12-02T00:00:00Z',
  ...over,
});

const source = (n = 1) => ({
  kind: 'signed-url',
  url: `https://acct.blob.core.windows.net/finished/x.m4a?sig=${n}`,
  expiresAt: '2026-12-02T01:00:00.000Z',
  cacheKey: 'song_1:0x1',
  contentType: 'audio/mp4',
});

let playMock: ReturnType<typeof vi.fn>;

function stubFetch(responses: Array<{ status: number; body?: unknown }>) {
  let i = 0;
  const mock = vi.fn((_url: string) => {
    const r = responses[Math.min(i++, responses.length - 1)]!;
    return Promise.resolve({ ok: r.status < 300, status: r.status, json: async () => r.body ?? {} });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

const audio = () => document.querySelector('audio') as HTMLAudioElement;

beforeEach(() => {
  cacheMock.localAudioUrl.mockReset().mockResolvedValue(null);
  cacheMock.forgetSong.mockReset().mockResolvedValue(undefined);
  playMock = vi.fn(async () => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock as never);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Player (Sprint 8.1)', () => {
  it('asks the API for a PlaybackSource and plays its signed URL', async () => {
    const fetchMock = stubFetch([{ status: 200, body: source() }]);
    render(<Player song={song()} />);
    await waitFor(() => expect(playMock).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/songs/song_1/play');
    expect(audio().src).toBe(source().url);
    expect(screen.getByText('Test Song')).toBeTruthy();
  });

  it('shows a plain-words message when the song is not ready (409)', async () => {
    stubFetch([{ status: 409, body: { error: 'song is not ready to play' } }]);
    render(<Player song={song()} />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/isn’t ready/);
    expect(playMock).not.toHaveBeenCalled();
  });

  it('plays from the device copy when there is one (Sprint 8.2)', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { revokeObjectURL: vi.fn() }));
    cacheMock.localAudioUrl.mockResolvedValue({ url: 'blob:http://localhost/abc', fromCache: true });
    stubFetch([{ status: 200, body: source() }]);
    render(<Player song={song()} />);
    await waitFor(() => expect(playMock).toHaveBeenCalled());
    expect(audio().src).toBe('blob:http://localhost/abc');
    expect(cacheMock.localAudioUrl).toHaveBeenCalledWith(expect.objectContaining({ cacheKey: 'song_1:0x1' }));
  });

  it('a deactivated song (404) does not play and is dropped from the device', async () => {
    stubFetch([{ status: 404, body: { error: 'not found' } }]);
    render(<Player song={song()} />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/isn’t available/);
    expect(cacheMock.forgetSong).toHaveBeenCalledWith('song_1');
    expect(playMock).not.toHaveBeenCalled();
  });

  it('autoplay blocked (iOS): leaves the song loaded and says tap play', async () => {
    playMock.mockRejectedValueOnce(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    stubFetch([{ status: 200, body: source() }]);
    render(<Player song={song()} />);
    expect(await screen.findByText(/Tap play/)).toBeTruthy();
    expect(audio().src).toBe(source().url);
  });

  it('an expired link: re-asks once and resumes; a second failure shows an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchMock = stubFetch([
      { status: 200, body: source(1) },
      { status: 200, body: source(2) },
    ]);
    render(<Player song={song()} />);
    await waitFor(() => expect(playMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      fireEvent.error(audio());
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(audio().src).toBe(source(2).url));

    await act(async () => {
      fireEvent.error(audio());
    });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn’t play/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('a link refresh that lands after the listener picked another song is dropped', async () => {
    let release!: (v: unknown) => void;
    const late = new Promise((r) => (release = r));
    let n = 0;
    const fetchMock = vi.fn((url: string) => {
      n++;
      if (n === 2) return late; // the refresh for song_1, held open
      const body = url.includes('song_2') ? { ...source(9), cacheKey: 'song_2:0x2' } : source(1);
      return Promise.resolve({ ok: true, status: 200, json: async () => body });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<Player song={song()} />);
    await waitFor(() => expect(playMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.error(audio()); // song_1's link expired: refresh starts
    });
    rerender(<Player song={song({ id: 'song_2', title: 'Second' })} />);
    await waitFor(() => expect(audio().src).toBe(source(9).url));
    await act(async () => {
      release({ ok: true, status: 200, json: async () => source(2) });
    });
    expect(audio().src).toBe(source(9).url); // still song_2
  });
});

describe('SongList Play buttons (Sprint 8.1)', () => {
  it('only ready songs get a Play button', async () => {
    stubFetch([
      {
        status: 200,
        body: {
          songs: [song({ id: 'song_r', title: 'R' }), song({ id: 'song_p', title: 'P', state: 'processing' }), song({ id: 'song_f', title: 'F', state: 'failed' })],
        },
      },
    ]);
    const onPlay = vi.fn();
    render(<SongList onPlay={onPlay} />);
    const btn = await screen.findByRole('button', { name: 'Play R' });
    expect(screen.queryByRole('button', { name: 'Play P' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Play F' })).toBeNull();
    fireEvent.click(btn);
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ id: 'song_r' }));
  });
});
