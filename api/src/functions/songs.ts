// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Song-record CRUD over Table Storage (Sprint 4.2) — no audio yet, just the metadata spine.
 *
 *   POST   /api/songs       create a record            (uploader | admin)
 *   GET    /api/songs       list a library's records   (any signed-in role; hides `deactivated`)
 *   GET    /api/songs/{id}  read one record            (any signed-in role)
 *   PATCH  /api/songs/{id}  update a record            (owner uploader | admin)
 *
 * Sprint 10.1 — the hide / restore / delete-forever lifecycle (BACKLOG "Soft-delete / deactivate
 * lifecycle UI"):
 *
 *   POST   /api/songs/{id}/deactivate  hide a song            (owner uploader | admin)
 *   POST   /api/songs/{id}/restore     bring a hidden one back (admin)
 *   DELETE /api/songs/{id}             delete a hidden song forever (admin)
 *
 * Writes are OWNER-scoped as well as role-scoped since 10.1: an uploader can change only their own
 * songs, an admin any song in their library (resolves the Sprint 4.2 BACKLOG open question). Hidden
 * (`deactivated`) songs are admin-only to read: everyone else gets 404, as if they were gone.
 * "Delete forever" removes the record and the finished (playable) copy. The original upload in
 * `raw-uploads` is NEVER deleted (D28), so a deleted song can still be rebuilt from the archive.
 *
 * Every handler authorizes SERVER-SIDE (getCaller validates the bearer token, 401 if absent/invalid;
 * callerHasRole gates writes, 403 otherwise) — never trusting the UI (InfoSec). Every handler is
 * LIBRARY-SCOPED (D20): the `libraryId` comes from `callerLibraryId(caller)`, never from client
 * input, so a caller can only ever touch their own library's partition (D45). `ownerOid` on a new
 * record is taken from the validated token, never the client (it's the authz key, D21).
 *
 * Logging (D32): `ownerOid` + `songId` only — NEVER `title` or `ownerDisplayName` (kids' names).
 * Response bodies DO carry title/ownerDisplayName — that's display data for the authenticated
 * caller over TLS, which D32 (a logging rule) does not touch.
 */

import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import type { Role, Song, SongCreateInput, SongUpdateInput } from '@slaylist/shared';
import { callerHasRole, getCaller, type Caller } from '../auth.js';
import { deleteFinished } from '../songs/finishedStore.js';
import { getFamiliesRepository } from '../families/repo.js';
import { familyNicknames } from '../families/nicknames.js';
import { callerLibraryId } from '../songs/library.js';
import { getSongsRepository } from '../songs/repo.js';
import { newSongId } from '../songs/ids.js';
import { isAudioFormat, isSongState } from '../shared-runtime.js';

const WRITE_ROLES: readonly Role[] = ['uploader', 'admin'];
const READ_ROLES: readonly Role[] = ['listener', 'uploader', 'admin'];

function isAdmin(caller: Caller): boolean {
  return caller.role === 'admin';
}

/** Can this caller change this song? An admin: any song in their library. An uploader: only their own. */
function canManage(caller: Caller, song: Song): boolean {
  return isAdmin(caller) || (caller.role === 'uploader' && song.ownerOid === caller.ownerOid);
}

/** Hidden songs are visible to admins only; to everyone else they don't exist. */
function visibleTo(caller: Caller, song: Song | null): song is Song {
  return song !== null && (song.state !== 'deactivated' || isAdmin(caller));
}

function err(status: number, message: string): HttpResponseInit {
  return { status, jsonBody: { error: message } };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Parse a JSON request body into a plain object, or null if it's absent / not a JSON object. */
async function parseJsonObject(request: HttpRequest): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// --- POST /api/songs ---------------------------------------------------------------------------
export async function createSong(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!callerHasRole(caller, WRITE_ROLES)) return err(403, 'forbidden');

  const body = await parseJsonObject(request);
  if (!body) return err(400, 'invalid JSON body');
  if (!isNonEmptyString(body.title)) return err(400, 'title is required');
  if (!isNonEmptyString(body.ownerDisplayName)) return err(400, 'ownerDisplayName is required');
  if (body.createdByKid !== undefined && typeof body.createdByKid !== 'string') return err(400, 'createdByKid must be a string');
  if (body.genre !== undefined && typeof body.genre !== 'string') return err(400, 'genre must be a string');

  const input = body as unknown as SongCreateInput;
  const libraryId = callerLibraryId(caller);
  const song: Song = {
    id: newSongId(),
    libraryId,
    title: input.title,
    ownerOid: caller.ownerOid, // from the validated token, never the client (D21)
    ownerDisplayName: input.ownerDisplayName,
    state: 'processing',
    createdAt: new Date().toISOString(),
  };
  if (input.createdByKid !== undefined) song.createdByKid = input.createdByKid;
  if (input.genre !== undefined) song.genre = input.genre;

  const repo = await getSongsRepository();
  await repo.create(song);
  context.log(`POST /api/songs ownerOid=${caller.ownerOid} songId=${song.id} libraryId=${libraryId} -> created`);
  return { status: 201, jsonBody: song };
}

// --- GET /api/songs ----------------------------------------------------------------------------
export async function listSongs(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!callerHasRole(caller, READ_ROLES)) return err(403, 'forbidden');

  const libraryId = callerLibraryId(caller);
  // Only an admin may see hidden songs; the flag is ignored for everyone else (Sprint 10.1).
  const includeDeactivated = isAdmin(caller) && request.query.get('includeDeactivated') === 'true';
  const repo = await getSongsRepository();
  const songs = await repo.list(libraryId, { includeDeactivated });
  // Sprint 11.1: show family nicknames in place of account names. Best effort: a families hiccup
  // must never break the song list.
  try {
    const nicknames = await familyNicknames(await getFamiliesRepository(), caller.ownerOid);
    for (const s of songs) {
      const n = nicknames.get(s.ownerOid);
      if (n) s.ownerNickname = n;
    }
  } catch (e) {
    const code = (e as { statusCode?: unknown } | null)?.statusCode;
    context.warn(`GET /api/songs ownerOid=${caller.ownerOid} nicknames-failed status=${typeof code === 'number' ? code : 'unknown'}`);
  }
  context.log(
    `GET /api/songs ownerOid=${caller.ownerOid} libraryId=${libraryId} count=${songs.length} includeDeactivated=${includeDeactivated}`,
  );
  return { status: 200, jsonBody: { songs } };
}

// --- GET /api/songs/{id} -----------------------------------------------------------------------
export async function getSong(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!callerHasRole(caller, READ_ROLES)) return err(403, 'forbidden');

  const id = request.params.id;
  if (!id) return err(400, 'id is required');
  const libraryId = callerLibraryId(caller);
  const repo = await getSongsRepository();
  const found = await repo.get(libraryId, id);
  const song = visibleTo(caller, found) ? found : null;
  context.log(`GET /api/songs/${id} ownerOid=${caller.ownerOid} libraryId=${libraryId} -> ${song ? 'found' : 'not found'}`);
  if (!song) return err(404, 'not found');
  return { status: 200, jsonBody: song };
}

/** Pull the allowed, well-typed update fields out of a request body. */
function buildUpdatePatch(body: Record<string, unknown>): { patch: SongUpdateInput } | { error: string } {
  const patch: SongUpdateInput = {};
  if (body.title !== undefined) {
    if (!isNonEmptyString(body.title)) return { error: 'title must be a non-empty string' };
    patch.title = body.title;
  }
  if (body.genre !== undefined) {
    if (typeof body.genre !== 'string') return { error: 'genre must be a string' };
    patch.genre = body.genre;
  }
  if (body.createdByKid !== undefined) {
    if (typeof body.createdByKid !== 'string') return { error: 'createdByKid must be a string' };
    patch.createdByKid = body.createdByKid;
  }
  if (body.state !== undefined) {
    if (!isSongState(body.state)) return { error: 'state must be one of processing|ready|failed|deactivated' };
    patch.state = body.state;
  }
  if (body.blobPath !== undefined) {
    if (typeof body.blobPath !== 'string') return { error: 'blobPath must be a string' };
    patch.blobPath = body.blobPath;
  }
  if (body.format !== undefined) {
    if (!isAudioFormat(body.format)) return { error: 'format must be one of m4a|opus' };
    patch.format = body.format;
  }
  if (body.sizeBytes !== undefined) {
    if (typeof body.sizeBytes !== 'number' || !Number.isFinite(body.sizeBytes)) return { error: 'sizeBytes must be a number' };
    patch.sizeBytes = body.sizeBytes;
  }
  if (body.durationSec !== undefined) {
    if (typeof body.durationSec !== 'number' || !Number.isFinite(body.durationSec)) return { error: 'durationSec must be a number' };
    patch.durationSec = body.durationSec;
  }
  if (body.deactivatedAt !== undefined) {
    if (typeof body.deactivatedAt !== 'string') return { error: 'deactivatedAt must be a string' };
    patch.deactivatedAt = body.deactivatedAt;
  }
  return { patch };
}

// --- PATCH /api/songs/{id} ---------------------------------------------------------------------
export async function updateSong(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!callerHasRole(caller, WRITE_ROLES)) return err(403, 'forbidden');

  const id = request.params.id;
  if (!id) return err(400, 'id is required');
  const body = await parseJsonObject(request);
  if (!body) return err(400, 'invalid JSON body');

  const result = buildUpdatePatch(body);
  if ('error' in result) return err(400, result.error);
  if (Object.keys(result.patch).length === 0) return err(400, 'no updatable fields provided');
  // Hiding and restoring go through their own endpoints, so the rules live in one place (10.1).
  if (!isAdmin(caller) && (result.patch.state !== undefined || result.patch.deactivatedAt !== undefined)) {
    return err(400, 'use /deactivate to hide a song');
  }

  const libraryId = callerLibraryId(caller);
  const repo = await getSongsRepository();
  const existing = await repo.get(libraryId, id);
  if (!visibleTo(caller, existing)) return err(404, 'not found');
  if (!canManage(caller, existing)) {
    context.log(`PATCH /api/songs/${id} ownerOid=${caller.ownerOid} libraryId=${libraryId} -> forbidden (not owner)`);
    return err(403, 'forbidden');
  }
  const updated = await repo.update(libraryId, id, result.patch);
  context.log(
    `PATCH /api/songs/${id} ownerOid=${caller.ownerOid} libraryId=${libraryId} fields=[${Object.keys(result.patch).join(',')}] -> ${updated ? 'updated' : 'not found'}`,
  );
  if (!updated) return err(404, 'not found');
  return { status: 200, jsonBody: updated };
}

