// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 8.1 — `GET /api/songs/{id}/play`: how to play one song (D52).
 *
 * Any signed-in role (listener | uploader | admin). Library-scoped (D20): the record is read from
 * the caller's own library partition, so another library's song is simply "not found".
 *   - 404: no such song in the caller's library, or it is `deactivated` (deactivated songs stop playing).
 *   - 409: the song exists but isn't `ready` (processing / failed), so there is nothing to play yet.
 *   - 200: a `PlaybackSource` — today a short-lived signed link (D52).
 *
 * The record's `blobPath` must be THIS song's finished file (D8 name ending `_<shortid>.<format>`).
 * PATCH lets an uploader edit `blobPath`, so without this check they could point their own song
 * at another song's file — even another library's — and get a link to it (D20).
 *
 * Logging (D32): ownerOid + songId + outcome only. Never the title, the blob name or the URL.
 */

import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import type { PlaybackSource, Role } from '@slaylist/shared';
import { callerHasRole, getCaller } from '../auth.js';
import { callerLibraryId } from '../songs/library.js';
import { getSongsRepository } from '../songs/repo.js';
import { signFinished } from '../songs/finishedStore.js';
import { shortIdOf } from '../upload/rawBlob.js';

const READ_ROLES: readonly Role[] = ['listener', 'uploader', 'admin'];

function err(status: number, message: string): HttpResponseInit {
  return { status, jsonBody: { error: message } };
}

/** Is `blobPath` a flat D8 finished name that belongs to `songId`? */
export function isOwnFinishedBlob(blobPath: string, songId: string): boolean {
  if (!/^[A-Za-z0-9._-]+$/.test(blobPath) || blobPath.includes('..')) return false;
  const shortId = shortIdOf(songId);
  return blobPath.endsWith(`_${shortId}.m4a`) || blobPath.endsWith(`_${shortId}.opus`);
}

export async function playSong(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const caller = await getCaller(request);
  if (!caller) return err(401, 'not authenticated');
  if (!callerHasRole(caller, READ_ROLES)) return err(403, 'forbidden');

  const id = request.params.id;
  if (!id) return err(400, 'id is required');
  const libraryId = callerLibraryId(caller);
  const log = (outcome: string) =>
    context.log(`GET /api/songs/${id}/play ownerOid=${caller.ownerOid} libraryId=${libraryId} -> ${outcome}`);

  const song = await (await getSongsRepository()).get(libraryId, id);
  if (!song || song.state === 'deactivated') {
    log('not found');
    return err(404, 'not found');
  }
  if (song.state !== 'ready') {
    log(`not ready (${song.state})`);
    return err(409, 'song is not ready to play');
  }
  if (!song.blobPath || !isOwnFinishedBlob(song.blobPath, song.id)) {
    log('bad blobPath');
    return err(409, 'song audio is unavailable');
  }

  const signed = await signFinished(song.blobPath);
  if (!signed) {
    log('finished blob missing');
    return err(409, 'song audio is unavailable');
  }

  const body: PlaybackSource = {
    kind: 'signed-url',
    url: signed.url,
    expiresAt: signed.expiresAt,
    cacheKey: `${song.id}:${signed.etag}`,
    contentType: signed.contentType,
  };
  log('signed');
  // The link is per-request and short-lived: never let a proxy or the browser HTTP cache keep it.
  return { status: 200, jsonBody: body, headers: { 'Cache-Control': 'no-store' } };
}

app.http('songs-play', { methods: ['GET'], authLevel: 'anonymous', route: 'songs/{id}/play', handler: playSong });
