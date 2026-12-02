// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/** HTTP-ish status of an Azure SDK (RestError-shaped) error, if any. */
export function statusOf(err: unknown): number | undefined {
  const s = (err as { statusCode?: unknown })?.statusCode;
  return typeof s === 'number' ? s : undefined;
}

/**
 * A PII-safe code for an error: `<status>` plus the service's error code when present (e.g.
 * `403:AuthorizationPermissionMismatch` — exactly what a D25 MI/RBAC diagnosis needs). NEVER the
 * error message: Azure SDK messages can embed the request URL, and blob URLs embed the song's
 * title slug (D8/D32).
 */
export function errorCode(err: unknown): string {
  const status = statusOf(err);
  const code = (err as { code?: unknown })?.code;
  const safeCode = typeof code === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(code) ? code : undefined;
  if (status !== undefined) return safeCode ? `${status}:${safeCode}` : String(status);
  if (safeCode) return safeCode;
  return 'error';
}

/** HTTP statuses that mean "this job can never succeed as-is" (retrying would only burn attempts). */
const PERMANENT_STATUSES = new Set(['400', '404', '409', '410', '412', '413', '414', '416']);

/**
 * Sprint 7.2 — is a `<stage>:<code>` failure reason worth a queue retry? Default is TRANSIENT
 * (retry): storage 5xx / 408 / 429, network resets, an MI-token hiccup (no status, or 401/403), a
 * full scratch disk. Every retry is bounded by the max-attempts dead-letter path (D6), so an
 * over-generous "transient" call costs a few attempts, never a stuck song. PERMANENT (fail now):
 * the input itself is bad — ffmpeg/ffprobe rejected it or timed out on it (encode:/probe:
 * `ffmpeg-*` / `ffprobe-*`) — or storage answered a definitive 4xx such as 404 (the raw is gone).
 */
export function isTransientReason(reason: string): boolean {
  const parts = reason.split(';')[0]!.split(':');
  const code = parts[1] ?? '';
  if (/^ff(mpeg|probe)-/.test(code)) return false;
  if (PERMANENT_STATUSES.has(code)) return false;
  return true;
}