// --- POST /api/songs/{id}/deactivate (Sprint 10.1) ----------------------------------------------
export async function deactivateSong(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!callerHasRole(caller, WRITE_ROLES)) return err(403, 'forbidden');

  const id = request.params.id;
  if (!id) return err(400, 'id is required');
  const libraryId = callerLibraryId(caller);
  const repo = await getSongsRepository();
  const song = await repo.get(libraryId, id);
  if (!visibleTo(caller, song)) return err(404, 'not found');
  if (!canManage(caller, song)) {
    context.log(`POST /api/songs/${id}/deactivate ownerOid=${caller.ownerOid} libraryId=${libraryId} -> forbidden (not owner)`);
    return err(403, 'forbidden');
  }
  if (song.state === 'deactivated') return { status: 200, jsonBody: song }; // already hidden: no-op

  const updated = await repo.update(libraryId, id, { state: 'deactivated', deactivatedAt: new Date().toISOString() });
  context.log(`POST /api/songs/${id}/deactivate ownerOid=${caller.ownerOid} libraryId=${libraryId} from=${song.state} -> ${updated ? 'deactivated' : 'not found'}`);
  if (!updated) return err(404, 'not found');
  return { status: 200, jsonBody: updated };
}

// --- POST /api/songs/{id}/restore (Sprint 10.1, admin) -------------------------------------------
export async function restoreSong(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!isAdmin(caller)) return err(403, 'forbidden');

  const id = request.params.id;
  if (!id) return err(400, 'id is required');
  const libraryId = callerLibraryId(caller);
  const repo = await getSongsRepository();
  const song = await repo.get(libraryId, id);
  if (!song) return err(404, 'not found');
  if (song.state !== 'deactivated') return err(409, 'song is not hidden');

  // Back to playable if a finished copy exists; otherwise `failed`, so the owner can upload it again.
  // (A song hidden mid-transcode never got its finished copy recorded.) Replace, not Merge, so the
  // stale `deactivatedAt` is dropped.
  const restored: Song = { ...song, state: song.blobPath ? 'ready' : 'failed' };
  delete restored.deactivatedAt;
  await repo.upsert(restored);
  context.log(`POST /api/songs/${id}/restore ownerOid=${caller.ownerOid} libraryId=${libraryId} -> ${restored.state}`);
  return { status: 200, jsonBody: restored };
}

