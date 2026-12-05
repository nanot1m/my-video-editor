import {
  MAX_TRACKS,
  clipDurationUs,
  clipEndUs,
  findClip,
  fitTransform,
  newId,
  newTrack,
  type CanvasSettings,
  type Clip,
  type Timeline,
  type Track,
  type Transform,
} from './model';
import { clipIndexAt } from './mapping';

/** Minimum clip length. Prevents zero-length clips that would never present a frame. */
export const MIN_CLIP_US = 1000;

function replaceTrack(t: Timeline, index: number, track: Track): Timeline {
  const tracks = [...t.tracks];
  tracks[index] = track;
  return { ...t, tracks };
}

function sortClips(clips: Clip[]): Clip[] {
  return [...clips].sort((a, b) => a.timelineStartUs - b.timelineStartUs);
}

/** Closes gaps so each clip starts where the previous one ends. */
function ripple(clips: Clip[]): Clip[] {
  let time = 0;
  return sortClips(clips).map((c) => {
    const nc = { ...c, timelineStartUs: time };
    time += clipDurationUs(nc);
    return nc;
  });
}

/** Shifts a clip so it doesn't overlap neighbours; returns null if it can't fit. */
function resolveOverlap(clips: Clip[], clip: Clip): number | null {
  const others = clips.filter((c) => c.id !== clip.id);
  const dur = clipDurationUs(clip);
  let start = Math.max(0, clip.timelineStartUs);
  for (let attempts = 0; attempts < others.length + 1; attempts++) {
    const hit = others.find((o) => start < clipEndUs(o) && start + dur > o.timelineStartUs);
    if (!hit) return start;
    const before = hit.timelineStartUs - dur;
    const after = clipEndUs(hit);
    const otherBefore = others.filter((o) => o !== hit).some((o) => before < clipEndUs(o) && before + dur > o.timelineStartUs);
    start = before >= 0 && !otherBefore && Math.abs(before - clip.timelineStartUs) <= Math.abs(after - clip.timelineStartUs) ? before : after;
  }
  return null;
}

export interface SourceDims {
  width: number;
  height: number;
}

/** Appends at the end of a track (or at `atUs` if given) with a fit-to-canvas transform. */
export function addClip(
  t: Timeline,
  trackIndex: number,
  sourceId: string,
  sourceDurationUs: number,
  dims: SourceDims,
  atUs?: number,
): Timeline {
  const track = t.tracks[trackIndex];
  if (!track) return t;
  const last = track.clips[track.clips.length - 1];
  const clip: Clip = {
    id: newId(),
    sourceId,
    timelineStartUs: atUs ?? (last ? clipEndUs(last) : 0),
    sourceInUs: 0,
    sourceOutUs: sourceDurationUs,
    playbackRate: 1,
    transform: fitTransform(dims.width, dims.height, t.canvas),
  };
  const start = resolveOverlap(track.clips, clip);
  if (start === null) return t;
  clip.timelineStartUs = start;
  return replaceTrack(t, trackIndex, { ...track, clips: sortClips([...track.clips, clip]) });
}

export function addTrack(t: Timeline): Timeline {
  if (t.tracks.length >= MAX_TRACKS) return t;
  return { ...t, tracks: [...t.tracks, newTrack(`V${t.tracks.length + 1}`)] };
}

export function removeTrack(t: Timeline, trackIndex: number): Timeline {
  if (t.tracks.length <= 1 || !t.tracks[trackIndex]) return t;
  return { ...t, tracks: t.tracks.filter((_, i) => i !== trackIndex) };
}

export function setTrackVisible(t: Timeline, trackIndex: number, visible: boolean): Timeline {
  const track = t.tracks[trackIndex];
  if (!track || track.visible === visible) return t;
  return replaceTrack(t, trackIndex, { ...track, visible });
}

