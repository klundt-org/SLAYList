// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 7.2 — the queue consumer (D5/D6): Event Grid BlobCreated message -> `runTranscode`.
 *
 * MESSAGE CONTRACT (D5 Sprint 7.1 note): the body is a base64-encoded Event Grid-schema event;
 * `data.url` is `https://<account>.blob.core.windows.net/raw-uploads/<blob name>`.
 *
 * RETRY + DEAD-LETTER (D6 — app logic; Storage Queues have no native DLQ):
 *   - `ready` / `skipped` / `failed` (permanent, record already flipped)  -> delete the message.
 *   - `retry` (transient, attempts left)  -> leave it; it reappears after the visibility timeout and
 *     the queue's dequeueCount is the attempt number.
 *   - the LAST allowed attempt runs with `retryable: false`, so a still-transient failure flips the
 *     record `failed`; the message then goes to the poison queue (`max-attempts`).
 *   - dequeueCount ABOVE the max (the process died mid-job repeatedly, so no outcome was ever
 *     recorded) -> dead-letter without running: poison queue + flip the record `failed` if it is
 *     still `processing`.
 *   - an unusable message (not base64/JSON, not BlobCreated, not under raw-uploads/) -> poison now.
 * Every dead-letter emits `TranscodeDeadLettered` (songId + reason + attempt — never the blob
 * name: it embeds the title slug, D32).
 */

import { errorCode } from './errors.js';
import type { Telemetry } from './telemetry.js';
import { runTranscode, type TranscodeDeps, type TranscodeResult, type TranscodeStorage } from './transcode.js';

export interface QueueMessage {
  messageId: string;
  popReceipt: string;
  dequeueCount: number;
  messageText: string;
}

/** The work queue as the consumer sees it (Azure implementation: queue.ts). */
export interface WorkQueue {
  receive(visibilityTimeoutSec: number): Promise<QueueMessage | null>;
  delete(messageId: string, popReceipt: string): Promise<void>;
}

/** The poison (dead-letter) queue — send only. */
export interface PoisonQueue {
  send(messageText: string): Promise<void>;
}

export interface ConsumerDeps extends TranscodeDeps {
  queue: WorkQueue;
  poison: PoisonQueue;
  /** Attempts before dead-lettering (D6). */
  maxAttempts: number;
}

export type ParsedJob = { ok: true; rawBlobName: string } | { ok: false; reason: string };

const RAW_PATH = '/raw-uploads/';

/** Decode an Event Grid BlobCreated queue message into the raw blob name. Pure. */
export function parseJobMessage(messageText: string): ParsedJob {
  let event: unknown;
  try {
    const text = /^\s*[[{]/.test(messageText)
      ? messageText
      : Buffer.from(messageText, 'base64').toString('utf8');
    event = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'message:unparseable' };
  }
  const ev = (Array.isArray(event) ? event[0] : event) as
    | { eventType?: unknown; data?: { url?: unknown } }
    | undefined;
  if (ev?.eventType !== 'Microsoft.Storage.BlobCreated') return { ok: false, reason: 'message:not-blob-created' };
  const url = ev.data?.url;
  if (typeof url !== 'string') return { ok: false, reason: 'message:no-url' };
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return { ok: false, reason: 'message:bad-url' };
  }
  if (!path.startsWith(RAW_PATH)) return { ok: false, reason: 'message:not-raw-uploads' };
  let name: string;
  try {
    name = decodeURIComponent(path.slice(RAW_PATH.length));
  } catch {
    return { ok: false, reason: 'message:bad-url' };
  }
  // Flat D8 names only; runTranscode's own guard re-validates (extension, `..`, charset).
  if (!name || name.includes('/')) return { ok: false, reason: 'message:not-raw-uploads' };
  return { ok: true, rawBlobName: name };
}

