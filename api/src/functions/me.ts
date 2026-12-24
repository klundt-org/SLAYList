// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { getCaller } from '../auth.js';
import { getFamiliesRepository } from '../families/repo.js';

/**
 * GET /api/me -- returns the signed-in caller's role.
 *
 * With client-side MSAL (Sprint 3.3) there is no SWA edge auth: this handler validates the
 * `Authorization: Bearer` token itself via getCaller and returns 401 on a missing/invalid
 * token (InfoSec: authorize server-side). It's the endpoint Sprint 3.4's "your role is X"
 * proof reads.
 *
 * Response is intentionally minimal: the role and the opaque `ownerOid` (no name, no email). Logging per D32:
 * `ownerOid` only -- never a display name.
 */
export async function me(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) {
    return { status: 401, jsonBody: { error: 'not authenticated' } };
  }
  // Sprint 11.1: remember who has signed in, so a Parent/Guardian can invite them. Only role-holders
  // (family accounts) are recorded. Best effort: a storage hiccup must never block sign-in.
  if (caller.role) {
    try {
      const repo = await getFamiliesRepository();
      await repo.recordPerson(caller.ownerOid, caller.displayName ?? '', new Date().toISOString());
    } catch (err) {
      const code = (err as { statusCode?: unknown } | null)?.statusCode;
      context.warn(`GET /api/me ownerOid=${caller.ownerOid} person-record-failed status=${typeof code === 'number' ? code : 'unknown'}`);
    }
  }
  context.log(`GET /api/me ownerOid=${caller.ownerOid} role=${caller.role ?? 'none'}`);
  // `ownerOid` is the opaque Entra object id (not PII, D21/D32). The UI uses it to know which songs
  // are the caller's own (Sprint 10.1); the API still checks ownership itself on every write.
  return { status: 200, jsonBody: { role: caller.role, ownerOid: caller.ownerOid } };
}

app.http('me', {
  methods: ['GET'],
  authLevel: 'anonymous', // no SWA edge auth (MSAL); getCaller validates the bearer token in code
  route: 'me',
  handler: me,
});
