#!/usr/bin/env bash
# Copyright (c) 2026 Ray Klundt
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Run the transcoder INTEGRATION suite (D51) inside a built transcoder image, so the tests exercise
# the exact ffmpeg/ffprobe we ship. The image itself holds no test tooling: the checkout (with its
# installed node_modules) is mounted READ-ONLY at the SAME absolute path, so pnpm's relative symlinks
# resolve. Since Sprint 6.5 it runs as the image's own non-root `node` user (the production user), not
# the host uid; the read-only mount proves the suite never writes into the checkout (Vitest's cache
# goes to /tmp via vitest.integration.config.ts, and `--configLoader runner` avoids Vite writing a
# bundled-config temp file next to the config).
#
# Usage: transcoder/scripts/integration-in-image.sh <image-ref>
# Prereqs: `pnpm install` done in the repo; the image built (see transcoder/Dockerfile).
set -euo pipefail

IMAGE="${1:?usage: integration-in-image.sh <image-ref>}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

docker run --rm \
  --user node \
  -e REQUIRE_FFMPEG=1 \
  -v "$REPO:$REPO:ro" \
  -w "$REPO/transcoder" \
  "$IMAGE" \
  node "$REPO/node_modules/vitest/vitest.mjs" run --config vitest.integration.config.ts --configLoader runner
