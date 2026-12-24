// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 11.1 (D54/D56) — data access for families, the only module that talks to their tables.
 *
 *   People         PK 'person'   RK oid       one row per person who has signed in
 *   Families       PK 'family'   RK familyId  the family's name
 *   FamilyMembers  PK familyId   RK oid       who is in it: guardian | kid, invited | active
 *
 * "Which families am I in" is a RowKey filter across FamilyMembers partitions: a scan, which is
 * fine at family scale (a handful of rows). Add a reverse-index table if it ever isn't.
 *
 * Families are app data, not Entra groups (D54). Names here (`displayName`, `nickname`, family
 * `name`) are PII (D32): stored for display, never logged. This module logs nothing.
 * Auth posture (D25): the SWA API reaches storage with the connection string, like the Songs repo.
 */

import { randomBytes } from 'node:crypto';
import { RestError, TableClient, odata, type TableEntity } from '@azure/data-tables';
import type { MemberKind, MemberStatus, PublicSharing } from '@slaylist/shared';
import { storageConnectionString } from '../storage.js';
import { isMemberKind, isPublicSharing } from '../shared-runtime.js';

export const PEOPLE_TABLE = 'People';
export const FAMILIES_TABLE = 'Families';
export const MEMBERS_TABLE = 'FamilyMembers';
const PERSON_PK = 'person';
const FAMILY_PK = 'family';

export interface PersonRecord {
  oid: string;
  displayName: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface FamilyRecord {
  id: string;
  name: string;
  createdAt: string;
  createdByOid: string;
}

export interface MemberRecord {
  familyId: string;
  oid: string;
  kind: MemberKind;
  status: MemberStatus;
  nickname?: string;
  publicSharing?: PublicSharing;
  invitedByOid: string;
  invitedAt: string;
  joinedAt?: string;
}

type PersonEntity = TableEntity<{ displayName: string; firstSeenAt: string; lastSeenAt: string }>;
type FamilyEntity = TableEntity<{ name: string; createdAt: string; createdByOid: string }>;
type MemberEntity = TableEntity<{
  kind: string;
  status: string;
  nickname?: string;
  publicSharing?: string;
  invitedByOid: string;
  invitedAt: string;
  joinedAt?: string;
}>;

export function newFamilyId(): string {
  return `fam_${randomBytes(9).toString('base64url')}`;
}

function isNotFound(err: unknown): boolean {
  return err instanceof RestError && err.statusCode === 404;
}

function toMember(e: MemberEntity): MemberRecord | null {
  // An unknown kind reads as absent rather than leaking an invalid value (upgrade-on-read, D45).
  if (!isMemberKind(e.kind) || (e.status !== 'invited' && e.status !== 'active')) return null;
  const m: MemberRecord = {
    familyId: e.partitionKey,
    oid: e.rowKey,
    kind: e.kind,
    status: e.status,
    invitedByOid: e.invitedByOid,
    invitedAt: e.invitedAt,
  };
  if (e.nickname) m.nickname = e.nickname;
  if (e.publicSharing !== undefined && isPublicSharing(e.publicSharing)) m.publicSharing = e.publicSharing;
  if (e.joinedAt) m.joinedAt = e.joinedAt;
  return m;
}

function fromMember(m: MemberRecord): MemberEntity {
  const e: MemberEntity = {
    partitionKey: m.familyId,
    rowKey: m.oid,
    kind: m.kind,
    status: m.status,
    invitedByOid: m.invitedByOid,
    invitedAt: m.invitedAt,
  };
  if (m.nickname) e.nickname = m.nickname;
  if (m.publicSharing !== undefined) e.publicSharing = m.publicSharing;
  if (m.joinedAt) e.joinedAt = m.joinedAt;
  return e;
}

export class FamiliesRepository {
  constructor(
    private readonly people: TableClient,
    private readonly families: TableClient,
    private readonly members: TableClient,
  ) {}

  // --- People ---

  /** Record that a person signed in: create the row once, then keep the name and last-seen fresh. */
  async recordPerson(oid: string, displayName: string, now: string): Promise<void> {
    try {
      await this.people.createEntity<PersonEntity>({ partitionKey: PERSON_PK, rowKey: oid, displayName, firstSeenAt: now, lastSeenAt: now });
    } catch (err) {
      if (!(err instanceof RestError && err.statusCode === 409)) throw err;
      await this.people.updateEntity({ partitionKey: PERSON_PK, rowKey: oid, displayName, lastSeenAt: now }, 'Merge');
    }
  }

