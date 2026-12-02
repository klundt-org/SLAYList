// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { FfmpegError, type Encoder } from './ffmpeg.js';
import { handleMessage, parseJobMessage, runConsumer, type ConsumerDeps, type QueueMessage } from './consumer.js';
import { createTelemetry } from './telemetry.js';
import type { RecordPatch, TranscodeStorage } from './transcode.js';

// D32 canary: the blob name embeds a "kid's name" in its title slug.
const RAW = 'kidnames-rainbow-song_20261202-101500_abc123.mp3';
const SONG_ID = 'song_abc123';
const LIB = 'slaylist-home';

/** The exact shape Event Grid delivers (D5 Sprint 7.1 note): base64 Event Grid-schema JSON. */
function eventGridMessage(blob = RAW, over: Record<string, unknown> = {}): string {
  const ev = {
    id: 'e1',
    eventType: 'Microsoft.Storage.BlobCreated',
    subject: `/blobServices/default/containers/raw-uploads/blobs/${blob}`,
    data: { api: 'PutBlob', url: `https://acct.blob.core.windows.net/raw-uploads/${encodeURIComponent(blob)}` },
    ...over,
  };
  return Buffer.from(JSON.stringify(ev)).toString('base64');
}

function msg(dequeueCount: number, messageText = eventGridMessage()): QueueMessage {
  return { messageId: 'm1', popReceipt: 'p1', dequeueCount, messageText };
}

function setup(opts: { downloadError?: Error; encodeError?: Error; state?: string; rawInfo?: unknown } = {}) {
  const updates: RecordPatch[] = [];
  const lines: string[] = [];
  const storage: TranscodeStorage = {
    getRawInfo: vi.fn(async () => (opts.rawInfo === undefined ? { songId: SONG_ID, libraryId: LIB } : (opts.rawInfo as never))),
    downloadRaw: vi.fn(async () => {
      if (opts.downloadError) throw opts.downloadError;
    }),
    uploadFinished: vi.fn(async () => undefined),
    getRecord: vi.fn(async () => ({ state: (opts.state ?? 'processing') as 'processing', etag: 'e' })),
    updateRecord: vi.fn(async (_l: string, _s: string, p: RecordPatch) => {
      updates.push(p);
      return 'ok' as const;
    }),
  };
  const encoder: Encoder = {
    encode: vi.fn(async () => {
      if (opts.encodeError) throw opts.encodeError;
    }),
    probeDurationSec: vi.fn(async () => 120),
    version: vi.fn(async () => 'ffmpeg test'),
  };
  const queue = { receive: vi.fn(), delete: vi.fn(async () => undefined) };
  const poison = { send: vi.fn(async () => undefined) };
  const deps: ConsumerDeps = {
    storage,
    encoder,
    fs: {
      makeWorkDir: async (id) => `/tmp/slay-${id}`,
      removeWorkDir: async () => undefined,
      sizeOf: async () => 1000,
    },
    telemetry: createTelemetry({ roleName: 't', logLine: (l) => lines.push(l) }),
    timeoutMs: 60_000,
    queue,
    poison,
    maxAttempts: 5,
  };
  const events = () => lines.map((l) => JSON.parse(l) as { event: string; [k: string]: unknown });
  return { deps, updates, lines, queue, poison, events, storage };
}

const e503 = () => Object.assign(new Error('busy'), { statusCode: 503, code: 'ServerBusy' });

describe('parseJobMessage — the Event Grid contract', () => {
  it('decodes base64 Event Grid JSON to the raw blob name', () => {
    expect(parseJobMessage(eventGridMessage())).toEqual({ ok: true, rawBlobName: RAW });
  });
  it('accepts plain JSON and an array-wrapped event too', () => {
    const plain = Buffer.from(eventGridMessage(), 'base64').toString();
    expect(parseJobMessage(plain)).toEqual({ ok: true, rawBlobName: RAW });
    expect(parseJobMessage(`[${plain}]`)).toEqual({ ok: true, rawBlobName: RAW });
  });
  it('percent-decodes the blob name', () => {
    expect(parseJobMessage(eventGridMessage('a b_20261202-101500_abc123.mp3'))).toMatchObject({
      rawBlobName: 'a b_20261202-101500_abc123.mp3',
    });
  });
  it.each([
    ['garbage', '%%%not-base64-json', 'message:unparseable'],
    ['wrong event type', eventGridMessage(RAW, { eventType: 'Microsoft.Storage.BlobDeleted' }), 'message:not-blob-created'],
    ['no url', eventGridMessage(RAW, { data: {} }), 'message:no-url'],
    [
      'another container',
      eventGridMessage(RAW, { data: { url: 'https://acct.blob.core.windows.net/finished/x.m4a' } }),
      'message:not-raw-uploads',
    ],
    [
      'nested path',
      eventGridMessage(RAW, { data: { url: 'https://acct.blob.core.windows.net/raw-uploads/a/b.mp3' } }),
      'message:not-raw-uploads',
    ],
  ])('rejects %s', (_n, text, reason) => {
    expect(parseJobMessage(text)).toEqual({ ok: false, reason });
  });
});

