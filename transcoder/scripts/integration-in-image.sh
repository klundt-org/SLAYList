#!/usr/bin/env bash
# Copyright (c) 2026 Ray Klundt
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Run the transcoder INTEGRATION suite (D51) inside a built transcoder image, so the tests exercise
# the exact ffmpeg/ffprobe we ship. The image itself holds no test tooling: the checkout (with its
# installed node_modules) is mounted at the SAME absolute path, so pnpm's relative symlinks resolve,
# and run as the caller's uid so Vitest can write its cache into the mounted tree.
#
# Usage: transcoder/scripts/integration-in-image.sh <image-ref>
# Prereqs: `pnpm install` done in the repo; the image built (see transcoder/Dockerfile).
set -euo pipefail

IMAGE="${1:?usage: integration-in-image.sh <image-ref>}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e REQUIRE_FFMPEG=1 \
  -v "$REPO:$REPO" \
  -w "$REPO/transcoder" \
  "$IMAGE" \
  node "$REPO/node_modules/vitest/vitest.mjs" run --config vitest.integration.config.ts
