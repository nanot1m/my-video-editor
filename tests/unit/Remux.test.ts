import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FileMediaReader } from '../../src/media/reader/FileMediaReader';
import { parseMp4 } from '../../src/media/mp4/Mp4Parser';
import { exportTimeline, planClip } from '../../src/media/export/Remux';
import type { OpenSource } from '../../src/media/playback/PlaybackEngine';
import { appendClip, deleteRange, splitAt } from '../../src/timeline/ops';
import { fixtureBlob, hasFixture } from './helpers';

/** In-memory stand-in for FileSystemFileHandle + FileSystemWritableFileStream. */
function memoryHandle() {
  let data = new Uint8Array(0);
  const ensure = (n: number) => {
    if (n <= data.length) return;
    const next = new Uint8Array(Math.max(n, data.length * 2));
    next.set(data);
    data = next;
  };
  let length = 0;
  let cursor = 0;
  const handle = {
    createWritable: async () => ({
      write: async (chunk: Uint8Array | { type: 'write'; position: number; data: Uint8Array }) => {
        if (chunk instanceof Uint8Array) {
          ensure(cursor + chunk.length);
          data.set(chunk, cursor);
          cursor += chunk.length;
        } else {
          ensure(chunk.position + chunk.data.length);
          data.set(chunk.data, chunk.position);
          cursor = chunk.position + chunk.data.length;
        }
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

const ffmpeg = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/Applications/OpenScreen Studio.app/Contents/MacOS/ffmpeg'].find((p) => existsSync(p));

function ffmpegDecodes(bytes: Uint8Array): { ok: boolean; frames: number; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'remux-'));
  const path = join(dir, 'out.mp4');
  writeFileSync(path, bytes);
  const r = spawnSync(ffmpeg!, ['-hide_banner', '-v', 'error', '-xerror', '-i', path, '-map', '0:v', '-f', 'null', '-', '-stats'], { encoding: 'utf8' });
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
    let t = appendClip({ clips: [] }, src.id, src.parsed.durationUs);
    t = deleteRange(t, 0, k1);
    t = deleteRange(t, k3 - k1, 10_000_000);
    const warnings: string[] = [];
    const plan = planClip(t.clips[0]!, src, warnings);
    expect(warnings.filter((w) => !/Audio/.test(w))).toEqual([]);
    expect(kf.isKeyframe(plan.start)).toBe(true);
    expect(plan.end - plan.start + 1).toBe(60);

    const { handle, bytes } = memoryHandle();
    const result = await exportTimeline(handle, t, () => src, () => {});
    const out = bytes();
    expect(result.bytes).toBe(out.length);
    expect(result.warnings).toEqual(['Audio tracks were not exported.']);

    const parsed = await parseMp4(new FileMediaReader(new Blob([out])));
    expect(parsed.nbSamples).toBe(60);
    expect(parsed.index.keyframeCount).toBe(2);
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
    }
  });

  it.skipIf(!hasFixture('short-bframes.mp4'))('reports snapped in-points and extended out-points instead of claiming frame accuracy', async () => {
    const src = await openSource('short-bframes.mp4');
    let t = appendClip({ clips: [] }, src.id, src.parsed.durationUs);
    t = splitAt(t, 1_234_567);
    t = splitAt(t, 3_210_000);
    t = { clips: [t.clips[1]!] };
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
    let t = appendClip({ clips: [] }, src.id, src.parsed.durationUs);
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
    let t = appendClip({ clips: [] }, src.id, src.parsed.durationUs);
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
  it.skipIf(!hasFixture('real-1080p.mp4') || !hasFixture('short-bframes.mp4'))('rejects mixed codec configurations with an actionable message', async () => {
    const { planExport } = await import('../../src/media/export/Remux');
    const a = await openSource('real-1080p.mp4');
    const b = await openSource('short-bframes.mp4');
    let t = appendClip({ clips: [] }, a.id, a.parsed.durationUs);
    t = appendClip(t, b.id, b.parsed.durationUs);
    expect(() => planExport(t, (id) => (id === a.id ? a : b))).toThrow(/mixes avc1\.640028 1920x1080 and avc1\.64001e 640x360/);
    expect(() => planExport(t, () => undefined)).toThrow(/not open/);
    const single = planExport({ clips: [t.clips[0]!] }, () => a);
    expect(single.plan.estimatedBytes).toBeGreaterThan(10_000_000);
    expect(single.plan.warnings).toEqual(['Audio tracks were not exported.']);
  });
});
