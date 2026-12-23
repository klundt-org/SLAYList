// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 8.1 — short-lived, read-only links to finished audio (D52).
 *
 * The API signs a **service SAS for one blob** in the `finished` container: read-only, HTTPS-only,
 * valid for `PLAYBACK_LINK_TTL_MIN` minutes. It's signed with the account key from the connection
 * string (D25: SWA managed functions have no Managed Identity, so a user-delegation SAS isn't
 * available). The link is only ever issued to an authenticated, role-checked caller for a `ready`
 * song in their own library (see `functions/play.ts`), so it stays inside the D22 gate: the SAS
 * is the credential, scoped to one file and about an hour.
 *
 * Never log the URL (it is bearer-like) or the blob name (it embeds the title slug, D32).
 */

import { BlobSASPermissions, BlobServiceClient, SASProtocol, type ContainerClient } from '@azure/storage-blob';
import { storageConnectionString } from '../storage.js';

const CONTAINER = 'finished';

/** How long a playback link works. Long enough to finish a paused song; short enough to not matter if it leaks. */
export const PLAYBACK_LINK_TTL_MIN = 60;
/** Clock-skew allowance on the link's start time. */
const SKEW_MIN = 5;

export interface SignedFinished {
  url: string;
  expiresAt: string;
  etag: string;
  contentType: string;
}

let cached: ContainerClient | null = null;

function container(): ContainerClient {
  if (cached) return cached;
  cached = BlobServiceClient.fromConnectionString(storageConnectionString()).getContainerClient(CONTAINER);
  return cached;
}

/** Test-only: reset the cached container client. */
export function _resetFinishedCache(): void {
  cached = null;
}

/**
 * Delete one finished (playable) copy (Sprint 10.1, admin "delete forever"). Returns false if it was
 * already gone. This module only ever opens the `finished` container, so it cannot reach the
 * originals in `raw-uploads`, which are never deleted (D28). The finished copy is derivative and
 * blob soft-delete keeps it recoverable for its retention window.
 */
export async function deleteFinished(blobName: string): Promise<boolean> {
  const res = await container().getBlobClient(blobName).deleteIfExists();
  return res.succeeded;
}

/** Sign a read link for one finished blob, or null if the blob doesn't exist. */
export async function signFinished(blobName: string, now: Date = new Date()): Promise<SignedFinished | null> {
  const blob = container().getBlobClient(blobName);
  let props;
  try {
    props = await blob.getProperties();
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
  const expiresOn = new Date(now.getTime() + PLAYBACK_LINK_TTL_MIN * 60_000);
  const url = await blob.generateSasUrl({
    permissions: BlobSASPermissions.parse('r'),
    startsOn: new Date(now.getTime() - SKEW_MIN * 60_000),
    expiresOn,
    // Local Azurite is plain http; every real account is https-only.
    protocol: blob.url.startsWith('https:') ? SASProtocol.Https : SASProtocol.HttpsAndHttp,
  });
  return {
    url,
    expiresAt: expiresOn.toISOString(),
    etag: (props.etag ?? '').replace(/"/g, ''),
    contentType: props.contentType ?? 'audio/mp4',
  };
}
