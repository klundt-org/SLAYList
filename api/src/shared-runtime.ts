// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Runtime mirror of the small CONSTANT values the API needs from `@slaylist/shared` (D46).
 *
 * WHY a mirror and not a direct import: the deployed SWA managed-functions artifact cannot import
 * `@slaylist/shared` at runtime. It's a `workspace:*` package that the isolated, lockfile-bypassing
 * prod install in the deploy step strips out (see `.github/workflows/deploy-dev.yml` assemble step),
 * so API *runtime* code imports only TYPES from shared (which the compiler erases). Runtime values
 * live here instead.
 *
 * SINGLE SOURCE OF TRUTH is preserved by `shared-runtime.test.ts`: it imports the real values from
 * `@slaylist/shared` (available in-workspace at test time) and asserts these mirrors are identical,
 * so any drift fails the hard CI gate (D23). The TYPES below still come from shared, so a change to
 * the shape there is a compile error here too.
 *
 * FUTURE: when the API gains a bundling/own-functions build (BACKLOG) that inlines workspace deps,
 * this mirror collapses back into a direct `import { ... } from '@slaylist/shared'`.
 */

import type { AudioFormat, MemberKind, PublicSharing, SongState } from '@slaylist/shared';

/** Mirror of `DEFAULT_LIBRARY_ID` (D19). The single library today. */
export const DEFAULT_LIBRARY_ID = 'slaylist-home';

/** Mirror of `SONG_STATES` (the four lifecycle states), for runtime validation of client input. */
export const SONG_STATES: readonly SongState[] = ['processing', 'ready', 'failed', 'deactivated'];

/** True when `value` is one of the four valid song states. */
export function isSongState(value: unknown): value is SongState {
  return typeof value === 'string' && (SONG_STATES as readonly string[]).includes(value);
}

/** Mirror of `AUDIO_FORMATS` (Sprint 6.1) — the finished-audio formats a record may carry. */
export const AUDIO_FORMATS: readonly AudioFormat[] = ['m4a', 'opus'];

/** True when `value` is one of the valid finished-audio formats. */
export function isAudioFormat(value: unknown): value is AudioFormat {
  return typeof value === 'string' && (AUDIO_FORMATS as readonly string[]).includes(value);
}

/** Sprint 11.1 (D56): member kinds, mirrored from shared. */
export const MEMBER_KINDS: readonly MemberKind[] = ['guardian', 'kid'];

export function isMemberKind(value: unknown): value is MemberKind {
  return typeof value === 'string' && (MEMBER_KINDS as readonly string[]).includes(value);
}

/** Sprint 11.1 (D56): a kid's public-sharing setting, strictest first, mirrored from shared. */
export const PUBLIC_SHARING: readonly PublicSharing[] = ['not-allowed', 'with-approval', 'allowed'];

export function isPublicSharing(value: unknown): value is PublicSharing {
  return typeof value === 'string' && (PUBLIC_SHARING as readonly string[]).includes(value);
}