/** Best-effort: flip a still-`processing` record to `failed` for a dead-lettered job. */
async function failIfProcessing(
  storage: TranscodeStorage,
  rawBlobName: string,
): Promise<{ songId?: string; libraryId?: string; note?: string }> {
  try {
    const info = await storage.getRawInfo(rawBlobName);
    const songId = info?.songId;
    const libraryId = info?.libraryId;
    if (!songId || !libraryId) return { songId, libraryId, note: 'no-record-keys' };
    const rec = await storage.getRecord(libraryId, songId);
    if (!rec || rec.state !== 'processing') return { songId, libraryId };
    const r = await storage.updateRecord(libraryId, songId, { state: 'failed' }, rec.etag);
    return { songId, libraryId, note: r === 'conflict' ? 'failed-flip:conflict' : undefined };
  } catch (err) {
    return { note: `failed-flip:${errorCode(err)}` };
  }
}

export type MessageOutcome = 'deleted' | 'retry' | 'dead-lettered';

/** Handle ONE received message end to end. Never throws for a job failure. */
export async function handleMessage(msg: QueueMessage, deps: ConsumerDeps): Promise<MessageOutcome> {
  const { queue, poison, telemetry, maxAttempts } = deps;
  const attempt = msg.dequeueCount;

  const deadLetter = async (reason: string, songId?: string, libraryId?: string): Promise<MessageOutcome> => {
    await poison.send(msg.messageText);
    await queue.delete(msg.messageId, msg.popReceipt);
    await telemetry.event('TranscodeDeadLettered', { songId, libraryId, reason, mode: 'queue' }, { attempt });
    return 'dead-lettered';
  };

  const parsed = parseJobMessage(msg.messageText);
  if (!parsed.ok) return deadLetter(parsed.reason);

  if (attempt > maxAttempts) {
    const f = await failIfProcessing(deps.storage, parsed.rawBlobName);
    return deadLetter(f.note ? `max-attempts;${f.note}` : 'max-attempts', f.songId, f.libraryId);
  }

  const result: TranscodeResult = await runTranscode(
    { rawBlobName: parsed.rawBlobName, mode: 'queue', retryable: attempt < maxAttempts },
    deps,
  );

  if (result.outcome === 'retry') return 'retry';
  // The last attempt's transient failure (or a raw-/record-read error) ends here: the record is
  // already `failed` (or was never identifiable) — park the message for inspection.
  if (attempt >= maxAttempts && (result.outcome === 'failed' || result.outcome === 'error')) {
    return deadLetter(`max-attempts:${result.reason}`, result.songId, result.libraryId);
  }
  await queue.delete(msg.messageId, msg.popReceipt);
  return 'deleted';
}

export interface LoopOptions {
  visibilityTimeoutSec: number;
  /** Idle back-off between empty polls: starts at min, doubles to max. */
  idleMinMs: number;
  idleMaxMs: number;
  sleep: (ms: number) => Promise<void>;
  shouldStop: () => boolean;
}

/**
 * Poll -> handle -> repeat until `shouldStop()`. KEDA scales the app to zero once the queue has
 * been empty for the cooldown, which SIGTERMs this loop (D4). A queue-level failure (receive /
 * delete / poison send) is reported and backed off, never fatal — the message just reappears.
 */
export async function runConsumer(deps: ConsumerDeps, opts: LoopOptions): Promise<void> {
  let idle = opts.idleMinMs;
  while (!opts.shouldStop()) {
    let msg: QueueMessage | null;
    try {
      msg = await deps.queue.receive(opts.visibilityTimeoutSec);
    } catch (err) {
      await deps.telemetry.event('TranscodeFailed', { reason: `queue-receive:${errorCode(err)}`, mode: 'queue' });
      await opts.sleep(opts.idleMaxMs);
      continue;
    }
    if (!msg) {
      await opts.sleep(idle);
      idle = Math.min(idle * 2, opts.idleMaxMs);
      continue;
    }
    idle = opts.idleMinMs;
    try {
      await handleMessage(msg, deps);
    } catch (err) {
      // Poison send / delete failed: the message stays and is redelivered (dequeueCount grows).
      await deps.telemetry.event('TranscodeFailed', { reason: `queue-handle:${errorCode(err)}`, mode: 'queue' });
    }
  }
}