  async getPerson(oid: string): Promise<PersonRecord | null> {
    try {
      const e = await this.people.getEntity<PersonEntity>(PERSON_PK, oid);
      return { oid: e.rowKey, displayName: e.displayName, firstSeenAt: e.firstSeenAt, lastSeenAt: e.lastSeenAt };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async listPeople(): Promise<PersonRecord[]> {
    const out: PersonRecord[] = [];
    const filter = odata`PartitionKey eq ${PERSON_PK}`;
    for await (const e of this.people.listEntities<PersonEntity>({ queryOptions: { filter } })) {
      out.push({ oid: e.rowKey, displayName: e.displayName, firstSeenAt: e.firstSeenAt, lastSeenAt: e.lastSeenAt });
    }
    return out;
  }

  // --- Families ---

  async createFamily(f: FamilyRecord): Promise<void> {
    await this.families.createEntity<FamilyEntity>({
      partitionKey: FAMILY_PK,
      rowKey: f.id,
      name: f.name,
      createdAt: f.createdAt,
      createdByOid: f.createdByOid,
    });
  }

  async getFamily(id: string): Promise<FamilyRecord | null> {
    try {
      const e = await this.families.getEntity<FamilyEntity>(FAMILY_PK, id);
      return { id: e.rowKey, name: e.name, createdAt: e.createdAt, createdByOid: e.createdByOid };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async listFamilies(): Promise<FamilyRecord[]> {
    const out: FamilyRecord[] = [];
    const filter = odata`PartitionKey eq ${FAMILY_PK}`;
    for await (const e of this.families.listEntities<FamilyEntity>({ queryOptions: { filter } })) {
      out.push({ id: e.rowKey, name: e.name, createdAt: e.createdAt, createdByOid: e.createdByOid });
    }
    return out;
  }

  // --- Members ---

  async getMember(familyId: string, oid: string): Promise<MemberRecord | null> {
    try {
      return toMember(await this.members.getEntity<MemberEntity>(familyId, oid));
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async listMembers(familyId: string): Promise<MemberRecord[]> {
    const out: MemberRecord[] = [];
    const filter = odata`PartitionKey eq ${familyId}`;
    for await (const e of this.members.listEntities<MemberEntity>({ queryOptions: { filter } })) {
      const m = toMember(e);
      if (m) out.push(m);
    }
    return out;
  }

  /** Every membership row for one person, across families (invited and active). */
  async listMembershipsOf(oid: string): Promise<MemberRecord[]> {
    const out: MemberRecord[] = [];
    const filter = odata`RowKey eq ${oid}`;
    for await (const e of this.members.listEntities<MemberEntity>({ queryOptions: { filter } })) {
      const m = toMember(e);
      if (m) out.push(m);
    }
    return out;
  }

  /** Insert an invite. Rejects with 409 (via the SDK) if the person already has a row in this family. */
  async addMember(m: MemberRecord): Promise<void> {
    await this.members.createEntity(fromMember(m));
  }

  /** Replace a membership row (Replace, so a cleared nickname really clears). */
  async putMember(m: MemberRecord): Promise<void> {
    await this.members.upsertEntity(fromMember(m), 'Replace');
  }

  async deleteMember(familyId: string, oid: string): Promise<boolean> {
    try {
      await this.members.deleteEntity(familyId, oid);
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }
}

// --- Factory: one cached repository, tables ensured on first build (like the Songs repo). ---

let cached: FamiliesRepository | null = null;

export async function getFamiliesRepository(): Promise<FamiliesRepository> {
  if (cached) return cached;
  const conn = storageConnectionString();
  const open = async (name: string) => {
    const client = TableClient.fromConnectionString(conn, name, { allowInsecureConnection: true });
    try {
      await client.createTable(); // a no-op where Bicep created it; creates it under local Azurite
    } catch (err) {
      if (!(err instanceof RestError && err.statusCode === 409)) throw err;
    }
    return client;
  };
  cached = new FamiliesRepository(await open(PEOPLE_TABLE), await open(FAMILIES_TABLE), await open(MEMBERS_TABLE));
  return cached;
}

/** Test-only: reset the cached singleton. */
export function _resetFamiliesRepositoryCache(): void {
  cached = null;
}
