// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RestError } from '@azure/data-tables';
import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { FamiliesResponse, FamilyView } from '@slaylist/shared';
import type { Caller } from '../auth.js';
import type { FamilyRecord, MemberRecord, PersonRecord } from '../families/repo.js';

/** An in-memory stand-in for FamiliesRepository, so the flows run end to end without storage. */
class FakeRepo {
  people = new Map<string, PersonRecord>();
  families = new Map<string, FamilyRecord>();
  members = new Map<string, MemberRecord>(); // key `${familyId}|${oid}`
  async recordPerson(oid: string, displayName: string, now: string) {
    this.people.set(oid, { oid, displayName, firstSeenAt: now, lastSeenAt: now });
  }
  async getPerson(oid: string) { return this.people.get(oid) ?? null; }
  async listPeople() { return [...this.people.values()]; }
  async createFamily(f: FamilyRecord) { this.families.set(f.id, f); }
  async getFamily(id: string) { return this.families.get(id) ?? null; }
  async listFamilies() { return [...this.families.values()]; }
  async getMember(fid: string, oid: string) { return this.members.get(`${fid}|${oid}`) ?? null; }
  async listMembers(fid: string) { return [...this.members.values()].filter((m) => m.familyId === fid); }
  async listMembershipsOf(oid: string) { return [...this.members.values()].filter((m) => m.oid === oid); }
  async addMember(m: MemberRecord) {
    const k = `${m.familyId}|${m.oid}`;
    if (this.members.has(k)) throw new RestError('exists', { statusCode: 409 });
    this.members.set(k, { ...m });
  }
  async putMember(m: MemberRecord) { this.members.set(`${m.familyId}|${m.oid}`, { ...m }); }
  async deleteMember(fid: string, oid: string) { return this.members.delete(`${fid}|${oid}`); }
}

let repo: FakeRepo;
vi.mock('../families/repo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../families/repo.js')>();
  return { ...actual, getFamiliesRepository: vi.fn(async () => repo) };
});
vi.mock('../auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth.js')>();
  return { ...actual, getCaller: vi.fn() };
});

const { getCaller } = await import('../auth.js');
const f = await import('./families.js');
const mockGetCaller = vi.mocked(getCaller);

const admin: Caller = { ownerOid: 'oid-admin', role: 'admin' };
const parent: Caller = { ownerOid: 'oid-parent', role: 'listener' }; // a guardian needs no upload role
const kid: Caller = { ownerOid: 'oid-kid', role: 'uploader' };
const stranger: Caller = { ownerOid: 'oid-stranger', role: 'listener' };

const logs: string[] = [];
const ctx = { log: (...a: unknown[]) => logs.push(a.join(' ')), warn: (...a: unknown[]) => logs.push(a.join(' ')) } as unknown as InvocationContext;

function req(opts: { body?: unknown; params?: Record<string, string> } = {}): HttpRequest {
  return { json: async () => opts.body, params: opts.params ?? {}, query: new URLSearchParams(), headers: new Map() } as unknown as HttpRequest;
}

async function as<T = unknown>(who: Caller | null, call: Promise<HttpResponseInit> | ((r: HttpRequest, c: InvocationContext) => Promise<HttpResponseInit>), opts?: Parameters<typeof req>[0]) {
  mockGetCaller.mockResolvedValue(who);
  const res = typeof call === 'function' ? await call(req(opts), ctx) : await call;
  return { status: res.status ?? 200, body: res.jsonBody as T };
}

/** Admin creates "Test Family" (becoming its guardian); returns its id. */
async function makeFamily(): Promise<string> {
  const { status, body } = await as<FamilyView>(admin, f.createFamily, { body: { name: 'Test Family' } });
  expect(status).toBe(201);
  return body.id;
}

beforeEach(() => {
  repo = new FakeRepo();
  logs.length = 0;
  for (const [oid, name] of [['oid-admin', 'Admin Person'], ['oid-parent', 'Parent Person'], ['oid-kid', 'kid@example.com'], ['oid-stranger', 'Other Person']]) {
    void repo.recordPerson(oid!, name!, '2026-12-24T00:00:00Z');
  }
});

