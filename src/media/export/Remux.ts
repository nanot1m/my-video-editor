import { MediaError } from '../../util/errors';
import { isFullFrame, type Clip, type Timeline } from '../../timeline/model';
import type { OpenSource } from '../playback/PlaybackEngine';
import type { SampleIndex } from '../mp4/SampleIndex';
import type { VideoCodecConfig } from '../mp4/Mp4Parser';
import { Mp4Writer } from './Mp4Writer';

export interface ExportResult {
  bytes: number;
  warnings: string[];
}

export type ExportMode = 'copy' | 'transcode';

export interface ExportPlan {
  mode: ExportMode;
  warnings: string[];
  estimatedBytes: number;
}

interface ClipPlan {
  clip: Clip;
  source: OpenSource;
  start: number;
  end: number;
}

const WRITE_BATCH_BYTES = 8 * 1024 * 1024;

/** Stream copy applies only when the output is exactly one source's frames, unscaled, at normal speed. */
export function copyEligible(timeline: Timeline): { ok: true; clips: Clip[] } | { ok: false; reason: string } {
  const tracks = timeline.tracks.filter((t) => t.visible && t.clips.length > 0);
  if (tracks.length === 0) return { ok: false, reason: 'Timeline is empty' };
  if (tracks.length > 1) return { ok: false, reason: 'more than one track has clips' };
  const clips = tracks[0]!.clips;
  for (let i = 1; i < clips.length; i++) {
    const prev = clips[i - 1]!;
    if (clips[i]!.timelineStartUs !== prev.timelineStartUs + Math.round((prev.sourceOutUs - prev.sourceInUs) / prev.playbackRate)) {
      return { ok: false, reason: 'the track has gaps' };
    }
  }
  if (clips[0]!.timelineStartUs !== 0) return { ok: false, reason: 'the track does not start at 0' };
  if (clips.some((c) => c.playbackRate !== 1)) return { ok: false, reason: 'a clip has a changed playback rate' };
  if (clips.some((c) => !isFullFrame(c.transform, timeline.canvas))) return { ok: false, reason: 'a clip is repositioned, scaled or transparent' };
  return { ok: true, clips };
}

/** Validates a stream-copy export and reports every cut adjustment. Throws MediaError when impossible. */
export function planCopy(timeline: Timeline, getSource: (id: string) => OpenSource | undefined): { plans: ClipPlan[]; plan: ExportPlan } {
  const eligible = copyEligible(timeline);
  if (!eligible.ok) throw new MediaError('export-unsupported', `Stream copy is not possible: ${eligible.reason}`);
  const warnings: string[] = [];
  const plans: ClipPlan[] = [];
  let first: OpenSource | undefined;
  for (const clip of eligible.clips) {
    const source = getSource(clip.sourceId);
    if (!source) throw new MediaError('file-missing', 'A clip refers to a source that is not open (missing file or permission not granted)');
    first ??= source;
    if (source !== first && !sameCodec(first.parsed.codec, source.parsed.codec)) {
      throw new MediaError(
        'export-unsupported',
        `Stream copy needs one codec configuration, but the timeline mixes ${describe(first)} and ${describe(source)}.`,
      );
    }
    if (source.parsed.timescale !== first.parsed.timescale) {
      throw new MediaError('export-unsupported', 'Stream copy requires every clip to share one timescale');
    }
    if (source.parsed.codec.codedWidth !== timeline.canvas.width || source.parsed.codec.codedHeight !== timeline.canvas.height) {
      throw new MediaError('export-unsupported', `Stream copy keeps the source size ${describe(source)}, which differs from the ${timeline.canvas.width}x${timeline.canvas.height} canvas.`);
    }
    plans.push(planClip(clip, source, warnings));
  }
  if (plans.some((p) => p.source.parsed.hasAudio)) warnings.push('Audio tracks were not exported.');
  const estimatedBytes = plans.reduce((a, p) => a + rangeBytes(p.source.parsed.index, p.start, p.end), 0);
  return { plans, plan: { mode: 'copy', warnings, estimatedBytes } };
}

function describe(s: OpenSource): string {
  return `${s.parsed.codec.codec} ${s.parsed.codec.codedWidth}x${s.parsed.codec.codedHeight}`;
}

/**
 * Stream-copy export. H.264 samples are copied byte-for-byte, so cuts can only land on random-access
 * points: each clip's in-point snaps forward to the next keyframe and its out-point extends to the
 * end of the dependency chain of the last wanted frame. Every adjustment is reported as a warning.
 */
export async function exportCopy(
  handle: FileSystemFileHandle,
  timeline: Timeline,
  getSource: (id: string) => OpenSource | undefined,
  progress: (fraction: number, message: string) => void,
): Promise<ExportResult> {
  const { plans, plan } = planCopy(timeline, getSource);
  const first = plans[0]!.source;
  const totalBytes = plan.estimatedBytes;
  const writer = new Mp4Writer(handle);
  await writer.begin();
  try {
    let dtsBase = 0;
    let lastDts = 0;
    let lastDuration = 0;
    for (const p of plans) {
      const index = p.source.parsed.index;
      const d = index.data;
      const firstDts = d.dts[p.start]!;
      let i = p.start;
      while (i <= p.end) {
        let j = i;
        let bytes = d.sizes[i]!;
        while (j + 1 <= p.end && bytes + d.sizes[j + 1]! <= WRITE_BATCH_BYTES) {
          j++;
          bytes += d.sizes[j]!;
        }
        const range = index.byteRange(i, j);
        const buf = await p.source.reader.read(range.offset, range.length);
        for (let k = i; k <= j; k++) {
          const off = d.offsets[k]! - range.offset;
          lastDts = dtsBase + (d.dts[k]! - firstDts);
          lastDuration = d.durations[k]!;
          await writer.addSample(buf.subarray(off, off + d.sizes[k]!), lastDts, dtsBase + (d.cts[k]! - firstDts), lastDuration, index.isKeyframe(k));
        }
        progress(Math.min(0.99, writer.bytesWritten / Math.max(1, totalBytes)), `${(writer.bytesWritten / 1048576).toFixed(0)} of ${(totalBytes / 1048576).toFixed(0)} MiB`);
        i = j + 1;
      }
      dtsBase = lastDts + lastDuration;
    }
    const bytes = await writer.finish(first.parsed.codec, first.parsed.timescale);
    progress(1, 'Done');
    return { bytes, warnings: plan.warnings };
  } catch (e) {
    await writer.abort();
    throw e;
  }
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
