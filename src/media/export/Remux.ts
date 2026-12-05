import { MediaError } from '../../util/errors';
import type { Clip, Timeline } from '../../timeline/model';
import type { OpenSource } from '../playback/PlaybackEngine';
import type { SampleIndex } from '../mp4/SampleIndex';
import type { VideoCodecConfig } from '../mp4/Mp4Parser';
import { BoxWriter } from './BoxWriter';

export interface ExportResult {
  bytes: number;
  warnings: string[];
}

export interface ExportPlan {
  warnings: string[];
  estimatedBytes: number;
}

interface OutSample {
  size: number;
  offset: number;
  dts: number;
  cts: number;
  duration: number;
  sync: boolean;
}

interface ClipPlan {
  clip: Clip;
  source: OpenSource;
  start: number;
  end: number;
}

const WRITE_BATCH_BYTES = 8 * 1024 * 1024;

/**
 * Stream-copy export. H.264 samples are copied byte-for-byte, so cuts can only land on random-access
 * points: each clip's in-point snaps forward to the next keyframe and its out-point extends to the
 * end of the dependency chain of the last wanted frame. Every adjustment is reported as a warning.
 * Audio is not carried over. The output is written incrementally; only the sample table is kept in memory.
 */
/** Validates the timeline for stream copy and reports every cut adjustment. Throws MediaError when impossible. */
export function planExport(timeline: Timeline, getSource: (id: string) => OpenSource | undefined): { plans: ClipPlan[]; plan: ExportPlan } {
  if (timeline.clips.length === 0) throw new MediaError('export-unsupported', 'Timeline is empty');
  const warnings: string[] = [];
  const plans: ClipPlan[] = [];
  let first: OpenSource | undefined;
  for (const clip of timeline.clips) {
    const source = getSource(clip.sourceId);
    if (!source) throw new MediaError('file-missing', `A clip refers to a source that is not open (missing file or permission not granted)`);
    if (clip.playbackRate !== 1) throw new MediaError('export-unsupported', 'Stream copy cannot change playback rate');
    first ??= source;
    if (source !== first && !sameCodec(first.parsed.codec, source.parsed.codec)) {
      throw new MediaError(
        'export-unsupported',
        `Stream copy needs one codec configuration, but the timeline mixes ${describe(first)} and ${describe(source)}. Export clips from one source at a time.`,
      );
    }
    if (source.parsed.timescale !== first.parsed.timescale) {
      throw new MediaError('export-unsupported', 'Stream copy requires every clip to share one timescale');
    }
    plans.push(planClip(clip, source, warnings));
  }
  if (plans.some((p) => p.source.parsed.hasAudio)) warnings.push('Audio tracks were not exported.');
  const estimatedBytes = plans.reduce((a, p) => a + rangeBytes(p.source.parsed.index, p.start, p.end), 0);
  return { plans, plan: { warnings, estimatedBytes } };
}

function describe(s: OpenSource): string {
  return `${s.parsed.codec.codec} ${s.parsed.codec.codedWidth}x${s.parsed.codec.codedHeight}`;
}

export async function exportTimeline(
  handle: FileSystemFileHandle,
  timeline: Timeline,
  getSource: (id: string) => OpenSource | undefined,
  progress: (fraction: number, message: string) => void,
): Promise<ExportResult> {
  const { plans, plan } = planExport(timeline, getSource);
  const warnings = plan.warnings;
  const first = plans[0]!.source;
  const codec = first.parsed.codec;
  const timescale = first.parsed.timescale;
  const totalBytes = plan.estimatedBytes;
  const writable = await handle.createWritable({ keepExistingData: false });
  const samples: OutSample[] = [];
  let written = 0;
  try {
    const fw = new BoxWriter();
    fw.box('ftyp', () => fw.fourcc('isom').u32(512).fourcc('isom').fourcc('iso2').fourcc('avc1').fourcc('mp41'));
    const ftyp = fw.toUint8Array();
    await writable.write(ftyp);
    written += ftyp.length;

    // 16-byte mdat header with 64-bit size, patched when the payload size is known.
    const mdatStart = written;
    const mdatHeader = new BoxWriter().u32(1).fourcc('mdat').u64(0).toUint8Array();
    await writable.write(mdatHeader);
    written += mdatHeader.length;

    let dtsBase = 0;
    for (const plan of plans) {
      const index = plan.source.parsed.index;
      const d = index.data;
      const firstDts = d.dts[plan.start]!;
      let i = plan.start;
      while (i <= plan.end) {
        let j = i;
        let bytes = d.sizes[i]!;
        while (j + 1 <= plan.end && bytes + d.sizes[j + 1]! <= WRITE_BATCH_BYTES) {
          j++;
          bytes += d.sizes[j]!;
        }
        const range = index.byteRange(i, j);
        const buf = await plan.source.reader.read(range.offset, range.length);
        for (let k = i; k <= j; k++) {
          const off = d.offsets[k]! - range.offset;
          const size = d.sizes[k]!;
          await writable.write(asChunk(buf.subarray(off, off + size)));
          samples.push({
            size,
            offset: written,
            dts: dtsBase + (d.dts[k]! - firstDts),
            cts: dtsBase + (d.cts[k]! - firstDts),
            duration: d.durations[k]!,
            sync: index.isKeyframe(k),
          });
          written += size;
        }
        progress(Math.min(0.99, (written - mdatStart) / Math.max(1, totalBytes)), `${(written / 1048576).toFixed(0)} of ${(totalBytes / 1048576).toFixed(0)} MiB`);
        i = j + 1;
      }
      const last = samples[samples.length - 1]!;
      dtsBase = last.dts + last.duration;
    }

    const mdatSize = written - mdatStart;
    await writable.write({ type: 'write', position: mdatStart + 8, data: new BoxWriter().u64(mdatSize).toUint8Array() });

    const moov = buildMoov(samples, codec, timescale);
    await writable.write({ type: 'write', position: written, data: moov });
    written += moov.length;
    await writable.close();
  } catch (e) {
    await writable.abort().catch(() => {});
    throw e;
  }
  progress(1, 'Done');
  return { bytes: written, warnings };
}