// --- DELETE /api/songs/{id} (Sprint 10.1, admin "delete forever") ------------------------------
export async function deleteSong(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!isAdmin(caller)) return err(403, 'forbidden');

  const id = request.params.id;
  if (!id) return err(400, 'id is required');
  const libraryId = callerLibraryId(caller);
  const repo = await getSongsRepository();
  const song = await repo.get(libraryId, id);
  if (!song) return err(404, 'not found');
  // Two steps on purpose: a song must be hidden before it can be deleted, so one tap can't destroy it.
  if (song.state !== 'deactivated') return err(409, 'hide the song before deleting it');

  // Finished copy first, then the record: if the record delete fails, a retry still finds it and the
  // missing blob is a no-op. The original in `raw-uploads` is never touched (D28).
  // D32: never log the blob name (it embeds the title slug).
  const blobDeleted = song.blobPath ? await deleteFinished(song.blobPath) : false;
  await repo.delete(libraryId, id);
  context.log(`DELETE /api/songs/${id} ownerOid=${caller.ownerOid} libraryId=${libraryId} finishedDeleted=${blobDeleted} -> deleted`);
  return { status: 204 };
}

app.http('songs-create', { methods: ['POST'], authLevel: 'anonymous', route: 'songs', handler: createSong });
app.http('songs-list', { methods: ['GET'], authLevel: 'anonymous', route: 'songs', handler: listSongs });
app.http('songs-get', { methods: ['GET'], authLevel: 'anonymous', route: 'songs/{id}', handler: getSong });
app.http('songs-update', { methods: ['PATCH'], authLevel: 'anonymous', route: 'songs/{id}', handler: updateSong });
app.http('songs-delete', { methods: ['DELETE'], authLevel: 'anonymous', route: 'songs/{id}', handler: deleteSong });
app.http('songs-deactivate', { methods: ['POST'], authLevel: 'anonymous', route: 'songs/{id}/deactivate', handler: deactivateSong });
app.http('songs-restore', { methods: ['POST'], authLevel: 'anonymous', route: 'songs/{id}/restore', handler: restoreSong });
