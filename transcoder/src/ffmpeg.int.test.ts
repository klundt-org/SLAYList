// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * INTEGRATION tier (Sprint 6.4, D51): the transcoder against REAL ffmpeg/ffprobe — no fakes for
 * the encoder. The unit tests (`*.test.ts`) prove the logic with a fake encoder; this suite proves
 * that the actual ffmpeg in our image behaves the way that logic assumes:
 *   - a valid input becomes AAC-in-.m4a at ~160 kbps, faststart, with source tags stripped (D9/D32)
 *   - a corrupt input makes ffmpeg exit non-zero -> FfmpegError, with stderr sanitized
 *   - a corrupt input whose ID3 tag carries "title" text never leaks that text into telemetry (D32)
 *   - the timeout really kills ffmpeg
 *
 * Runs via `pnpm --filter @slaylist/transcoder test:integration` (never `pnpm test`). In CI it runs
 * INSIDE the built image (scripts/integration-in-image.sh) so it exercises the exact ffmpeg we
 * ship. Without ffmpeg on PATH the suite SKIPS loudly — unless REQUIRE_FFMPEG=1 (set in CI), where a
 * missing ffmpeg is a failure, so CI can never go green by silently skipping.
 */

import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FfmpegError, createEncoder, runProcess } from './ffmpeg.js';
import { createTelemetry } from './telemetry.js';
import { runTranscode, type TranscodeStorage, type WorkFs } from './transcode.js';

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-hide_banner', '-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const available = hasFfmpeg();
if (!available) {
  if (process.env.REQUIRE_FFMPEG === '1') {
    throw new Error('REQUIRE_FFMPEG=1 but ffmpeg/ffprobe are not on PATH — refusing to skip the integration suite.');
  }
  console.warn('[integration] ffmpeg/ffprobe not on PATH — SKIPPING the real-ffmpeg suite (run it in the image: see docs/DEVELOPER_GUIDE.md "Testing").');
}

/** Stand-in for a kid's name inside a file's tags. Must never reach telemetry or the output file. */
const TAG_TEXT = 'ZzTagCanaryQx';
const SONG_ID = 'int-song-001';

let dir: string;
const encoder = createEncoder();