function asChunk(u8: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(u8.buffer as ArrayBuffer, u8.byteOffset, u8.byteLength);
}

function sameCodec(a: VideoCodecConfig, b: VideoCodecConfig): boolean {
  if (a.codec !== b.codec || a.codedWidth !== b.codedWidth || a.codedHeight !== b.codedHeight) return false;
  const da = a.description ?? new Uint8Array(0);
  const db = b.description ?? new Uint8Array(0);
  return da.length === db.length && da.every((v, i) => v === db[i]);
}

function rangeBytes(index: SampleIndex, start: number, end: number): number {
  let n = 0;
  for (let i = start; i <= end; i++) n += index.data.sizes[i]!;
  return n;
}

/** Chooses the decode range to copy for a clip and records any deviation from the requested cut. */
export function planClip(clip: Clip, source: OpenSource, warnings: string[]): ClipPlan {
  const index = source.parsed.index;
  const label = `Clip at ${(clip.timelineStartUs / 1e6).toFixed(3)}s`;
  const wanted = index.findSampleAtPts(clip.sourceInUs);
  let start: number;
  if (index.isKeyframe(wanted) && index.ptsUs(wanted) === clip.sourceInUs) start = wanted;
  else {
    let k = index.keyframeAfter(wanted - 1);
    while (k !== -1 && index.ptsUs(k) < clip.sourceInUs) k = index.keyframeAfter(k);
    if (k === -1 || index.ptsUs(k) >= clip.sourceOutUs) {
      throw new MediaError('export-unsupported', `${label}: no keyframe inside the clip; stream copy cannot start here`);
    }
    start = k;
    const shift = index.ptsUs(k) - clip.sourceInUs;
    warnings.push(`${label}: in-point moved forward ${(shift / 1000).toFixed(1)} ms to the next keyframe.`);
  }
  const lastShown = index.findSampleAtPts(Math.max(index.ptsUs(start), clip.sourceOutUs - 1));
  let end = Math.max(start, index.decodeRangeFor(lastShown).end);
  // Fill presentation holes left by reference frames that were pulled in from beyond the cut.
  let maxPts = -Infinity;
  for (let i = start; i <= end; i++) maxPts = Math.max(maxPts, index.ptsUs(i));
  while (end + 1 < index.length && index.ptsUs(end + 1) < maxPts) end++;
  const lastPts = maxPts + index.durationUsOf(index.findSampleAtPts(maxPts));
  if (lastPts > clip.sourceOutUs + 1) {
    warnings.push(`${label}: out-point extended ${((lastPts - clip.sourceOutUs) / 1000).toFixed(1)} ms to keep the last GOP decodable.`);
  }
  let leading = 0;
  for (let i = start; i <= end; i++) if (index.ptsUs(i) < index.ptsUs(start)) leading++;
  if (leading) warnings.push(`${label}: ${leading} leading frame(s) before the keyframe are included (open GOP).`);
  return { clip, source, start, end };
}

