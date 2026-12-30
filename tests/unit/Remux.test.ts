import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FileMediaReader } from '../../src/media/reader/FileMediaReader';
import { parseMp4 } from '../../src/media/mp4/Mp4Parser';
import { planClip, planCopy } from '../../src/media/export/Remux';
import { exportTimeline, planExport } from '../../src/media/export/index';
import type { OpenSource } from '../../src/media/playback/PlaybackEngine';
import { addClip, deleteRange, splitAt } from '../../src/timeline/ops';
import { emptyTimeline } from '../../src/timeline/model';
import { fixtureBlob, hasFixture } from './helpers';

/** In-memory stand-in for FileSystemFileHandle + FileSystemWritableFileStream. */
function memoryHandle() {
  let data = new Uint8Array(1 << 20);
  let length = 0;
  let cursor = 0;
  const handle = {
    createWritable: async () => ({
      write: async (chunk: Uint8Array | { type: 'write'; position: number; data: Uint8Array }) => {
        const pos = chunk instanceof Uint8Array ? cursor : chunk.position;
        const bytes = chunk instanceof Uint8Array ? chunk : chunk.data;
        if (pos + bytes.length > data.length) {
          const next = new Uint8Array(Math.max(pos + bytes.length, data.length * 2));
          next.set(data);
          data = next;
        }
        data.set(bytes, pos);
        cursor = pos + bytes.length;
        length = Math.max(length, cursor);
      },
      close: async () => {},
      abort: async () => {},
    }),
  } as unknown as FileSystemFileHandle;
  return { handle, bytes: () => data.slice(0, length) };
}

async function openSource(name: string): Promise<OpenSource> {
  const blob = await fixtureBlob(name);
  const reader = new FileMediaReader(blob);
  return { id: name, reader, parsed: await parseMp4(reader), size: blob.size };
}

/** Single-track timeline whose canvas matches the source so stream copy is eligible; audio stays attached. */
function fullTimeline(src: OpenSource) {
  const c = src.parsed.codec;
  return addClip(emptyTimeline({ width: c.codedWidth, height: c.codedHeight, fps: 30 }), 0, src.id, src.parsed.durationUs, { width: c.codedWidth, height: c.codedHeight }, undefined, {
    attachedAudio: !!src.parsed.audio,
  });
}

const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/Applications/OpenScreen Studio.app/Contents/MacOS/ffmpeg'].find((p) => existsSync(p));

function ffmpegDecodes(bytes: Uint8Array, stream = '0:v'): { ok: boolean; frames: number; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'remux-'));
  const path = join(dir, 'out.mp4');
  writeFileSync(path, bytes);
  const r = spawnSync(ffmpeg!, ['-hide_banner', '-v', 'error', '-xerror', '-i', path, '-map', stream, '-f', 'null', '-', '-stats'], { encoding: 'utf8' });
  const frames = Number(/frame=\s*(\d+)/.exec([...r.stderr.matchAll(/frame=\s*\d+/g)].pop()?.[0] ?? '')?.[1] ?? 0);
  return { ok: r.status === 0 && !/error|invalid/i.test(r.stderr.replace(/frame=.*$/gm, '')), frames, log: r.stderr };
}

