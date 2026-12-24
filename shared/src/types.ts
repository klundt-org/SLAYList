// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared types for SLAYList — the single source of truth for `Song`, roles,
 * and states across frontend, api, and transcoder.
 *
 * Anchored in:
 *   - D19: `libraryId` everywhere (renamed from `tenantId`).
 *   - D20: library-scoped authorization; the three roles are library-scoped.
 *   - D21: owner identity split — `ownerOid` is the authz key, `ownerDisplayName`
 *          is display-only PII, `createdByKid` is application metadata.
 *   - D29: this module is type-checked under `strict: true` +
 *          `noUncheckedIndexedAccess: true`.
 *   - D32: `ownerDisplayName` and `title` are PII / kid-name surfaces — never
 *          put them in logs; use `ownerOid` / `id` instead.
 */

/**
 * The four allowed lifecycle states a song record can be in.
 * `processing` — upload landed, transcode not yet complete.
 * `ready` — finished transcode written; playable.
 * `failed` — transcode failed after retries; surfaced for owner action.
 * `deactivated` — soft-deleted; hidden by default, recoverable until hard-delete.
 */
export const SONG_STATES = ['processing', 'ready', 'failed', 'deactivated'] as const;
export type SongState = (typeof SONG_STATES)[number];

/**
 * The three application roles (D20). Spelling/casing is locked — do not rename.
 * The two-tier admin model (library admin vs. platform admin) is a deferred
 * future addition; the current `admin` is implicitly admin of the sole library.
 */
