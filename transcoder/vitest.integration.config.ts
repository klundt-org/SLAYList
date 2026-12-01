// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';

// INTEGRATION tier (D51): `pnpm --filter @slaylist/transcoder test:integration`. Only
// `*.int.test.ts` — real ffmpeg/ffprobe, no cloud. In CI it runs inside the built image
// (scripts/integration-in-image.sh). Longer timeouts: these spawn real processes.
export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['src/**/*.int.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
