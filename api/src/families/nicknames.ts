// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 11.1 — the nicknames a caller should see on songs: Parent/Guardian-set names for the
 * people in the caller's active families. Display data only (PII, D32): never logged.
 */

import type { FamiliesRepository } from './repo.js';

export async function familyNicknames(repo: FamiliesRepository, callerOid: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const mine = (await repo.listMembershipsOf(callerOid)).filter((m) => m.status === 'active');
  for (const membership of mine) {
    for (const m of await repo.listMembers(membership.familyId)) {
      if (m.status === 'active' && m.nickname && !names.has(m.oid)) names.set(m.oid, m.nickname);
    }
  }
  return names;
}
