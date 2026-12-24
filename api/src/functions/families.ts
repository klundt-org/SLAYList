// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 11.1 (D54/D56) — families: who is in the family, Parent/Guardian or kid, and each kid's
 * public-sharing setting. Data only: nothing here changes who can hear a song (that is 11.2).
 *
 *   GET    /api/families                          my families (+ pending invites)   any role
 *   POST   /api/families                          create a family                   admin
 *   GET    /api/people                            people who have signed in         guardian | admin
 *   POST   /api/families/{fid}/members            invite someone                    guardian | admin
 *   POST   /api/families/{fid}/accept             accept my invite                  the invitee
 *   POST   /api/families/{fid}/decline            decline my invite                 the invitee
 *   PATCH  /api/families/{fid}/members/{oid}      kind / nickname / public setting  guardian | admin
 *   DELETE /api/families/{fid}/members/{oid}      remove someone, or leave          guardian | admin | self
 *
 * Consent (owner rule): an invite does nothing until the invited person accepts it. A family always
 * keeps at least one active Parent/Guardian. "Guardian" in code is shown as "Parent/Guardian".
 *
 * Every handler checks the bearer token itself (D22/D43). Managing is the site admin or an active
 * Parent/Guardian of THAT family, checked server-side on every call.
 *
 * Logging (D32): ids only (`ownerOid`, `familyId`, a member's `oid`). NEVER a family name,
 * nickname or display name.
 */

import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { RestError } from '@azure/data-tables';
import type { FamiliesResponse, FamilyMember, FamilyView, Person, Role } from '@slaylist/shared';
import { callerHasRole, getCaller, type Caller } from '../auth.js';
import { getFamiliesRepository, newFamilyId, type FamiliesRepository, type FamilyRecord, type MemberRecord } from '../families/repo.js';
import { canManageFamily, effectiveSharing, isLastGuardian } from '../families/rules.js';
import { isMemberKind, isPublicSharing } from '../shared-runtime.js';

const ANY_ROLE: readonly Role[] = ['listener', 'uploader', 'admin'];
const MAX_FAMILY_NAME = 60;
const MAX_NICKNAME = 40;

function err(status: number, message: string): HttpResponseInit {
  return { status, jsonBody: { error: message } };
}

async function parseJsonObject(request: HttpRequest): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Authenticated caller with any app role, or the error response to return. */
async function signedIn(request: HttpRequest): Promise<Caller | HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!callerHasRole(caller, ANY_ROLE)) return err(403, 'forbidden');
  return caller;
}

function isCaller(v: Caller | HttpResponseInit): v is Caller {
  return typeof (v as Caller).ownerOid === 'string';
}

/** Trimmed text within a length, '' allowed when `allowEmpty`; otherwise null. */
function cleanText(v: unknown, max: number, allowEmpty = false): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t.length > max || (!allowEmpty && t.length === 0)) return null;
  return t;
}

function toView(
  family: FamilyRecord,
  members: MemberRecord[],
  names: Map<string, string>,
  caller: Caller,
): FamilyView {
  const mine = members.find((m) => m.oid === caller.ownerOid);
  const canManage = canManageFamily(caller, members);
  // An invitee who hasn't accepted sees only themselves and who invited them, not the whole family.
  const visible = canManage || mine?.status === 'active' ? members : members.filter((m) => m.oid === caller.ownerOid || m.oid === mine?.invitedByOid);
  const view: FamilyView = {
    id: family.id,
    name: family.name,
    createdAt: family.createdAt,
    canManage,
    members: visible.map((m): FamilyMember => {
      const out: FamilyMember = {
        oid: m.oid,
        kind: m.kind,
        status: m.status,
        displayName: names.get(m.oid) ?? '',
        invitedByOid: m.invitedByOid,
        invitedAt: m.invitedAt,
      };
      if (m.nickname) out.nickname = m.nickname;
      if (m.kind === 'kid') out.publicSharing = m.publicSharing ?? 'not-allowed';
      if (m.joinedAt) out.joinedAt = m.joinedAt;
      return out;
    }),
  };
  if (mine) {
    view.me = { kind: mine.kind, status: mine.status };
    const inviter = names.get(mine.invitedByOid);
    if (mine.status === 'invited' && inviter) view.me.invitedByName = inviter;
  }
  return view;
}

async function peopleNames(repo: FamiliesRepository): Promise<Map<string, string>> {
  return new Map((await repo.listPeople()).map((p) => [p.oid, p.displayName]));
}

/** Load a family and its members, or a 404. */
async function loadFamily(repo: FamiliesRepository, familyId: string | undefined) {
  if (!familyId) return null;
  const family = await repo.getFamily(familyId);
  if (!family) return null;
  return { family, members: await repo.listMembers(familyId) };
}

