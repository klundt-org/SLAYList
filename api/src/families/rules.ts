// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 11.1 (D56) — the family rules as pure functions, so they are tested without storage.
 */

import type { PublicSharing } from '@slaylist/shared';
import type { Caller } from '../auth.js';
import { PUBLIC_SHARING } from '../shared-runtime.js';
import type { MemberRecord } from './repo.js';

/** A kid with no setting recorded is `not-allowed` (the D54 default). */
export function sharingOf(m: MemberRecord): PublicSharing {
  return m.publicSharing ?? 'not-allowed';
}

/**
 * The strictest of several settings (owner rule, 2026-12-24): a kid in several families gets the
 * strictest one, because we can't allow it both ways. Undefined when there are none.
 */
export function strictest(settings: readonly PublicSharing[]): PublicSharing | undefined {
  if (settings.length === 0) return undefined;
  return settings.reduce((a, b) => (PUBLIC_SHARING.indexOf(b) < PUBLIC_SHARING.indexOf(a) ? b : a));
}

/** A caller's effective public setting: strictest across the families where they are an active kid. */
export function effectiveSharing(memberships: readonly MemberRecord[]): PublicSharing | undefined {
  return strictest(memberships.filter((m) => m.status === 'active' && m.kind === 'kid').map(sharingOf));
}

/** Active Parent/Guardians of a family. */
export function activeGuardians(members: readonly MemberRecord[]): MemberRecord[] {
  return members.filter((m) => m.status === 'active' && m.kind === 'guardian');
}

/** May this caller manage the family? The site admin (D54), or an active Parent/Guardian in it. */
export function canManageFamily(caller: Caller, members: readonly MemberRecord[]): boolean {
  return caller.role === 'admin' || activeGuardians(members).some((m) => m.oid === caller.ownerOid);
}

/** Would removing or demoting `oid` leave the family with no active Parent/Guardian? */
export function isLastGuardian(oid: string, members: readonly MemberRecord[]): boolean {
  const guardians = activeGuardians(members);
  return guardians.length === 1 && guardians[0]!.oid === oid;
}
