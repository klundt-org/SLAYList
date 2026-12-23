// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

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

describe('SongList — hide / restore / delete forever (Sprint 10.1)', () => {
  const mine = { ...song('ready'), id: 'song_mine', title: 'Mine', ownerOid: 'oid-me' };
  const theirs = { ...song('ready'), id: 'song_theirs', title: 'Theirs', ownerOid: 'oid-other' };
  const hidden = { ...song('deactivated'), id: 'song_hidden', title: 'Hidden One', ownerOid: 'oid-other' };

  /** GET returns `songs`; anything else answers ok. Records every call. */
  function stubApi(songs: object[]) {
    const mock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve({ ok: true, status: 200, json: async () => ({ songs }) }),
    );
    vi.stubGlobal('fetch', mock);
    return mock;
  }
  const calls = (m: ReturnType<typeof stubApi>) => m.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`);

  it('an uploader gets Hide on their own songs only, and a listener gets none', async () => {
    stubApi([mine, theirs]);
    render(<SongList viewer={{ role: 'uploader', ownerOid: 'oid-me' }} />);
    await flush();
    expect(screen.getByRole('button', { name: 'Hide Mine' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hide Theirs' })).toBeNull();
    cleanup();

    stubApi([mine, theirs]);
    render(<SongList viewer={{ role: 'listener', ownerOid: 'oid-me' }} />);
    await flush();
    expect(screen.queryByRole('button', { name: /^Hide/ })).toBeNull();
  });

  it('Hide asks first, then calls deactivate and reloads the list', async () => {
    const api = stubApi([mine]);
    const onChanged = vi.fn();
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    render(<SongList viewer={{ role: 'uploader', ownerOid: 'oid-me' }} onChanged={onChanged} />);
    await flush();

    fireEvent.click(screen.getByRole('button', { name: 'Hide Mine' }));
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(calls(api)).toEqual(['GET /api/songs']); // cancelled: nothing sent

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Hide Mine' }));
    await flush();
    expect(calls(api)).toEqual(['GET /api/songs', 'POST /api/songs/song_mine/deactivate', 'GET /api/songs']);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ id: 'song_mine' }), 'hide');
  });

  it('an admin showing hidden songs can restore or delete one forever', async () => {
    const api = stubApi([theirs, hidden]);
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<SongList viewer={{ role: 'admin', ownerOid: 'oid-me' }} includeHidden />);
    await flush();
    expect(calls(api)[0]).toBe('GET /api/songs?includeDeactivated=true');
    expect(screen.getByRole('button', { name: 'Hide Theirs' })).toBeTruthy(); // admin hides anyone's
    expect(screen.getByText('hidden')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hide Hidden One' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Restore Hidden One' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Hidden One forever' }));
    await flush();
    expect(calls(api)).toContain('POST /api/songs/song_hidden/restore');
    expect(calls(api)).toContain('DELETE /api/songs/song_hidden');
  });

  it('shows a friendly message when an action fails', async () => {
    const api = stubApi([mine]);
    vi.stubGlobal('confirm', vi.fn(() => true));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<SongList viewer={{ role: 'uploader', ownerOid: 'oid-me' }} />);
    await flush();
    api.mockImplementationOnce(() => Promise.resolve({ ok: false, status: 403, json: async () => ({ songs: [] }) }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide Mine' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t hide that song');
  });
});