describe('stream-copy export', () => {
  it.skipIf(!hasFixture('short-bframes.mp4'))('copies a keyframe-aligned cut exactly and the result re-parses', async () => {
    const src = await openSource('short-bframes.mp4');
    const kf = src.parsed.index;
    // Keyframes every 30 frames at 30 fps: cut from the 2nd keyframe to the 4th.
    const k1 = kf.ptsUs(kf.data.keyframes[1]!);
    const k3 = kf.ptsUs(kf.data.keyframes[3]!);
    let t = fullTimeline(src);
    t = deleteRange(t, 0, k1);
    t = deleteRange(t, k3 - k1, 10_000_000);
    const warnings: string[] = [];
    const plan = planClip(t.tracks[0]!.clips[0]!, src, warnings);
    expect(warnings.filter((w) => !/Audio/.test(w))).toEqual([]);
    expect(kf.isKeyframe(plan.start)).toBe(true);
    expect(plan.end - plan.start + 1).toBe(60);

    const { handle, bytes } = memoryHandle();
    const result = await exportTimeline(handle, t, () => src, () => {});
    const out = bytes();
    expect(result.bytes).toBe(out.length);
    expect(result.warnings).toEqual([]);

    const parsed = await parseMp4(new FileMediaReader(new Blob([out])));
    expect(parsed.nbSamples).toBe(60);
    expect(parsed.index.keyframeCount).toBe(2);
    // Audio copied alongside: ~2 s of 1024-sample AAC frames at 48 kHz.
    expect(parsed.hasAudio).toBe(true);
    expect(parsed.audio!.index.length).toBeGreaterThanOrEqual(92);
    expect(parsed.audio!.index.length).toBeLessThanOrEqual(96);
    expect(parsed.audio!.durationUs).toBeGreaterThan(1_950_000);
    expect(parsed.audio!.durationUs).toBeLessThan(2_060_000);
    expect(parsed.codec.codec).toBe(src.parsed.codec.codec);
    expect(Array.from(parsed.codec.description!)).toEqual(Array.from(src.parsed.codec.description!));
    expect(parsed.durationUs).toBe(2_000_000);
    expect(parsed.index.at(parsed.index.findSampleAtPts(0)).pts).toBe(0);
    // Sample bytes are byte-identical to the source.
    const srcEntry = kf.at(plan.start);
    const outEntry = parsed.index.at(0);
    const a = await src.reader.read(srcEntry.offset, srcEntry.size);
    const b = out.subarray(outEntry.offset, outEntry.offset + outEntry.size);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(parsed.moovAtStart).toBe(false);

    if (ffmpeg) {
      const r = ffmpegDecodes(out);
      expect(r.log.replace(/frame=.*$/gm, '').trim(), r.log).toBe('');
      expect(r.ok).toBe(true);
      const a = ffmpegDecodes(out, '0:a');
      expect(a.log.replace(/size=.*$/gm, '').trim(), a.log).toBe('');
    }
  });

  it.skipIf(!hasFixture('short-bframes.mp4'))('reports snapped in-points and extended out-points instead of claiming frame accuracy', async () => {
    const src = await openSource('short-bframes.mp4');
    let t = fullTimeline(src);
    t = splitAt(t, 1_234_567);
    t = splitAt(t, 3_210_000);
    t = deleteRange(deleteRange(t, 3_210_000, 1e12), 0, 1_234_567);
    const { handle, bytes } = memoryHandle();
    const result = await exportTimeline(handle, t, () => src, () => {});
    expect(result.warnings.some((w) => /in-point moved forward/.test(w))).toBe(true);
    const parsed = await parseMp4(new FileMediaReader(new Blob([bytes()])));
    expect(parsed.index.at(0).isKeyframe).toBe(true);
    // Everything from the snapped keyframe (2.0s) through at least 3.21s must be present.
    expect(parsed.durationUs).toBeGreaterThanOrEqual(3_210_000 - 2_000_000);
    if (ffmpeg) expect(ffmpegDecodes(bytes()).ok).toBe(true);
  });

  it.skipIf(!hasFixture('short-baseline.mp4'))('concatenates two clips from one source with continuous timestamps', async () => {
    const src = await openSource('short-baseline.mp4');
    const kf = src.parsed.index;
    const k = (n: number) => kf.ptsUs(kf.data.keyframes[n]!);
    let t = fullTimeline(src);
    t = deleteRange(t, k(2), k(6));
    t = deleteRange(t, 0, k(1));
    const { handle, bytes } = memoryHandle();
    const result = await exportTimeline(handle, t, () => src, () => {});
    expect(result.warnings.filter((w) => !/Audio/.test(w))).toEqual([]);
    const parsed = await parseMp4(new FileMediaReader(new Blob([bytes()])));
    const idx = parsed.index;
    for (let i = 1; i < idx.length; i++) expect(idx.dtsUs(i)).toBeGreaterThan(idx.dtsUs(i - 1));
    expect(parsed.durationUs).toBe(k(2) - k(1) + (src.parsed.durationUs - k(6)));
    if (ffmpeg) {
      const r = ffmpegDecodes(bytes());
      expect(r.ok, r.log).toBe(true);
      expect(r.frames).toBe(idx.length);
    }
  });

  it.skipIf(!hasFixture('real-1080p.mp4'))('exports a cut of real-world media that ffmpeg decodes cleanly', async () => {
    const src = await openSource('real-1080p.mp4');
    let t = fullTimeline(src);
    t = deleteRange(t, 0, 5_000_000);
    t = deleteRange(t, 4_000_000, 60_000_000);
    const { handle, bytes } = memoryHandle();
    const result = await exportTimeline(handle, t, () => src, () => {});
    const out = bytes();
    const parsed = await parseMp4(new FileMediaReader(new Blob([out])));
    expect(parsed.codec.colr?.primaries).toBe(1);
    const snap = /in-point moved forward ([\d.]+) ms/.exec(result.warnings.join('\n'));
    const snapUs = snap ? Number(snap[1]) * 1000 : 0;
    expect(parsed.durationUs).toBeGreaterThanOrEqual(4_000_000 - snapUs - 1000);
    expect(parsed.durationUs).toBeLessThan(6_000_000);
    if (ffmpeg) {
      const r = ffmpegDecodes(out);
      expect(r.ok, r.log).toBe(true);
      expect(r.frames).toBe(parsed.nbSamples);
    }
  });
});