function buildMoov(samples: OutSample[], codec: VideoCodecConfig, timescale: number): Uint8Array<ArrayBuffer> {
  const last = samples[samples.length - 1]!;
  const mediaDuration = last.dts + last.duration;
  let minCts = Infinity;
  let maxCtsEnd = 0;
  let negativeOffsets = false;
  for (const s of samples) {
    if (s.cts < minCts) minCts = s.cts;
    if (s.cts + s.duration > maxCtsEnd) maxCtsEnd = s.cts + s.duration;
    if (s.cts < s.dts) negativeOffsets = true;
  }
  const presentationDuration = maxCtsEnd - minCts;
  const w = new BoxWriter();
  const matrix = () => w.u32(0x00010000).u32(0).u32(0).u32(0).u32(0x00010000).u32(0).u32(0).u32(0).u32(0x40000000);

  w.box('moov', () => {
    w.fullBox('mvhd', 1, 0, () => {
      w.u64(0).u64(0).u32(timescale).u64(presentationDuration).u32(0x00010000).u16(0x0100).u16(0).u32(0).u32(0);
      matrix();
      w.zeros(24).u32(2);
    });
    w.box('trak', () => {
      w.fullBox('tkhd', 1, 3, () => {
        w.u64(0).u64(0).u32(1).u32(0).u64(presentationDuration).u32(0).u32(0).u16(0).u16(0).u16(0).u16(0);
        matrix();
        w.u32(codec.codedWidth << 16).u32(codec.codedHeight << 16);
      });
      w.box('edts', () => {
        w.fullBox('elst', 1, 0, () => {
          w.u32(1).u64(presentationDuration).u64(minCts).u16(1).u16(0);
        });
      });
      w.box('mdia', () => {
        w.fullBox('mdhd', 1, 0, () => {
          w.u64(0).u64(0).u32(timescale).u64(mediaDuration).u16(0x55c4).u16(0);
        });
        w.fullBox('hdlr', 0, 0, () => {
          w.u32(0).fourcc('vide').u32(0).u32(0).u32(0).bytes(new TextEncoder().encode('VideoHandler')).u8(0);
        });
        w.box('minf', () => {
          w.fullBox('vmhd', 0, 1, () => w.u16(0).u16(0).u16(0).u16(0));
          w.box('dinf', () => {
            w.fullBox('dref', 0, 0, () => {
              w.u32(1);
              w.fullBox('url ', 0, 1, () => {});
            });
          });
          w.box('stbl', () => {
            w.fullBox('stsd', 0, 0, () => {
              w.u32(1);
              writeAvc1(w, codec);
            });
            writeStts(w, samples);
            if (samples.some((s) => s.cts !== s.dts)) writeCtts(w, samples, negativeOffsets);
            w.fullBox('stss', 0, 0, () => {
              const keys = samples.map((s, i) => (s.sync ? i + 1 : -1)).filter((i) => i > 0);
              w.u32(keys.length);
              for (const k of keys) w.u32(k);
            });
            w.fullBox('stsc', 0, 0, () => w.u32(1).u32(1).u32(1).u32(1));
            w.fullBox('stsz', 0, 0, () => {
              w.u32(0).u32(samples.length);
              for (const s of samples) w.u32(s.size);
            });
            w.fullBox('co64', 0, 0, () => {
              w.u32(samples.length);
              for (const s of samples) w.u64(s.offset);
            });
          });
        });
      });
    });
  });
  return w.toUint8Array();
}

function writeAvc1(w: BoxWriter, codec: VideoCodecConfig): void {
  w.box('avc1', () => {
    w.zeros(6).u16(1).zeros(16).u16(codec.codedWidth).u16(codec.codedHeight).u32(0x00480000).u32(0x00480000).u32(0).u16(1);
    w.zeros(32).u16(0x0018).i16(-1);
    if (codec.description) w.box('avcC', () => w.bytes(codec.description!));
    if (codec.colr) {
      const c = codec.colr;
      w.box('colr', () => w.fourcc('nclx').u16(c.primaries).u16(c.transfer).u16(c.matrix).u8(c.fullRange ? 0x80 : 0));
    }
    if (codec.pasp) w.box('pasp', () => w.u32(codec.pasp!.hSpacing).u32(codec.pasp!.vSpacing));
  });
}

function writeStts(w: BoxWriter, samples: OutSample[]): void {
  const runs: Array<[number, number]> = [];
  for (const s of samples) {
    const last = runs[runs.length - 1];
    if (last && last[1] === s.duration) last[0]++;
    else runs.push([1, s.duration]);
  }
  w.fullBox('stts', 0, 0, () => {
    w.u32(runs.length);
    for (const [count, delta] of runs) w.u32(count).u32(delta);
  });
}

function writeCtts(w: BoxWriter, samples: OutSample[], signed: boolean): void {
  const runs: Array<[number, number]> = [];
  for (const s of samples) {
    const off = s.cts - s.dts;
    const last = runs[runs.length - 1];
    if (last && last[1] === off) last[0]++;
    else runs.push([1, off]);
  }
  w.fullBox('ctts', signed ? 1 : 0, 0, () => {
    w.u32(runs.length);
    for (const [count, off] of runs) {
      w.u32(count);
      if (signed) w.i32(off);
      else w.u32(off);
    }
  });
}
