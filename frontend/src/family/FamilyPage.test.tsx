// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FamiliesResponse, FamilyView } from '@slaylist/shared';

const msal = vi.hoisted(() => ({
  instance: { acquireTokenSilent: async () => ({ accessToken: 'test-token' }) },
  accounts: [{ homeAccountId: 'a1', username: 'test@example.com' }],
}));
vi.mock('@azure/msal-react', () => ({ useMsal: () => msal }));

const { FamilyPage, InviteBanner, STRICTEST_NOTE } = await import('./FamilyPage.js');

const flush = () => act(async () => {
  for (let k = 0; k < 6; k++) await Promise.resolve();
});

const family = (over: Partial<FamilyView> = {}): FamilyView => ({
  id: 'fam_1',
  name: 'Test Family',
  createdAt: '2026-12-24T00:00:00Z',
  canManage: true,
  me: { kind: 'guardian', status: 'active' },
  members: [
    { oid: 'oid-me', kind: 'guardian', status: 'active', displayName: 'Me Person', invitedByOid: 'oid-me', invitedAt: 't' },
    { oid: 'oid-kid', kind: 'kid', status: 'active', displayName: 'kid@example.com', nickname: 'Kiddo', publicSharing: 'not-allowed', invitedByOid: 'oid-me', invitedAt: 't' },
  ],
  ...over,
});
const ready = (data: FamiliesResponse) => ({ status: 'ready' as const, data });

function stubApi() {
  const mock = vi.fn((url: string, _init?: RequestInit): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () => (url === '/api/people' ? { people: [{ oid: 'oid-kid', displayName: 'kid@example.com' }, { oid: 'oid-new', displayName: 'New Person' }] } : {}),
    }),
  );
  vi.stubGlobal('fetch', mock);
  return mock;
}
const sent = (m: ReturnType<typeof stubApi>) =>
  m.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => `${init!.method} ${url} ${init!.body ?? ''}`.trim());

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('FamilyPage (Sprint 11.1)', () => {
  it('a Parent/Guardian sees nicknames, the kid\'s setting, the strictest note, and can invite only people not yet in the family', async () => {
    const api = stubApi();
    const reload = vi.fn();
    render(<FamilyPage load={ready({ families: [family()] })} reload={reload} role="listener" ownerOid="oid-me" />);
    await flush();
    expect(screen.getByText('Kiddo')).toBeTruthy();
    expect(screen.getByText('Public playlists: Not allowed')).toBeTruthy();
    expect(screen.getByText((t) => t.includes(STRICTEST_NOTE))).toBeTruthy();
    const options = [...screen.getByLabelText('Person').querySelectorAll('option')].map((o) => o.textContent);
    expect(options).toEqual(['Choose someone who has signed in', 'New Person']);

    fireEvent.change(screen.getByLabelText('Person'), { target: { value: 'oid-new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send invite' }));
    await flush();
    expect(sent(api)).toEqual(['POST /api/families/fam_1/members {"oid":"oid-new","kind":"kid","nickname":""}']);
    expect(reload).toHaveBeenCalled();
    expect(screen.getByText(/Invite sent/)).toBeTruthy();
  });

  it('editing a kid saves the nickname and the public setting', async () => {
    const api = stubApi();
    render(<FamilyPage load={ready({ families: [family()] })} reload={() => {}} role="listener" ownerOid="oid-me" />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Kiddo' }));
    fireEvent.change(screen.getByLabelText('Share songs on public playlists'), { target: { value: 'with-approval' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await flush();
    expect(sent(api)).toEqual(['PATCH /api/families/fam_1/members/oid-kid {"nickname":"Kiddo","kind":"kid","publicSharing":"with-approval"}']);
  });

  it('a kid sees the family but no editing, can leave, and sees their own setting', async () => {
    const api = stubApi();
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(
      <FamilyPage
        load={ready({ families: [family({ canManage: false, me: { kind: 'kid', status: 'active' } })], myPublicSharing: 'not-allowed' })}
        reload={() => {}}
        role="uploader"
        ownerOid="oid-kid"
      />,
    );
    await flush();
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(screen.queryByText('Invite someone')).toBeNull();
    expect(screen.queryByText((t) => t.includes(STRICTEST_NOTE))).toBeNull();
    expect(screen.getByText('Not allowed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Leave this family' }));
    await flush();
    expect(sent(api)).toEqual(['DELETE /api/families/fam_1/members/oid-kid']);
  });

  it('an admin with no family is offered to create one; others are told to wait for an invite', async () => {
    stubApi();
    render(<FamilyPage load={ready({ families: [] })} reload={() => {}} role="admin" ownerOid="oid-me" />);
    expect(screen.getByText('Create your family')).toBeTruthy();
    cleanup();
    render(<FamilyPage load={ready({ families: [] })} reload={() => {}} role="listener" ownerOid="oid-me" />);
    expect(screen.getByText(/not in a family yet/)).toBeTruthy();
  });

  it('shows the API\'s reason when a change is refused (last Parent/Guardian)', async () => {
    const api = stubApi();
    vi.stubGlobal('confirm', vi.fn(() => true));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<FamilyPage load={ready({ families: [family()] })} reload={() => {}} role="listener" ownerOid="oid-me" />);
    await flush();
    api.mockImplementationOnce(() => Promise.resolve({ ok: false, status: 409, json: async () => ({ error: 'a family needs at least one Parent/Guardian' }) }));
    fireEvent.click(screen.getByRole('button', { name: 'Leave this family' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('a family needs at least one Parent/Guardian');
  });
});

describe('InviteBanner (Sprint 11.1)', () => {
  it('shows who invited you and joins only when you tap Join', async () => {
    const api = stubApi();
    const onJoined = vi.fn();
    const invited = family({ canManage: false, me: { kind: 'kid', status: 'invited', invitedByName: 'Me Person' } });
    render(<InviteBanner load={ready({ families: [invited] })} reload={() => {}} onJoined={onJoined} />);
    expect(screen.getByText(/Me Person invited you to join/)).toBeTruthy();
    expect(sent(api)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await flush();
    expect(sent(api)).toEqual(['POST /api/families/fam_1/accept']);
    expect(onJoined).toHaveBeenCalled();
  });

  it('renders nothing without a pending invite', () => {
    stubApi();
    const { container } = render(<InviteBanner load={ready({ families: [family()] })} reload={() => {}} />);
    expect(container.innerHTML).toBe('');
  });
});