describe('export planning', () => {
  it.skipIf(!hasFixture('real-1080p.mp4') || !hasFixture('short-bframes.mp4'))('falls back to re-encoding when stream copy is impossible', async () => {
    const a = await openSource('real-1080p.mp4');
    const b = await openSource('short-bframes.mp4');
    const get = (id: string) => (id === a.id ? a : id === b.id ? b : undefined);
    let t = fullTimeline(a);
    t = addClip(t, 0, b.id, b.parsed.durationUs, { width: 640, height: 360 }, undefined, { attachedAudio: true });
    expect(() => planCopy(t, get)).toThrow(/mixes avc1/);
    expect(() => planCopy(fullTimeline(a), () => undefined)).toThrow(/not open/);
    const single = planCopy(fullTimeline(a), get);
    expect(single.plan.mode).toBe('copy');
    expect(single.plan.estimatedBytes).toBeGreaterThan(10_000_000);
    expect(single.plan.warnings).toEqual([]);
    // Node has no VideoEncoder, so planExport must surface the transcode path's unavailability clearly.
    await expect(planExport(t, get)).rejects.toThrow(/VideoEncoder is not available/);
  });
});

it.skipIf(!hasFixture('short-bframes.mp4'))('muted stream-copy must not export audio (independent control)', async () => {
  const src = await openSource('short-bframes.mp4');
  expect(src.parsed.hasAudio).toBe(true);
  for (const muted of [false, true]) {
    const t = fullTimeline(src);
    t.tracks[0]!.muted = muted;
    const plan = await planExport(t, () => src);
    expect(plan.mode).toBe('copy');
    const { handle, bytes } = memoryHandle();
    await exportTimeline(handle, t, () => src, () => {});
    const out = bytes();
    const parsed = await parseMp4(new FileMediaReader(new Blob([out])));
    expect(parsed.hasAudio).toBe(!muted);
  }
});

it.skipIf(!hasFixture('short-bframes.mp4'))('uses the selected visible track mute state, not hidden populated track', async () => {
  const src = await openSource('short-bframes.mp4');
  for (const muted of [false, true]) {
    const t = fullTimeline(src);
    t.tracks[0]!.muted = muted;
    const hidden = {...t.tracks[0]!, id: 'hidden', visible: false, muted: !muted};
    t.tracks.unshift(hidden);
    const {plan, withAudio} = planCopy(t, () => src);
    expect(plan.mode).toBe('copy');
    expect(withAudio).toBe(!muted);
    const {handle, bytes} = memoryHandle();
    await exportTimeline(handle, t, () => src, () => {});
    const parsed = await parseMp4(new FileMediaReader(new Blob([bytes()])));
    expect(parsed.hasAudio).toBe(!muted);
  }
});