describe('families (Sprint 11.1)', () => {
  it('401 anonymous, 403 for a caller with no role', async () => {
    expect((await as(null, f.listFamilies)).status).toBe(401);
    expect((await as({ ownerOid: 'x', role: null }, f.listFamilies)).status).toBe(403);
  });

  it('only the admin creates a family, and becomes its active Parent/Guardian', async () => {
    expect((await as(parent, f.createFamily, { body: { name: 'X' } })).status).toBe(403);
    expect((await as(admin, f.createFamily, { body: { name: '  ' } })).status).toBe(400);
    const id = await makeFamily();
    expect(await repo.getMember(id, 'oid-admin')).toMatchObject({ kind: 'guardian', status: 'active' });
  });

  it('an invite does nothing until the invited person accepts (consent)', async () => {
    const id = await makeFamily();
    const inv = await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid', nickname: 'Kiddo' } });
    expect(inv).toMatchObject({ status: 201, body: { status: 'invited' } });
    expect(await repo.getMember(id, 'oid-kid')).toMatchObject({ status: 'invited', publicSharing: 'not-allowed' });

    // The invitee sees the invite, but not the rest of the family.
    const seen = await as<FamiliesResponse>(kid, f.listFamilies);
    expect(seen.body.families[0]!.me).toEqual({ kind: 'kid', status: 'invited', invitedByName: 'Admin Person' });
    expect(seen.body.families[0]!.members.map((m) => m.oid).sort()).toEqual(['oid-admin', 'oid-kid']);
    expect(seen.body.myPublicSharing).toBeUndefined(); // not a member yet

    // Nobody else can accept for them.
    expect((await as(stranger, f.acceptInvite, { params: { fid: id } })).status).toBe(404);
    expect((await as(kid, f.acceptInvite, { params: { fid: id } })).status).toBe(200);
    expect(await repo.getMember(id, 'oid-kid')).toMatchObject({ status: 'active' });
    expect((await as<FamiliesResponse>(kid, f.listFamilies)).body.myPublicSharing).toBe('not-allowed');
  });

  it('declining removes the invite', async () => {
    const id = await makeFamily();
    await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } });
    expect((await as(kid, f.declineInvite, { params: { fid: id } })).status).toBe(200);
    expect(await repo.getMember(id, 'oid-kid')).toBeNull();
  });

  it('only managers invite; the person must have signed in; no double invites', async () => {
    const id = await makeFamily();
    expect((await as(stranger, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } })).status).toBe(403);
    expect((await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-nobody', kind: 'kid' } })).status).toBe(400);
    expect((await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'parent' } })).status).toBe(400);
    await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } });
    expect((await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } })).status).toBe(409);
  });

  it('a Parent/Guardian who joined can manage; an invited one cannot yet', async () => {
    const id = await makeFamily();
    await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-parent', kind: 'guardian' } });
    expect((await as(parent, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } })).status).toBe(403);
    expect((await as(parent, f.listPeople)).status).toBe(403);
    await as(parent, f.acceptInvite, { params: { fid: id } });
    expect((await as(parent, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } })).status).toBe(201);
    expect((await as(parent, f.listPeople)).status).toBe(200);
    expect((await as(kid, f.listPeople)).status).toBe(403);
  });

  it('a Parent/Guardian sets a kid\'s nickname and public setting; kids only have the setting', async () => {
    const id = await makeFamily();
    await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } });
    await as(kid, f.acceptInvite, { params: { fid: id } });
    const p = { fid: id, oid: 'oid-kid' };
    expect((await as(kid, f.updateMember, { params: p, body: { publicSharing: 'allowed' } })).status).toBe(403); // a kid can't loosen it
    expect((await as(admin, f.updateMember, { params: p, body: { publicSharing: 'maybe' } })).status).toBe(400);
    expect((await as(admin, f.updateMember, { params: p, body: { publicSharing: 'with-approval', nickname: 'Kiddo' } })).status).toBe(200);
    expect(await repo.getMember(id, 'oid-kid')).toMatchObject({ publicSharing: 'with-approval', nickname: 'Kiddo' });
    expect((await as(admin, f.updateMember, { params: { fid: id, oid: 'oid-admin' }, body: { publicSharing: 'allowed' } })).status).toBe(400);
    // Clearing the nickname really clears it.
    await as(admin, f.updateMember, { params: p, body: { nickname: '' } });
    expect((await repo.getMember(id, 'oid-kid'))!.nickname).toBeUndefined();
  });

  it('the strictest setting wins across families', async () => {
    const a = await makeFamily();
    const b = await makeFamily();
    for (const [fid, sharing] of [[a, 'allowed'], [b, 'with-approval']] as const) {
      await as(admin, f.inviteMember, { params: { fid }, body: { oid: 'oid-kid', kind: 'kid' } });
      await as(kid, f.acceptInvite, { params: { fid } });
      await as(admin, f.updateMember, { params: { fid, oid: 'oid-kid' }, body: { publicSharing: sharing } });
    }
    expect((await as<FamiliesResponse>(kid, f.listFamilies)).body.myPublicSharing).toBe('with-approval');
    // Leaving the stricter family lifts it.
    expect((await as(kid, f.removeMember, { params: { fid: b, oid: 'oid-kid' } })).status).toBe(204);
    expect((await as<FamiliesResponse>(kid, f.listFamilies)).body.myPublicSharing).toBe('allowed');
  });

  it('a family always keeps one active Parent/Guardian', async () => {
    const id = await makeFamily();
    expect((await as(admin, f.removeMember, { params: { fid: id, oid: 'oid-admin' } })).status).toBe(409);
    expect((await as(admin, f.updateMember, { params: { fid: id, oid: 'oid-admin' }, body: { kind: 'kid' } })).status).toBe(409);
    await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-parent', kind: 'guardian' } });
    expect((await as(admin, f.removeMember, { params: { fid: id, oid: 'oid-admin' } })).status).toBe(409); // invited one doesn't count
    await as(parent, f.acceptInvite, { params: { fid: id } });
    expect((await as(admin, f.removeMember, { params: { fid: id, oid: 'oid-admin' } })).status).toBe(204);
  });

  it('only managers remove others; anyone may leave', async () => {
    const id = await makeFamily();
    await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid' } });
    await as(kid, f.acceptInvite, { params: { fid: id } });
    expect((await as(stranger, f.removeMember, { params: { fid: id, oid: 'oid-kid' } })).status).toBe(403);
    expect((await as(kid, f.removeMember, { params: { fid: id, oid: 'oid-admin' } })).status).toBe(403);
    expect((await as(kid, f.removeMember, { params: { fid: id, oid: 'oid-kid' } })).status).toBe(204);
  });

  it('a stranger sees no families; the admin sees all', async () => {
    await makeFamily();
    expect((await as<FamiliesResponse>(stranger, f.listFamilies)).body.families).toHaveLength(0);
    expect((await as<FamiliesResponse>(admin, f.listFamilies)).body.families).toHaveLength(1);
  });

  it('never logs a family name, nickname or display name (D32)', async () => {
    const id = await makeFamily();
    await as(admin, f.inviteMember, { params: { fid: id }, body: { oid: 'oid-kid', kind: 'kid', nickname: 'Kiddo' } });
    await as(kid, f.acceptInvite, { params: { fid: id } });
    await as(admin, f.updateMember, { params: { fid: id, oid: 'oid-kid' }, body: { nickname: 'Kiddo2' } });
    await as(admin, f.listFamilies);
    await as(admin, f.listPeople);
    const all = logs.join('\n');
    for (const pii of ['Test Family', 'Kiddo', 'kid@example.com', 'Parent Person', 'Admin Person']) expect(all).not.toContain(pii);
  });
});
