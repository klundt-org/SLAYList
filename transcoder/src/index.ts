// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Transcoder entry point.
 *
 * Sprint 7.2: a QUEUE CONSUMER (D5/D6). The Container App's azure-queue scale rule (KEDA) starts a
 * replica when `transcode-jobs` has messages (wake from zero, D4); this process polls the queue,
 * transcodes each Event Grid BlobCreated job via `runTranscode`, retries transient failures by
 * leaving the message for redelivery, and dead-letters to the poison queue after max attempts
 * (consumer.ts). Once the queue has been empty for the cooldown, KEDA scales to zero and SIGTERMs
 * this process.
 *
 * Epic 6's manual one-shot trigger (`TRANSCODE_ONESHOT_BLOB`, D50) is RETIRED: re-driving a song is
 * now "put a BlobCreated message on the queue" (docs/DEVELOPER_GUIDE.md runbook).
 *
 * Env (all non-secret except the App Insights connection string, which arrives via a Container
 * App secretRef — never in the image or the repo):
 *   STORAGE_ACCOUNT_NAME                   storage account (MI auth, D25) — required
 *   TRANSCODE_QUEUE_NAME                   work queue (default transcode-jobs)
 *   TRANSCODE_POISON_QUEUE_NAME            dead-letter queue (default transcode-jobs-poison)
 *   TRANSCODE_MAX_ATTEMPTS                 attempts before dead-lettering (default 5, D6)
 *   APPLICATIONINSIGHTS_CONNECTION_STRING  App Insights sink (D24) — optional (console-only without)
 *   TRANSCODE_TIMEOUT_MS                   ffmpeg ceiling (default 10 min)
 *   CONTAINER_APP_REVISION                 Azure-injected; telemetry only
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEncoder } from './ffmpeg.js';
import { runConsumer } from './consumer.js';
import { createQueues } from './queue.js';
import { createStorage } from './storage.js';
import { createTelemetry } from './telemetry.js';
import type { WorkFs } from './transcode.js';

const env = process.env;
const revision = env.CONTAINER_APP_REVISION;
const telemetry = createTelemetry({
  connectionString: env.APPLICATIONINSIGHTS_CONNECTION_STRING,
  roleName: 'slaylist-transcoder',
  roleInstance: revision,
});
const encoder = createEncoder();

const workFs: WorkFs = {
  // Directory name carries only the songId (D32) — never the title-slug blob name.
  makeWorkDir: (songId) => mkdtemp(join(tmpdir(), `slay-${songId}-`)),
  removeWorkDir: (dir) => rm(dir, { recursive: true, force: true }),
  sizeOf: async (path) => (await stat(path)).size,
};

let stopping = false;
process.once('SIGTERM', () => {
  stopping = true;
});
process.once('SIGINT', () => {
  stopping = true;
});

function idleUntilStopped(): void {
  // Misconfigured (no storage account): stay up without work so the failure is visible in App
  // Insights rather than a crash loop; exit cleanly when the platform stops the replica.
  const timer = setInterval(() => {
    if (stopping) {
      clearInterval(timer);
      process.exit(0);
    }
  }, 1000);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function positiveInt(v: string | undefined, fallback: number): number {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function main(): Promise<void> {
  await telemetry.event('TranscoderStarted', { revision, mode: 'queue', ffmpegVersion: await encoder.version() });

  const accountName = env.STORAGE_ACCOUNT_NAME?.trim();
  if (!accountName) {
    await telemetry.event('TranscodeFailed', { reason: 'config:missing-storage-account', mode: 'queue' });
    idleUntilStopped();
    return;
  }
  const timeoutMs = positiveInt(env.TRANSCODE_TIMEOUT_MS, 10 * 60_000);
  const { queue, poison } = createQueues({
    accountName,
    workQueueName: env.TRANSCODE_QUEUE_NAME?.trim() || 'transcode-jobs',
    poisonQueueName: env.TRANSCODE_POISON_QUEUE_NAME?.trim() || 'transcode-jobs-poison',
  });

  await runConsumer(
    {
      storage: createStorage({ accountName }),
      encoder,
      fs: workFs,
      telemetry,
      timeoutMs,
      queue,
      poison,
      maxAttempts: positiveInt(env.TRANSCODE_MAX_ATTEMPTS, 5),
    },
    {
      // Invisible for the whole job: ffmpeg ceiling + 5 min for download/upload/record writes.
      visibilityTimeoutSec: Math.ceil(timeoutMs / 1000) + 300,
      idleMinMs: 2_000,
      idleMaxMs: 30_000,
      sleep,
      shouldStop: () => stopping,
    },
  );
  process.exit(0);
}

main().catch(async () => {
  // Last-resort guard: report a code only (an arbitrary error message could carry a URL / name).
  await telemetry.event('TranscodeFailed', { reason: 'unexpected:main', mode: 'queue' });
  process.exit(1);
});
