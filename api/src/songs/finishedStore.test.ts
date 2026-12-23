// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobClient } from '@azure/storage-blob';
import { _resetFinishedCache, deleteFinished, PLAYBACK_LINK_TTL_MIN, signFinished } from './finishedStore.js';

// A syntactically valid, fake account key: SAS signing is a local HMAC, so no network is touched.
const FAKE_CONN =
  'DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=' +
  Buffer.from('not-a-real-key-not-a-real-key-00').toString('base64') +
  ';EndpointSuffix=core.windows.net';

beforeEach(() => {
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', FAKE_CONN);
  _resetFinishedCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('signFinished (Sprint 8.1, D52)', () => {
  it('signs a read-only, https-only, one-blob link in the finished container that expires in the TTL', async () => {
    vi.spyOn(BlobClient.prototype, 'getProperties').mockResolvedValue({ etag: '"0x8DE"', contentType: 'audio/mp4' } as never);
    const now = new Date('2026-12-02T00:00:00Z');
    const s = (await signFinished('a_20261202-000000_abc123.m4a', now))!;
    const u = new URL(s.url);
    expect(u.host).toBe('acct.blob.core.windows.net');
    expect(u.pathname).toBe('/finished/a_20261202-000000_abc123.m4a');
    expect(u.searchParams.get('sp')).toBe('r');
    expect(u.searchParams.get('spr')).toBe('https');
    expect(u.searchParams.get('sr')).toBe('b');
    expect(new Date(u.searchParams.get('se')!).getTime()).toBe(now.getTime() + PLAYBACK_LINK_TTL_MIN * 60_000);
    expect(s.expiresAt).toBe('2026-12-02T01:00:00.000Z');
    expect(s.etag).toBe('0x8DE');
  });

  it('returns null when the finished blob does not exist', async () => {
    vi.spyOn(BlobClient.prototype, 'getProperties').mockRejectedValue(Object.assign(new Error('nf'), { statusCode: 404 }));
    expect(await signFinished('a_20261202-000000_abc123.m4a')).toBeNull();
  });

  it('rethrows other storage errors', async () => {
    vi.spyOn(BlobClient.prototype, 'getProperties').mockRejectedValue(Object.assign(new Error('x'), { statusCode: 503 }));
    await expect(signFinished('a_20261202-000000_abc123.m4a')).rejects.toThrow();
  });
});

describe('deleteFinished (Sprint 10.1)', () => {
  it('deletes only from the finished container, never raw-uploads (D28)', async () => {
    const urls: string[] = [];
    vi.spyOn(BlobClient.prototype, 'deleteIfExists').mockImplementation(async function (this: BlobClient) {
      urls.push(this.url);
      return { succeeded: true } as never;
    });
    expect(await deleteFinished('a_20261202-000000_abc123.m4a')).toBe(true);
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]!).pathname).toBe('/finished/a_20261202-000000_abc123.m4a');
  });

  it('returns false when the copy was already gone', async () => {
    vi.spyOn(BlobClient.prototype, 'deleteIfExists').mockResolvedValue({ succeeded: false } as never);
    expect(await deleteFinished('gone.m4a')).toBe(false);
  });
});
