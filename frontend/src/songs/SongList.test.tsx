// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

// One stable MSAL object: useApiFetch memoizes on it, so a fresh object per render would re-fire the fetch.
const msal = vi.hoisted(() => ({
  instance: { acquireTokenSilent: async () => ({ accessToken: 'test-token' }) },
  accounts: [{ homeAccountId: 'a1', username: 'listener@example.com' }],
}));
vi.mock('@azure/msal-react', () => ({ useMsal: () => msal }));

const { SongList } = await import('./SongList.js');

const song = (state: string) => ({
  id: 'song_1',
  libraryId: 'slaylist-home',
  title: 'Test Song',
  ownerOid: 'oid',
  ownerDisplayName: 'someone',
  state,
  createdAt: '2026-12-02T00:00:00Z',
});

/** Each fetch returns the next state in `states` (the last one repeats). */
function stubSongs(states: Array<string | 'error'>) {
  let i = 0;
  const mock = vi.fn(() => {
    const s = states[Math.min(i++, states.length - 1)]!;
    if (s === 'error') return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ songs: [song(s)] }) });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

/** Let pending promises (token + fetch + json) settle. */
const flush = () => act(async () => {
  for (let k = 0; k < 5; k++) await Promise.resolve();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SongList — processing auto-refresh (Sprint 7.3)', () => {
  it('re-checks while a song is processing and shows ready with no manual refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetchMock = stubSongs(['processing', 'processing', 'ready']);
    render(<SongList />);
    await flush();
    expect(screen.getByText('processing')).toBeTruthy();

    await act(async () => vi.advanceTimersByTime(5_000));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => vi.advanceTimersByTime(7_500)); // backed off x1.5
    await flush();
    expect(screen.getByText('ready')).toBeTruthy();

    // Nothing processing any more: no further requests, however long the page stays open.
    await act(async () => vi.advanceTimersByTime(120_000));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not poll at all when nothing is processing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetchMock = stubSongs(['ready']);
    render(<SongList />);
    await flush();
    await act(async () => vi.advanceTimersByTime(120_000));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a failed background re-check keeps the list on screen and tries again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchMock = stubSongs(['processing', 'error', 'failed']);
    render(<SongList />);
    await flush();
    await act(async () => vi.advanceTimersByTime(5_000));
    await flush();
    expect(screen.getByText('processing')).toBeTruthy(); // not the error message
    await act(async () => vi.advanceTimersByTime(30_000));
    await flush();
    expect(screen.getByText('failed')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
