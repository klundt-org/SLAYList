// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/// <reference types="vitest" />
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Sprint 6.5: a repo-local ffmpeg (scripts/install-ffmpeg-local.ps1 -> <repo>/.tools/ffmpeg/bin,
// gitignored) goes on PATH for THIS test run only, so a dev machine needs no global ffmpeg. Absent
// (CI, the image, Linux/macOS), PATH is untouched and the system/image ffmpeg is used.
const localFfmpeg = fileURLToPath(new URL('../.tools/ffmpeg/bin', import.meta.url));
if (existsSync(localFfmpeg)) {
  process.env.PATH = `${localFfmpeg}${delimiter}${process.env.PATH ?? ''}`;
}

// INTEGRATION tier (D51): `pnpm --filter @slaylist/transcoder test:integration`. Only
// `*.int.test.ts` — real ffmpeg/ffprobe, no cloud. In CI it runs inside the built image
// (scripts/integration-in-image.sh). Longer timeouts: these spawn real processes.
export default defineConfig({
  // The in-image run mounts the checkout READ-ONLY as the image's non-root `node` user (6.5), so
  // Vite/Vitest caches must live outside the tree.
  cacheDir: join(tmpdir(), 'slaylist-vitest-int'),
  test: {
    environment: 'node',
    globals: false,
    include: ['src/**/*.int.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