/** Splits every clip under t, or only `clipId` if given. */
export function splitAt(t: Timeline, timeUs: number, clipId?: string): Timeline {
  let out = t;
  t.tracks.forEach((track, ti) => {
    const i = clipIndexAt(track, timeUs);
    if (i < 0) return;
    const c = track.clips[i]!;
    if (clipId && c.id !== clipId) return;
    const local = timeUs - c.timelineStartUs;
    if (local < MIN_CLIP_US || clipEndUs(c) - timeUs < MIN_CLIP_US) return;
    const splitSource = c.sourceInUs + Math.round(local * c.playbackRate);
    const left: Clip = { ...c, sourceOutUs: splitSource };
    const right: Clip = { ...c, id: newId(), sourceInUs: splitSource, timelineStartUs: timeUs };
    const clips = [...track.clips.slice(0, i), left, right, ...track.clips.slice(i + 1)];
    out = replaceTrack(out, ti, { ...out.tracks[ti]!, clips });
  });
  return out;
}

/** Removes a clip and leaves a gap. */
export function deleteClip(t: Timeline, clipId: string): Timeline {
  const f = findClip(t, clipId);
  if (!f) return t;
  return replaceTrack(t, f.trackIndex, { ...f.track, clips: f.track.clips.filter((c) => c.id !== clipId) });
}

/** Removes a clip and shifts the rest of its track left to close the gap. */
export function rippleDeleteClip(t: Timeline, clipId: string): Timeline {
  const f = findClip(t, clipId);
  if (!f) return t;
  const dur = clipDurationUs(f.clip);
  const clips = f.track.clips
    .filter((c) => c.id !== clipId)
    .map((c) => (c.timelineStartUs > f.clip.timelineStartUs ? { ...c, timelineStartUs: c.timelineStartUs - dur } : c));
  return replaceTrack(t, f.trackIndex, { ...f.track, clips });
}

/** Removes [startUs, endUs) from every track and closes the gap. */
export function deleteRange(t: Timeline, startUs: number, endUs: number): Timeline {
  if (endUs <= startUs) return t;
  const span = endUs - startUs;
  const tracks = t.tracks.map((track) => {
    const out: Clip[] = [];
    for (const c of track.clips) {
      const cs = c.timelineStartUs;
      const ce = clipEndUs(c);
      if (ce <= startUs) {
        out.push(c);
        continue;
      }
      if (cs >= endUs) {
        out.push({ ...c, timelineStartUs: cs - span });
        continue;
      }
      if (cs < startUs) {
        const keep = { ...c, sourceOutUs: c.sourceInUs + Math.round((startUs - cs) * c.playbackRate) };
        if (clipDurationUs(keep) >= MIN_CLIP_US) out.push(keep);
      }
      if (ce > endUs) {
        const keep: Clip = {
          ...c,
          id: cs < startUs ? newId() : c.id,
          sourceInUs: c.sourceInUs + Math.round((endUs - cs) * c.playbackRate),
          timelineStartUs: startUs,
        };
        if (clipDurationUs(keep) >= MIN_CLIP_US) out.push(keep);
      }
    }
    return { ...track, clips: out };
  });
  return { ...t, tracks };
}

export type TrimEdge = 'in' | 'out';

/**
 * Moves a clip edge to a new timeline time, changing the clip's source range. The in edge keeps the
 * clip's content anchored in time; neither edge may cross a neighbouring clip or the source bounds.
 */