async function ffmpegGen(args: string[]): Promise<void> {
  const r = await runProcess('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], 60_000);
  if (r.exitCode !== 0) throw new Error(`fixture generation failed: ${r.stderr}`);
}

/** An ID3v2.3 tag (TIT2 = TAG_TEXT) followed by non-audio bytes: looks like an MP3, isn't one. */
function taggedCorruptMp3(): Buffer {
  const text = Buffer.from(TAG_TEXT, 'latin1');
  const frameBody = Buffer.concat([Buffer.from([0x00]), text]); // encoding byte 0 = ISO-8859-1
  const frameHeader = Buffer.alloc(10);
  frameHeader.write('TIT2', 0, 'latin1');
  frameHeader.writeUInt32BE(frameBody.length, 4); // v2.3 frame sizes are plain big-endian
  const frames = Buffer.concat([frameHeader, frameBody]);
  const size = frames.length; // tag size is syncsafe (7 bits per byte)
  const header = Buffer.from([
    0x49, 0x44, 0x33, 0x03, 0x00, 0x00,
    (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f,
  ]);
  const junk = Buffer.from('this is not audio data '.repeat(2000), 'latin1');
  return Buffer.concat([header, frames, junk]);
}

beforeAll(async () => {
  if (!available) return;
  dir = await mkdtemp(join(tmpdir(), 'slay-int-'));
  // Valid input: 3 s of stereo pink noise (noise, not a sine, so the encoder actually spends its
  // bitrate) with a title tag that must be stripped from the output.
  await ffmpegGen([
    '-f', 'lavfi', '-i', 'anoisesrc=d=3:c=pink:a=0.3',
    '-ac', '2', '-ar', '44100',
    '-metadata', `title=${TAG_TEXT}`,
    join(dir, 'valid.wav'),
  ]);
  await writeFile(join(dir, 'text.mp3'), 'this is not audio - slaylist integration test\n'.repeat(400), 'ascii');
  await writeFile(join(dir, 'tagged-corrupt.mp3'), taggedCorruptMp3());
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe.skipIf(!available)('real ffmpeg — encoder', () => {
  it('valid input -> AAC in .m4a at ~160 kbps, faststart, tags stripped', async () => {
    const out = join(dir, `${SONG_ID}.m4a`);
    await encoder.encode(join(dir, 'valid.wav'), out, { timeoutMs: 60_000, workDir: dir });

    const probe = await runProcess(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type,bit_rate:format=format_name:format_tags', '-of', 'json', out],
      30_000,
    );
    expect(probe.exitCode).toBe(0);
    const info = JSON.parse(probe.stdout) as {
      streams: { codec_name: string; codec_type: string; bit_rate?: string }[];
      format: { format_name: string; tags?: Record<string, string> };
    };
    expect(info.streams).toHaveLength(1); // audio only (-map 0:a:0)
    expect(info.streams[0]).toMatchObject({ codec_name: 'aac', codec_type: 'audio' });
    const kbps = Number(info.streams[0]?.bit_rate) / 1000;
    expect(kbps).toBeGreaterThan(128);
    expect(kbps).toBeLessThan(192);
    expect(info.format.format_name).toContain('mp4');
    expect(probe.stdout).not.toContain(TAG_TEXT); // -map_metadata -1 (D32)

    const bytes = await readFile(out);
    expect(bytes.includes(Buffer.from(TAG_TEXT))).toBe(false);
    expect(bytes.indexOf('moov')).toBeLessThan(bytes.indexOf('mdat')); // +faststart

    const duration = await encoder.probeDurationSec(out, { workDir: dir });
    expect(duration).toBeGreaterThan(2.8);
    expect(duration).toBeLessThan(3.2);
  });

  it('corrupt input -> FfmpegError (non-zero exit) with the work dir scrubbed from detail', async () => {
    const err = await encoder
      .encode(join(dir, 'text.mp3'), join(dir, 'never.m4a'), { timeoutMs: 60_000, workDir: dir })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(FfmpegError);
    const fe = err as FfmpegError;
    expect(fe.code).toMatch(/^ffmpeg-exit-[1-9]\d*$/);
    expect(fe.detail.length).toBeGreaterThan(0);
    expect(fe.detail).toContain('<work>');
    expect(fe.detail).not.toContain(dir);
  });

  it('timeout really kills ffmpeg -> ffmpeg-timeout', async () => {
    const err = await encoder
      .encode(join(dir, 'valid.wav'), join(dir, 'timeout.m4a'), { timeoutMs: 1, workDir: dir })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(FfmpegError);
    expect((err as FfmpegError).code).toBe('ffmpeg-timeout');
  });
});

describe.skipIf(!available)('real ffmpeg — full job (fake storage, real encoder + telemetry)', () => {
  /** In-memory storage: "downloads" a local fixture; records every patch. Still no delete (D28). */
  function fakeStorage(fixture: string) {
    const patches: unknown[] = [];
    const uploads: string[] = [];
    const storage: TranscodeStorage = {
      getRawInfo: async () => ({ songId: SONG_ID, libraryId: 'slaylist-home' }),
      downloadRaw: async (_name, localPath) => copyFile(fixture, localPath),
      uploadFinished: async (name) => {
        uploads.push(name);
      },
      getRecord: async () => ({ state: 'processing', etag: 'e1' }),
      updateRecord: async (_lib, _id, patch) => {
        patches.push(patch);
        return 'ok';
      },
    };
    return { storage, patches, uploads };
  }

  const workFs: WorkFs = {
    makeWorkDir: (songId) => mkdtemp(join(tmpdir(), `slay-${songId}-`)),
    removeWorkDir: (d) => rm(d, { recursive: true, force: true }),
    sizeOf: async (p) => (await stat(p)).size,
  };

  async function run(fixture: string) {
    const lines: string[] = [];
    const telemetry = createTelemetry({ roleName: 'slaylist-transcoder-int', logLine: (l) => lines.push(l) });
    const s = fakeStorage(fixture);
    const result = await runTranscode(
      // A realistic D8 name whose slug carries the canary — it must never be emitted either.
      { rawBlobName: `${TAG_TEXT.toLowerCase()}_20261201-120000_abc123.mp3`, mode: 'integration' },
      { storage: s.storage, encoder, fs: workFs, telemetry, timeoutMs: 60_000 },
    );
    return { result, lines, ...s };
  }

  it('valid input -> ready record with m4a format, size and duration', async () => {
    const { result, patches, uploads, lines } = await run(join(dir, 'valid.wav'));
    expect(result).toMatchObject({ outcome: 'ready', songId: SONG_ID });
    expect(patches).toEqual([expect.objectContaining({ state: 'ready', format: 'm4a' })]);
    expect(uploads).toHaveLength(1);
    expect(lines.join('\n').toLowerCase()).not.toContain(TAG_TEXT.toLowerCase());
  });

  it('tagged corrupt input -> failed record; neither tag text nor blob name reaches telemetry (D32)', async () => {
    const { result, patches, uploads, lines } = await run(join(dir, 'tagged-corrupt.mp3'));
    expect(result.outcome).toBe('failed');
    // Whichever stage ffmpeg/ffprobe rejects it at, the record is flipped to failed — never stranded.
    expect((result as { reason: string }).reason).toMatch(/^(encode|probe):ff(mpeg|probe)-/);
    expect(patches).toEqual([{ state: 'failed' }]);
    expect(uploads).toHaveLength(0);
    const emitted = lines.join('\n');
    expect(emitted).toContain('TranscodeFailed');
    expect(emitted.toLowerCase()).not.toContain(TAG_TEXT.toLowerCase());
  });
});
