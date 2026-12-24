// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { RestError, type TableClient } from '@azure/data-tables';
import { FamiliesRepository, newFamilyId, type MemberRecord } from './repo.js';
import { effectiveSharing, isLastGuardian, strictest } from './rules.js';

const member = (over: Partial<MemberRecord>): MemberRecord => ({
  familyId: 'fam_1', oid: 'o', kind: 'kid', status: 'active', invitedByOid: 'g', invitedAt: 't', ...over,
});

describe('family rules (Sprint 11.1)', () => {
  it('strictest picks the most restrictive setting', () => {
    expect(strictest(['allowed', 'with-approval'])).toBe('with-approval');
    expect(strictest(['allowed', 'not-allowed', 'with-approval'])).toBe('not-allowed');
    expect(strictest([])).toBeUndefined();
  });

  it('effectiveSharing counts only active kid memberships; unset means not-allowed', () => {
    expect(effectiveSharing([member({ publicSharing: 'allowed' }), member({ status: 'invited', publicSharing: 'not-allowed' })])).toBe('allowed');
    expect(effectiveSharing([member({})])).toBe('not-allowed');
    expect(effectiveSharing([member({ kind: 'guardian' })])).toBeUndefined();
  });

  it('isLastGuardian ignores invited guardians', () => {
    const g = member({ oid: 'g1', kind: 'guardian' });
    expect(isLastGuardian('g1', [g, member({ oid: 'g2', kind: 'guardian', status: 'invited' })])).toBe(true);
    expect(isLastGuardian('g1', [g, member({ oid: 'g2', kind: 'guardian' })])).toBe(false);
  });
});

describe('FamiliesRepository (Sprint 11.1)', () => {
  function client(over: Record<string, unknown> = {}) {
    return { createEntity: vi.fn(), updateEntity: vi.fn(), listEntities: vi.fn(), getEntity: vi.fn(), ...over } as unknown as TableClient;
  }

  it('recordPerson creates once, then only refreshes name and last-seen', async () => {
    const people = client({ createEntity: vi.fn().mockRejectedValue(new RestError('exists', { statusCode: 409 })) });
    const repo = new FamiliesRepository(people, client(), client());
    await repo.recordPerson('oid-1', 'Name', '2026-12-24T00:00:00Z');
    expect(vi.mocked(people.updateEntity)).toHaveBeenCalledWith(
      { partitionKey: 'person', rowKey: 'oid-1', displayName: 'Name', lastSeenAt: '2026-12-24T00:00:00Z' },
      'Merge',
    );
  });

  it('listMembershipsOf filters on the RowKey and drops unknown kinds', async () => {
    const listEntities = vi.fn().mockReturnValue((async function* () {
      yield { partitionKey: 'fam_1', rowKey: 'oid-1', kind: 'kid', status: 'active', invitedByOid: 'g', invitedAt: 't', publicSharing: 'allowed' };
      yield { partitionKey: 'fam_2', rowKey: 'oid-1', kind: 'alien', status: 'active', invitedByOid: 'g', invitedAt: 't' };
    })());
    const repo = new FamiliesRepository(client(), client(), client({ listEntities }));
    const rows = await repo.listMembershipsOf('oid-1');
    expect(listEntities.mock.calls[0]![0].queryOptions.filter).toBe("RowKey eq 'oid-1'");
    expect(rows).toEqual([{ familyId: 'fam_1', oid: 'oid-1', kind: 'kid', status: 'active', invitedByOid: 'g', invitedAt: 't', publicSharing: 'allowed' }]);
  });

  it('newFamilyId is prefixed and random', () => {
    expect(newFamilyId()).toMatch(/^fam_[A-Za-z0-9_-]{12}$/);
    expect(newFamilyId()).not.toBe(newFamilyId());
  });
});