export function trimClip(t: Timeline, clipId: string, edge: TrimEdge, newTimelineUs: number, sourceDurationUs: number): Timeline {
  const f = findClip(t, clipId);
  if (!f) return t;
  const { clip: c, track, clipIndex } = f;
  let nc: Clip;
  if (edge === 'in') {
    const prev = track.clips[clipIndex - 1];
    const minStart = prev ? clipEndUs(prev) : 0;
    const newStart = Math.max(minStart, Math.min(clipEndUs(c) - MIN_CLIP_US, newTimelineUs));
    let delta = Math.round((newStart - c.timelineStartUs) * c.playbackRate);
    const newIn = Math.max(0, c.sourceInUs + delta);
    delta = newIn - c.sourceInUs;
    nc = { ...c, sourceInUs: newIn, timelineStartUs: c.timelineStartUs + Math.round(delta / c.playbackRate) };
  } else {
    const next = track.clips[clipIndex + 1];
    const maxEnd = next ? next.timelineStartUs : Infinity;
    const newEnd = Math.min(maxEnd, Math.max(c.timelineStartUs + MIN_CLIP_US, newTimelineUs));
    const delta = Math.round((newEnd - clipEndUs(c)) * c.playbackRate);
    const newOut = Math.min(sourceDurationUs, Math.max(c.sourceInUs + MIN_CLIP_US, c.sourceOutUs + delta));
    nc = { ...c, sourceOutUs: newOut };
  }
  if (nc.sourceInUs === c.sourceInUs && nc.sourceOutUs === c.sourceOutUs && nc.timelineStartUs === c.timelineStartUs) return t;
  const clips = [...track.clips];
  clips[clipIndex] = nc;
  return replaceTrack(t, f.trackIndex, { ...track, clips });
}

/** Moves a clip to a track and start time, nudging it to the nearest free slot. */
export function moveClip(t: Timeline, clipId: string, toTrackIndex: number, newStartUs: number): Timeline {
  const f = findClip(t, clipId);
  const target = t.tracks[toTrackIndex];
  if (!f || !target) return t;
  const moved: Clip = { ...f.clip, timelineStartUs: Math.max(0, Math.round(newStartUs)) };
  const start = resolveOverlap(toTrackIndex === f.trackIndex ? f.track.clips : target.clips, moved);
  if (start === null) return t;
  moved.timelineStartUs = start;
  if (toTrackIndex === f.trackIndex && start === f.clip.timelineStartUs) return t;
  let out = replaceTrack(t, f.trackIndex, { ...f.track, clips: f.track.clips.filter((c) => c.id !== clipId) });
  const dest = out.tracks[toTrackIndex]!;
  return replaceTrack(out, toTrackIndex, { ...dest, clips: sortClips([...dest.clips, moved]) });
}

export function setTransform(t: Timeline, clipId: string, transform: Transform): Timeline {
  const f = findClip(t, clipId);
  if (!f) return t;
  const tr = f.clip.transform;
  if (tr.x === transform.x && tr.y === transform.y && tr.width === transform.width && tr.height === transform.height && tr.opacity === transform.opacity) return t;
  const clips = [...f.track.clips];
  clips[f.clipIndex] = { ...f.clip, transform: { ...transform } };
  return replaceTrack(t, f.trackIndex, { ...f.track, clips });
}

/** Changes canvas settings and scales every placement proportionally so layouts survive a resize. */
export function setCanvas(t: Timeline, canvas: CanvasSettings): Timeline {
  const prev = t.canvas;
  if (prev.width === canvas.width && prev.height === canvas.height && prev.fps === canvas.fps) return t;
  const sx = canvas.width / prev.width;
  const sy = canvas.height / prev.height;
  const tracks = t.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((c) => ({
      ...c,
      transform: {
        ...c.transform,
        x: Math.round(c.transform.x * sx),
        y: Math.round(c.transform.y * sy),
        width: Math.max(1, Math.round(c.transform.width * sx)),
        height: Math.max(1, Math.round(c.transform.height * sy)),
      },
    })),
  }));
  return { tracks, canvas: { ...canvas } };
}

/** Candidate snap points: clip edges on every track plus the playhead. */
export function snapPoints(t: Timeline, excludeClipId: string | null, playheadUs: number): number[] {
  const pts = [0, playheadUs];
  for (const track of t.tracks) for (const c of track.clips) if (c.id !== excludeClipId) pts.push(c.timelineStartUs, clipEndUs(c));
  return pts;
}

export function snapTime(timeUs: number, points: number[], toleranceUs: number): number {
  let best = timeUs;
  let bestDist = toleranceUs;
  for (const p of points) {
    const d = Math.abs(p - timeUs);
    if (d < bestDist) {
      best = p;
      bestDist = d;
    }
  }
  return best;
}

export { ripple as rippleTrack };