// --- GET /api/families ---------------------------------------------------------------------------
export async function listFamilies(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await signedIn(request);
  if (!isCaller(caller)) return caller;
  const repo = await getFamiliesRepository();
  const memberships = await repo.listMembershipsOf(caller.ownerOid);
  // The site admin sees every family (D54); everyone else, the ones they are in or invited to.
  const families =
    caller.role === 'admin'
      ? await repo.listFamilies()
      : (await Promise.all(memberships.map((m) => repo.getFamily(m.familyId)))).filter((f): f is FamilyRecord => f !== null);
  const names = await peopleNames(repo);
  const views = await Promise.all(families.map(async (f) => toView(f, await repo.listMembers(f.id), names, caller)));
  const body: FamiliesResponse = { families: views };
  const mySharing = effectiveSharing(memberships);
  if (mySharing) body.myPublicSharing = mySharing;
  context.log(`GET /api/families ownerOid=${caller.ownerOid} count=${views.length}`);
  return { status: 200, jsonBody: body };
}

// --- POST /api/families --------------------------------------------------------------------------
export async function createFamily(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await signedIn(request);
  if (!isCaller(caller)) return caller;
  if (caller.role !== 'admin') return err(403, 'forbidden');
  const body = await parseJsonObject(request);
  const name = cleanText(body?.name, MAX_FAMILY_NAME);
  if (!name) return err(400, `name is required (at most ${MAX_FAMILY_NAME} characters)`);

  const repo = await getFamiliesRepository();
  const now = new Date().toISOString();
  const family: FamilyRecord = { id: newFamilyId(), name, createdAt: now, createdByOid: caller.ownerOid };
  await repo.createFamily(family);
  // The creator is its first Parent/Guardian; adding yourself needs no one else's consent.
  const me: MemberRecord = { familyId: family.id, oid: caller.ownerOid, kind: 'guardian', status: 'active', invitedByOid: caller.ownerOid, invitedAt: now, joinedAt: now };
  await repo.addMember(me);
  context.log(`POST /api/families ownerOid=${caller.ownerOid} familyId=${family.id} -> created`);
  return { status: 201, jsonBody: toView(family, [me], await peopleNames(repo), caller) };
}

