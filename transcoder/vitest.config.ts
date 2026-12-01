// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';

// UNIT tier (D51): `pnpm test`. Scoped to `src` so Vitest 4 never discovers anything under `dist`
// (same reason as api/). Integration tests (`*.int.test.ts`, real ffmpeg) are EXCLUDED here — they
// have their own config (vitest.integration.config.ts) and script (`test:integration`).
export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.int.test.ts'],
  },
});
