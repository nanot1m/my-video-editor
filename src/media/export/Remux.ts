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

/**
 * Stream copy applies only when the output is exactly one source's frames, unscaled, at normal speed.
 * Audio tracks may only hold the untouched linked partners of those video clips (unity gain and volume).
 */
export function copyEligible(timeline: Timeline): { ok: true; clips: Clip[] } | { ok: false; reason: string } {
  const tracks = timeline.tracks.filter((t) => t.kind === 'video' && t.visible && t.clips.length > 0);
  if (tracks.length === 0) return { ok: false, reason: 'Timeline is empty' };
  if (tracks.length > 1) return { ok: false, reason: 'more than one video track has clips' };
  const clips = tracks[0]!.clips;
  if (timeline.tracks.some((t) => t.kind === 'audio' && t.visible && !t.muted && t.clips.length > 0)) {
    return { ok: false, reason: 'there are clips on audio lanes (detached or added audio needs mixing)' };
  }
  const attached = clips.map((c) => !!c.attachedAudio && !tracks[0]!.muted);
  if (attached.some((x) => x !== attached[0])) return { ok: false, reason: 'some clips have attached audio and some do not' };
  if (attached[0] && (tracks[0]!.volume !== 1 || clips.some((c) => c.gain !== 1))) return { ok: false, reason: 'audio gain or volume was changed' };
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
  const wantAudio = eligible.clips.every((c) => c.attachedAudio) && !timeline.tracks.find((t) => t.kind === 'video' && t.clips.length)!.muted;
  const audioOk = wantAudio && plans.every((p) => p.source.parsed.audio) && plans.every((p) => sameAudio(plans[0]!.source, p.source));
  if (wantAudio && !audioOk) warnings.push('Audio was not exported (unsupported codec or mixed audio configurations).');
  let estimatedBytes = plans.reduce((a, p) => a + rangeBytes(p.source.parsed.index, p.start, p.end), 0);
  if (audioOk) for (const p of plans) estimatedBytes += audioRange(p).bytes;
  return { plans, plan: { mode: 'copy', warnings, estimatedBytes } };
}

function sameAudio(a: OpenSource, b: OpenSource): boolean {
  const x = a.parsed.audio;
  const y = b.parsed.audio;
  if (!x || !y) return false;
  const dx = x.codec.description ?? new Uint8Array(0);
  const dy = y.codec.description ?? new Uint8Array(0);
  return x.codec.codec === y.codec.codec && x.timescale === y.timescale && dx.length === dy.length && dx.every((v, i) => v === dy[i]);
}

/** AAC frames are independently decodable, so an audio cut lands on the frame containing each boundary. */
function audioRange(p: ClipPlan): { start: number; end: number; bytes: number } {
  const audio = p.source.parsed.audio!;
  const idx = audio.index;
  const vIdx = p.source.parsed.index;
  const inUs = vIdx.ptsUs(p.start);
  let maxPts = -Infinity;
  for (let i = p.start; i <= p.end; i++) maxPts = Math.max(maxPts, vIdx.ptsUs(i));
  const outUs = maxPts + vIdx.durationUsOf(vIdx.findSampleAtPts(maxPts));
  const start = idx.findSampleAtPts(Math.min(inUs, audio.durationUs - 1));
  let end = idx.findSampleAtPts(Math.max(inUs, Math.min(outUs, audio.durationUs) - 1));
  if (idx.ptsUs(end) + idx.durationUsOf(end) > outUs + 1000 && end > start) end--;
  let bytes = 0;
  for (let i = start; i <= end; i++) bytes += idx.data.sizes[i]!;
  return { start, end, bytes };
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
  writer.addVideoTrack(first.parsed.codec, first.parsed.timescale);
  const withAudio = plans.every((p) => p.clip.attachedAudio) && plans.every((p) => p.source.parsed.audio) && plans.every((p) => sameAudio(first, p.source));
  // The source's edit list already hides its codec priming; carry that offset over.
  const audioTrack = withAudio ? writer.addAudioTrack(first.parsed.audio!.codec, first.parsed.audio!.timescale, first.parsed.audio!.index.data.ptsShift) : -1;
  await writer.begin();
  try {
    let dtsBase = 0;
    let lastDts = 0;
    let lastDuration = 0;
    let audioDtsBase = 0;
    for (const p of plans) {
      const clipStartDts = dtsBase;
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
      if (withAudio) {
        const audio = p.source.parsed.audio!;
        const ar = audioRange(p);
        const ad = audio.index.data;
        const firstDts = ad.dts[ar.start]!;
        let i = ar.start;
        while (i <= ar.end) {
          let j = i;
          let bytes = ad.sizes[i]!;
          while (j + 1 <= ar.end && bytes + ad.sizes[j + 1]! <= WRITE_BATCH_BYTES) {
            j++;
            bytes += ad.sizes[j]!;
          }
          const range = audio.index.byteRange(i, j);
          const buf = await p.source.reader.read(range.offset, range.length);
          for (let k = i; k <= j; k++) {
            const off = ad.offsets[k]! - range.offset;
            await writer.addSample(buf.subarray(off, off + ad.sizes[k]!), audioDtsBase + (ad.dts[k]! - firstDts), audioDtsBase + (ad.cts[k]! - firstDts), ad.durations[k]!, true, audioTrack);
          }
          i = j + 1;
        }
        // Advance by the video duration actually copied so the next clip's audio stays aligned.
        audioDtsBase += Math.round(((dtsBase - clipStartDts) * audio.timescale) / first.parsed.timescale);
      }
    }
    const bytes = await writer.finish();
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