// --- GET /api/people -----------------------------------------------------------------------------
export async function listPeople(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await signedIn(request);
  if (!isCaller(caller)) return caller;
  const repo = await getFamiliesRepository();
  if (caller.role !== 'admin') {
    const mine = await repo.listMembershipsOf(caller.ownerOid);
    if (!mine.some((m) => m.status === 'active' && m.kind === 'guardian')) return err(403, 'forbidden');
  }
  const people: Person[] = (await repo.listPeople())
    .map((p) => ({ oid: p.oid, displayName: p.displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  context.log(`GET /api/people ownerOid=${caller.ownerOid} count=${people.length}`);
  return { status: 200, jsonBody: { people } };
}

// --- POST /api/families/{fid}/members (invite) ---------------------------------------------------
export async function inviteMember(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await signedIn(request);
  if (!isCaller(caller)) return caller;
  const repo = await getFamiliesRepository();
  const loaded = await loadFamily(repo, request.params.fid);
  if (!loaded) return err(404, 'not found');
  if (!canManageFamily(caller, loaded.members)) return err(403, 'forbidden');

  const body = await parseJsonObject(request);
  if (!body || typeof body.oid !== 'string' || !isMemberKind(body.kind)) return err(400, 'oid and kind (guardian|kid) are required');
  const nickname = body.nickname === undefined ? '' : cleanText(body.nickname, MAX_NICKNAME, true);
  if (nickname === null) return err(400, `nickname must be at most ${MAX_NICKNAME} characters`);
  if (!(await repo.getPerson(body.oid))) return err(400, 'that person has not signed in yet');

  const now = new Date().toISOString();
  const self = body.oid === caller.ownerOid; // adding yourself is your own consent
  const member: MemberRecord = {
    familyId: loaded.family.id,
    oid: body.oid,
    kind: body.kind,
    status: self ? 'active' : 'invited',
    invitedByOid: caller.ownerOid,
    invitedAt: now,
  };
  if (self) member.joinedAt = now;
  if (nickname) member.nickname = nickname;
  if (member.kind === 'kid') member.publicSharing = 'not-allowed';
  try {
    await repo.addMember(member);
  } catch (e) {
    if (e instanceof RestError && e.statusCode === 409) return err(409, 'already in this family or invited');
    throw e;
  }
  context.log(`POST /api/families/${loaded.family.id}/members ownerOid=${caller.ownerOid} member=${member.oid} kind=${member.kind} -> ${member.status}`);
  return { status: 201, jsonBody: { status: member.status } };
}

// --- POST /api/families/{fid}/accept | decline ---------------------------------------------------
async function answerInvite(request: HttpRequest, context: InvocationContext, accept: boolean): Promise<HttpResponseInit> {
  const caller = await signedIn(request);
  if (!isCaller(caller)) return caller;
  const familyId = request.params.fid;
  if (!familyId) return err(404, 'not found');
  const repo = await getFamiliesRepository();
  const mine = await repo.getMember(familyId, caller.ownerOid);
  if (!mine || mine.status !== 'invited') return err(404, 'no invite');
  if (accept) await repo.putMember({ ...mine, status: 'active', joinedAt: new Date().toISOString() });
  else await repo.deleteMember(familyId, caller.ownerOid);
  context.log(`POST /api/families/${familyId}/${accept ? 'accept' : 'decline'} ownerOid=${caller.ownerOid}`);
  return { status: 200, jsonBody: { status: accept ? 'active' : 'declined' } };
}
export const acceptInvite = (r: HttpRequest, c: InvocationContext) => answerInvite(r, c, true);
export const declineInvite = (r: HttpRequest, c: InvocationContext) => answerInvite(r, c, false);

// --- PATCH /api/families/{fid}/members/{oid} -----------------------------------------------------
export async function updateMember(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await signedIn(request);
  if (!isCaller(caller)) return caller;
  const repo = await getFamiliesRepository();
  const loaded = await loadFamily(repo, request.params.fid);
  if (!loaded) return err(404, 'not found');
  if (!canManageFamily(caller, loaded.members)) return err(403, 'forbidden');
  const target = loaded.members.find((m) => m.oid === request.params.oid);
  if (!target) return err(404, 'not found');

  const body = await parseJsonObject(request);
  if (!body) return err(400, 'invalid JSON body');
  const next: MemberRecord = { ...target };
  if (body.kind !== undefined) {
    if (!isMemberKind(body.kind)) return err(400, 'kind must be guardian|kid');
    if (body.kind === 'kid' && target.kind === 'guardian' && isLastGuardian(target.oid, loaded.members)) {
      return err(409, 'a family needs at least one Parent/Guardian');
    }
    next.kind = body.kind;
  }
  if (body.nickname !== undefined) {
    const nickname = cleanText(body.nickname, MAX_NICKNAME, true);
    if (nickname === null) return err(400, `nickname must be at most ${MAX_NICKNAME} characters`);
    if (nickname) next.nickname = nickname;
    else delete next.nickname;
  }
  if (body.publicSharing !== undefined) {
    if (!isPublicSharing(body.publicSharing)) return err(400, 'publicSharing must be not-allowed|with-approval|allowed');
    if (next.kind !== 'kid') return err(400, 'only a kid has a public-sharing setting');
    next.publicSharing = body.publicSharing;
  }
  // The setting belongs to kids only: a new kid starts at the default, a new guardian drops it.
  if (next.kind === 'kid') next.publicSharing ??= 'not-allowed';
  else delete next.publicSharing;

  await repo.putMember(next);
  context.log(
    `PATCH /api/families/${loaded.family.id}/members/${target.oid} ownerOid=${caller.ownerOid} fields=[${Object.keys(body).filter((k) => ['kind', 'nickname', 'publicSharing'].includes(k)).join(',')}]`,
  );
  return { status: 200, jsonBody: { kind: next.kind, publicSharing: next.publicSharing ?? null } };
}

// --- DELETE /api/families/{fid}/members/{oid} (remove, cancel an invite, or leave) ---------------
export async function removeMember(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await signedIn(request);
  if (!isCaller(caller)) return caller;
  const repo = await getFamiliesRepository();
  const loaded = await loadFamily(repo, request.params.fid);
  if (!loaded) return err(404, 'not found');
  const target = loaded.members.find((m) => m.oid === request.params.oid);
  if (!target) return err(404, 'not found');
  const self = target.oid === caller.ownerOid; // anyone may leave a family (owner rule)
  if (!self && !canManageFamily(caller, loaded.members)) return err(403, 'forbidden');
  if (target.status === 'active' && target.kind === 'guardian' && isLastGuardian(target.oid, loaded.members)) {
    return err(409, 'a family needs at least one Parent/Guardian');
  }
  await repo.deleteMember(loaded.family.id, target.oid);
  context.log(`DELETE /api/families/${loaded.family.id}/members/${target.oid} ownerOid=${caller.ownerOid} self=${self}`);
  return { status: 204 };
}

app.http('families-list', { methods: ['GET'], authLevel: 'anonymous', route: 'families', handler: listFamilies });
app.http('families-create', { methods: ['POST'], authLevel: 'anonymous', route: 'families', handler: createFamily });
app.http('people-list', { methods: ['GET'], authLevel: 'anonymous', route: 'people', handler: listPeople });
app.http('families-invite', { methods: ['POST'], authLevel: 'anonymous', route: 'families/{fid}/members', handler: inviteMember });
app.http('families-accept', { methods: ['POST'], authLevel: 'anonymous', route: 'families/{fid}/accept', handler: acceptInvite });
app.http('families-decline', { methods: ['POST'], authLevel: 'anonymous', route: 'families/{fid}/decline', handler: declineInvite });
app.http('families-member-update', { methods: ['PATCH'], authLevel: 'anonymous', route: 'families/{fid}/members/{oid}', handler: updateMember });
app.http('families-member-remove', { methods: ['DELETE'], authLevel: 'anonymous', route: 'families/{fid}/members/{oid}', handler: removeMember });
