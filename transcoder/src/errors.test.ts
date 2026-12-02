// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { isTransientReason } from './errors.js';

describe('isTransientReason (Sprint 7.2)', () => {
  it.each([
    'download:503:ServerBusy',
    'upload:500',
    'record-write:429',
    'download:408',
    'raw-read:error', // no status — network reset / MI token hiccup
    'download:ECONNRESET',
    'download:403:AuthorizationPermissionMismatch', // bounded by max attempts
    'workdir:ENOSPC',
    'unexpected:error',
  ])('%s is transient (retry)', (r) => expect(isTransientReason(r)).toBe(true));

  it.each([
    'encode:ffmpeg-exit-1',
    'encode:ffmpeg-timeout',
    'probe:ffprobe-exit-1',
    'probe:ffmpeg-no-duration',
    'download:404:BlobNotFound',
    'record-write:400:InvalidInput',
    'encode:ffmpeg-exit-1;failed-flip:503',
  ])('%s is permanent (fail now)', (r) => expect(isTransientReason(r)).toBe(false));
});