export const ROLES = ['listener', 'uploader', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/**
 * The default `libraryId` value for the single-family case (D19).
 * Not PII; safe to commit. If a multi-library future ever introduces real
 * per-family identifiers, those go in config — not in this constant.
 */
export const DEFAULT_LIBRARY_ID = 'slaylist-home';

/**
 * The finished-audio formats a song record may carry (D9 / D27). The union keeps both documented
 * formats so a future format switch is an additive change, not a breaking one (D45 additive-only).
 */
export const AUDIO_FORMATS = ['m4a', 'opus'] as const;
export type AudioFormat = (typeof AUDIO_FORMATS)[number];

/**
 * The single output format the transcoder produces today — AAC in an MP4 (.m4a) container, via
 * ffmpeg's built-in `aac` encoder (D27; libfdk_aac forbidden). Decided in Sprint 6.1 (D9): AAC
 * plays natively on every target device incl. iOS Safari; Opus was the rejected alternative.
 */
export const OUTPUT_FORMAT: AudioFormat = 'm4a';

/**
 * The canonical song record. Lives in Table Storage (D3); never in a JSON file.
 *
 * Field discipline:
 *   - `libraryId` is required on every record. Never assume one library (D19).
 *   - `ownerOid` is the ONLY field used for authz checks (D21). The Entra `oid`
 *     claim — stable, opaque.
 *   - `ownerDisplayName` is PII; for display only. Never log it (D32).
 *   - `createdByKid` is application metadata, distinct from `ownerDisplayName`
 *     (a parent may upload on behalf of a kid).
 *   - `title` is PII-adjacent (kids name songs with real first names); never log
 *     it — log `id` instead (D32).
 *   - `blobPath` is plumbing; the filename convention is in D8.
 */
export interface Song {
  /** Unique record id; also drives the blob shortid. Safe to log. */
  id: string;
  /** Application-level library label (D19). One value today: 'slaylist-home'. */
  libraryId: string;
  /** Display name. Contains PII (kids' names). Never log — log `id` instead (D32). */
  title: string;
  /** Entra `oid` claim. The only field used for authorization (D21). */
  ownerOid: string;
  /** Entra `preferred_username`. PII — display only, never log (D32). */
  ownerDisplayName: string;
  /**
   * Sprint 11.1: the owner's family nickname, when the caller shares a family with them. Added to
   * API responses only, never stored on the record. PII — display only, never log (D32).
   */
  ownerNickname?: string;
  /** Optional: which kid made the song (distinct from `ownerDisplayName`). */
  createdByKid?: string;
  /** Optional: for later search. */
  genre?: string;
  /** Lifecycle state — one of `SONG_STATES`. */
  state: SongState;
  /** ISO timestamp when the record was created. */
  createdAt: string;
  /** ISO timestamp when the record was deactivated (soft-deleted). */
  deactivatedAt?: string;
  /** Pointer to the finished file in the `finished` blob container. */
  blobPath?: string;
  /** Finished-audio format (one of `AUDIO_FORMATS`; the transcoder writes `OUTPUT_FORMAT`). */
  format?: AudioFormat;
  /** Size of the finished blob in bytes. Filled by transcoder. */
  sizeBytes?: number;
  /** Duration of the finished audio in seconds. Filled by transcoder. */
  durationSec?: number;
}

/**
 * The client-supplied fields when creating a song record (the POST body).
 *
 * The SERVER sets everything else — `id`, `libraryId`, `ownerOid` (from the validated token,
 * never the client — it's the authz key, D21), `state` (`'processing'`), and `createdAt`. A
 * client may supply its own `ownerDisplayName` (display-only, never used in authz, D21/D32), so
 * a dishonest value only mislabels the client's own upload; it carries no authorization weight.
 */
export interface SongCreateInput {
  /** Display name for the song. Required. PII-adjacent — stored for display, never logged (D32). */
  title: string;
  /** Entra `preferred_username` of the uploader (display only). Stored, never used in authz (D21). */
  ownerDisplayName: string;
  /** Optional: which kid made the song. */
  createdByKid?: string;
  /** Optional: for later search. */
  genre?: string;
}

/**
 * The fields that may be changed on an existing song record (the PATCH body). Identity and
 * ownership (`id`, `libraryId`, `ownerOid`, `ownerDisplayName`, `createdAt`) are immutable — a
 * record never changes library or owner. All fields are optional; only those present are applied.
 */
export type SongUpdateInput = Partial<
  Pick<
    Song,
    'title' | 'genre' | 'createdByKid' | 'state' | 'blobPath' | 'format' | 'sizeBytes' | 'durationSec' | 'deactivatedAt'
  >
>;

/**
 * Sprint 8.1 — how the client plays a song: the answer to `GET /api/songs/{id}/play` (D52).
 *
 * A discriminated union ON PURPOSE, so the delivery mechanism can change without touching the
 * player or the cache. Today the only variant is `signed-url`: a short-lived, read-only, one-blob
 * link straight to Blob Storage. The documented alternative (D52) is the API streaming the bytes
 * behind the normal bearer token. It would be a new `kind` here plus a server switch, with the
 * player keeping one code path per `kind`.
 *
 * `cacheKey` is stable for a given finished file (songId + the blob's etag): the URL changes on every
 * request, but the key only changes if the audio itself does (re-transcode), so the Sprint 8.2 device
 * cache keys on it (BACKLOG: "key on blobPath + etag, not songId alone").
 */
export type PlaybackSource = {
  kind: 'signed-url';
  /** The URL to play. Bearer-like: never log it (D32/D52). */
  url: string;
  /** ISO time the URL stops working; the client asks again after this. */
  expiresAt: string;
  cacheKey: string;
  contentType: string;
};

// --- Sprint 11.1: families (D54, D56) ------------------------------------------------------------

/**
 * What a family member is. `guardian` is shown as "Parent/Guardian" (owner wording). Being a
 * guardian is family data, separate from the Entra app role: a guardian who never uploads can still
 * manage their family.
 */
export const MEMBER_KINDS = ['guardian', 'kid'] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

/** A member joins only by accepting an invite (consent): `invited` until then, `active` after. */
export const MEMBER_STATUSES = ['invited', 'active'] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

/**
 * Per kid, set by a Parent/Guardian: may this kid offer songs to public playlists (D54)? Ordered
 * strictest first. A kid in several families gets the strictest of their families' settings.
 */
export const PUBLIC_SHARING = ['not-allowed', 'with-approval', 'allowed'] as const;
export type PublicSharing = (typeof PUBLIC_SHARING)[number];

/** A person who has signed in at least once. `displayName` is PII (D32): display only, never log. */
export interface Person {
  oid: string;
  displayName: string;
}

/** One member of a family, as the API returns it. `nickname`/`displayName` are PII: never log. */
export interface FamilyMember {
  oid: string;
  kind: MemberKind;
  status: MemberStatus;
  /** What the app calls this person, set by a Parent/Guardian. Falls back to `displayName`. */
  nickname?: string;
  /** The account's own name, from People. */
  displayName: string;
  /** Kids only. Absent means `not-allowed`. */
  publicSharing?: PublicSharing;
  invitedByOid: string;
  invitedAt: string;
  joinedAt?: string;
}

/** A family and its members, as `GET /api/families` returns it. `name` is PII: never log. */
export interface FamilyView {
  id: string;
  name: string;
  createdAt: string;
  /** The caller's own membership, if any (an admin may see a family they are not in). */
  me?: { kind: MemberKind; status: MemberStatus; invitedByName?: string };
  /** Whether the caller may manage this family (a Parent/Guardian in it, or the site admin). */
  canManage: boolean;
  /** Everyone, invited ones included. An invitee who hasn't accepted sees only who invited them. */
  members: FamilyMember[];
}

/** `GET /api/families`. `myPublicSharing` is the caller's strictest setting if they are a kid anywhere. */
export interface FamiliesResponse {
  families: FamilyView[];
  myPublicSharing?: PublicSharing;
}