describe('handleMessage — retry + dead-letter (D6)', () => {
  it('success: transcodes and deletes the message', async () => {
    const t = setup();
    expect(await handleMessage(msg(1), t.deps)).toBe('deleted');
    expect(t.updates[0]).toMatchObject({ state: 'ready' });
    expect(t.queue.delete).toHaveBeenCalledWith('m1', 'p1');
    expect(t.poison.send).not.toHaveBeenCalled();
  });

  it('permanent failure (bad input): record failed, message deleted, NOT poisoned', async () => {
    const t = setup({ encodeError: new FfmpegError('ffmpeg-exit-1', 'x') });
    expect(await handleMessage(msg(1), t.deps)).toBe('deleted');
    expect(t.updates).toEqual([{ state: 'failed' }]);
    expect(t.poison.send).not.toHaveBeenCalled();
  });

  it('transient failure with attempts left: message left for redelivery, record untouched', async () => {
    const t = setup({ downloadError: e503() });
    expect(await handleMessage(msg(2), t.deps)).toBe('retry');
    expect(t.queue.delete).not.toHaveBeenCalled();
    expect(t.updates).toEqual([]);
  });

  it('transient failure on the LAST attempt: record failed, message to poison queue', async () => {
    const t = setup({ downloadError: e503() });
    expect(await handleMessage(msg(5), t.deps)).toBe('dead-lettered');
    expect(t.updates).toEqual([{ state: 'failed' }]);
    expect(t.poison.send).toHaveBeenCalledWith(msg(5).messageText);
    expect(t.queue.delete).toHaveBeenCalledTimes(1);
    const dl = t.events().find((e) => e.event === 'TranscodeDeadLettered')!;
    expect(dl).toMatchObject({ songId: SONG_ID, reason: 'max-attempts:download:503:ServerBusy', attempt: 5 });
  });

  it('dequeueCount above max (crashed mid-job): dead-letters WITHOUT running, flips processing -> failed', async () => {
    const t = setup();
    expect(await handleMessage(msg(6), t.deps)).toBe('dead-lettered');
    expect(t.deps.encoder.encode).not.toHaveBeenCalled();
    expect(t.updates).toEqual([{ state: 'failed' }]);
    expect(t.poison.send).toHaveBeenCalledTimes(1);
  });

  it('dequeueCount above max on an already-ready song: dead-letters, leaves the record alone', async () => {
    const t = setup({ state: 'ready' });
    expect(await handleMessage(msg(6), t.deps)).toBe('dead-lettered');
    expect(t.updates).toEqual([]);
  });

  it('unparseable message: poisoned immediately, never run', async () => {
    const t = setup();
    expect(await handleMessage(msg(1, 'nope'), t.deps)).toBe('dead-lettered');
    expect(t.storage.getRawInfo).not.toHaveBeenCalled();
    expect(t.events().find((e) => e.event === 'TranscodeDeadLettered')).toMatchObject({ reason: 'message:unparseable' });
  });

  it('a non-audio test artifact (_test-*.txt) is a clean skip and the message is deleted', async () => {
    const t = setup();
    expect(await handleMessage(msg(1, eventGridMessage('_test-event-trigger-20261202-004135.txt')), t.deps)).toBe('deleted');
    expect(t.storage.getRawInfo).not.toHaveBeenCalled();
  });

  it('D32: nothing emitted on any path contains the blob name / title slug', async () => {
    for (const o of [{}, { encodeError: new FfmpegError('ffmpeg-exit-1', 'x') }, { downloadError: e503() }]) {
      for (const n of [1, 5, 6]) {
        const t = setup(o);
        await handleMessage(msg(n), t.deps);
        expect(t.lines.join('\n')).not.toContain('kidname');
      }
    }
  });
});

describe('runConsumer — the poll loop', () => {
  it('handles messages, backs off when idle, and stops on signal', async () => {
    const t = setup();
    const sleeps: number[] = [];
    let polls = 0;
    t.queue.receive.mockImplementation(async () => (++polls === 1 ? msg(1) : null));
    await runConsumer(t.deps, {
      visibilityTimeoutSec: 900,
      idleMinMs: 2,
      idleMaxMs: 8,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      shouldStop: () => polls >= 5,
    });
    expect(t.queue.receive).toHaveBeenCalledWith(900);
    expect(t.queue.delete).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([2, 4, 8, 8]); // doubling back-off, capped
  });

  it('a receive failure is reported and backed off, never fatal', async () => {
    const t = setup();
    let polls = 0;
    t.queue.receive.mockImplementation(async () => {
      polls++;
      throw e503();
    });
    await runConsumer(t.deps, {
      visibilityTimeoutSec: 900,
      idleMinMs: 1,
      idleMaxMs: 1,
      sleep: async () => undefined,
      shouldStop: () => polls >= 2,
    });
    expect(t.events().filter((e) => e.event === 'TranscodeFailed')[0]).toMatchObject({ reason: 'queue-receive:503:ServerBusy' });
  });
});
