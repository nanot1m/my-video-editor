import {
  MAX_TRACKS,
  allClips,
  clipDurationUs,
  clipEndUs,
  findClip,
  fitTransform,
  groupMembers,
  newId,
  newTrack,
  tracksOfKind,
  type CanvasSettings,
  type Clip,
  type SourceRef,
  type Timeline,
  type Track,
  type TrackKind,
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
  extra: Partial<Pick<Clip, 'groupId' | 'sourceInUs' | 'sourceOutUs' | 'attachedAudio'>> = {},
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
    transform: track.kind === 'video' ? fitTransform(dims.width, dims.height, t.canvas) : { x: 0, y: 0, width: 0, height: 0, opacity: 1 },
    gain: 1,
    ...extra,
  };
  const start = resolveOverlap(track.clips, clip);
  if (start === null) return t;
  clip.timelineStartUs = start;
  return replaceTrack(t, trackIndex, { ...track, clips: sortClips([...track.clips, clip]) });
}

/**
 * Adds a source to a track. On a video lane the clip carries its audio (attached); on an audio lane
 * only the source's audio is added.
 */
export function addSourceClips(t: Timeline, trackIndex: number, src: SourceRef, atUs?: number): Timeline {
  const track = t.tracks[trackIndex];
  if (!track) return t;
  const dims = { width: src.width, height: src.height };
  if (track.kind === 'audio') {
    if (!src.audio) return t;
    return addClip(t, trackIndex, src.id, src.audio.durationUs, dims, atUs);
  }
  return addClip(t, trackIndex, src.id, src.durationUs, dims, atUs, { attachedAudio: !!src.audio });
}

/** Puts an audio clip on the first audio lane with room at `atUs`, creating a lane if needed and allowed. */
function placeAudio(t: Timeline, src: SourceRef, tag: string, atUs: number, inUs: number, outUs: number, gain = 1): Timeline {
  if (outUs <= inUs) return t;
  const dims = { width: src.width, height: src.height };
  const extra = { groupId: tag, sourceInUs: inUs, sourceOutUs: outUs };
  const attempt = (tl: Timeline, index: number): Timeline | null => {
    const next = addClip(tl, index, src.id, outUs, dims, atUs, extra);
    const placed = next.tracks[index]!.clips.find((c) => c.groupId === tag);
    if (!placed || placed.timelineStartUs !== atUs) return null;
    const clips = next.tracks[index]!.clips.map((c) => (c.id === placed.id ? { ...stripGroup(c), gain } : c));
    return replaceTrack(next, index, { ...next.tracks[index]!, clips });
  };
  for (const { index } of tracksOfKind(t, 'audio')) {
    const r = attempt(t, index);
    if (r) return r;
  }
  const withLane = addTrack(t, 'audio');
  if (withLane === t) return t;
  const lastLane = tracksOfKind(withLane, 'audio').pop()!;
  return attempt(withLane, lastLane.index) ?? t;
}

function stripGroup(c: Clip): Clip {
  const { groupId: _g, ...rest } = c;
  return rest;
}

/** Moves a video clip's attached audio onto an audio lane as an independent clip. */
export function detachAudio(t: Timeline, clipId: string, src: SourceRef): Timeline {
  const f = findClip(t, clipId);
  if (!f || f.track.kind !== 'video' || !f.clip.attachedAudio || !src.audio) return t;
  const v = f.clip;
  const outUs = Math.min(v.sourceOutUs, src.audio.durationUs);
  const placed = placeAudio(t, src, `detach:${v.id}`, v.timelineStartUs, v.sourceInUs, outUs, v.gain);
  if (placed === t) return t;
  const g = findClip(placed, clipId)!;
  const clips = [...g.track.clips];
  clips[g.clipIndex] = { ...v, attachedAudio: false };
  return replaceTrack(placed, g.trackIndex, { ...g.track, clips });
}

/** Turns a video clip's own audio on or off without creating clips. */
export function setClipAudio(t: Timeline, clipId: string, attached: boolean): Timeline {
  const f = findClip(t, clipId);
  if (!f || f.track.kind !== 'video' || (f.clip.attachedAudio ?? false) === attached) return t;
  const clips = [...f.track.clips];
  clips[f.clipIndex] = { ...f.clip, attachedAudio: attached };
  return replaceTrack(t, f.trackIndex, { ...f.track, clips });
}

/**
 * Video clips of `src` imported while its audio was unknown or undecodable get attached audio now,
 * unless audio from that source already sits on an audio lane (linked or detached).
 */
export function attachMissingAudio(t: Timeline, src: SourceRef): Timeline {
  if (!src.audio) return t;
  let out = t;
  const audioClips = allClips(out).filter((c) => findClip(out, c.id)!.track.kind === 'audio');
  const sourceOnLane = audioClips.some((a) => a.sourceId === src.id);
  for (const { track, index } of tracksOfKind(t, 'video')) {
    const clips = track.clips.map((v) => {
      if (v.sourceId !== src.id || v.attachedAudio === true) return v;
      const hasPartner = !!v.groupId && audioClips.some((a) => a.groupId === v.groupId);
      if (hasPartner || sourceOnLane) return v.attachedAudio === undefined ? { ...v, attachedAudio: false } : v;
      return { ...v, attachedAudio: true };
    });
    if (clips.some((c, i) => c !== track.clips[i])) out = replaceTrack(out, index, { ...out.tracks[index]!, clips });
  }
  return out;
}

export function addTrack(t: Timeline, kind: TrackKind = 'video'): Timeline {
  const same = tracksOfKind(t, kind);
  if (same.length >= MAX_TRACKS) return t;
  const name = `${kind === 'video' ? 'V' : 'A'}${same.length + 1}`;
  const tracks = [...t.tracks];
  // Keep video tracks before audio tracks so lane order stays stable.
  const insertAt = kind === 'video' ? (same[same.length - 1]?.index ?? -1) + 1 : tracks.length;
  tracks.splice(insertAt, 0, newTrack(name, kind));
  return { ...t, tracks };
}

export function removeTrack(t: Timeline, trackIndex: number): Timeline {
  const track = t.tracks[trackIndex];
  if (!track || tracksOfKind(t, track.kind).length <= 1) return t;
  return { ...t, tracks: t.tracks.filter((_, i) => i !== trackIndex) };
}

export function setTrackMuted(t: Timeline, trackIndex: number, muted: boolean): Timeline {
  const track = t.tracks[trackIndex];
  if (!track || track.muted === muted) return t;
  return replaceTrack(t, trackIndex, { ...track, muted });
}

export function setTrackVolume(t: Timeline, trackIndex: number, volume: number): Timeline {
  const track = t.tracks[trackIndex];
  const v = Math.max(0, Math.min(2, volume));
  if (!track || track.volume === v) return t;
  return replaceTrack(t, trackIndex, { ...track, volume: v });
}

export function setClipGain(t: Timeline, clipId: string, gain: number): Timeline {
  const f = findClip(t, clipId);
  const g = Math.max(0, Math.min(4, gain));
  if (!f || f.clip.gain === g) return t;
  const clips = [...f.track.clips];
  clips[f.clipIndex] = { ...f.clip, gain: g };
  return replaceTrack(t, f.trackIndex, { ...f.track, clips });
}

export function setTrackVisible(t: Timeline, trackIndex: number, visible: boolean): Timeline {
  const track = t.tracks[trackIndex];
  if (!track || track.visible === visible) return t;
  return replaceTrack(t, trackIndex, { ...track, visible });
}

/** Splits every clip under t, or only `clipId` (and its linked clips unless `linked` is false). */
export function splitAt(t: Timeline, timeUs: number, clipId?: string, linked = true): Timeline {
  const only = clipId ? new Set((linked ? groupMembers(t, clipId) : [findClip(t, clipId)?.clip]).flatMap((c) => (c ? [c.id] : []))) : null;
  let out = t;
  t.tracks.forEach((track, ti) => {
    const i = clipIndexAt(track, timeUs);
    if (i < 0) return;
    const c = track.clips[i]!;
    if (only && !only.has(c.id)) return;
    const local = timeUs - c.timelineStartUs;
    if (local < MIN_CLIP_US || clipEndUs(c) - timeUs < MIN_CLIP_US) return;
    const splitSource = c.sourceInUs + Math.round(local * c.playbackRate);
    const left: Clip = { ...c, sourceOutUs: splitSource };
    const right: Clip = { ...c, id: newId(), sourceInUs: splitSource, timelineStartUs: timeUs };
    if (c.groupId) right.groupId = `${c.groupId}:${timeUs}`;
    const clips = [...track.clips.slice(0, i), left, right, ...track.clips.slice(i + 1)];
    out = replaceTrack(out, ti, { ...out.tracks[ti]!, clips });
  });
  return out;
}

function targets(t: Timeline, clipId: string, linked: boolean): Clip[] {
  return linked ? groupMembers(t, clipId) : [findClip(t, clipId)?.clip].flatMap((c) => (c ? [c] : []));
}

/** Removes a clip (and linked clips) leaving gaps. */
export function deleteClip(t: Timeline, clipId: string, linked = true): Timeline {
  let out = t;
  for (const c of targets(t, clipId, linked)) {
    const f = findClip(out, c.id);
    if (f) out = replaceTrack(out, f.trackIndex, { ...f.track, clips: f.track.clips.filter((x) => x.id !== c.id) });
  }
  return out;
}

/** Removes a clip (and linked clips) and shifts the rest of each affected track left to close the gap. */
export function rippleDeleteClip(t: Timeline, clipId: string, linked = true): Timeline {
  let out = t;
  for (const c of targets(t, clipId, linked)) {
    const f = findClip(out, c.id);
    if (!f) continue;
    const dur = clipDurationUs(f.clip);
    const clips = f.track.clips
      .filter((x) => x.id !== c.id)
      .map((x) => (x.timelineStartUs > f.clip.timelineStartUs ? { ...x, timelineStartUs: x.timelineStartUs - dur } : x));
    out = replaceTrack(out, f.trackIndex, { ...f.track, clips });
  }
  return out;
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
export function trimClip(t: Timeline, clipId: string, edge: TrimEdge, newTimelineUs: number, sourceDurationUs: number, linked = true): Timeline {
  const members = targets(t, clipId, linked);
  if (members.length <= 1) return trimOne(t, clipId, edge, newTimelineUs, sourceDurationUs);
  // Linked clips share the edge time; the most constrained member limits them all.
  let out = t;
  let agreed = newTimelineUs;
  for (const m of members) {
    const trial = trimOne(out, m.id, edge, agreed, sourceDurationUs);
    const nc = findClip(trial, m.id)!.clip;
    agreed = edge === 'in' ? nc.timelineStartUs : clipEndUs(nc);
  }
  for (const m of members) out = trimOne(out, m.id, edge, agreed, sourceDurationUs);
  return out;
}

function trimOne(t: Timeline, clipId: string, edge: TrimEdge, newTimelineUs: number, sourceDurationUs: number): Timeline {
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

/**
 * Moves a clip to a track and start time, nudging it to the nearest free slot. Linked clips shift by
 * the same amount on their own tracks; if one of them can't fit, nothing moves.
 */
export function moveClip(t: Timeline, clipId: string, toTrackIndex: number, newStartUs: number, linked = true): Timeline {
  const f = findClip(t, clipId);
  const target = t.tracks[toTrackIndex];
  if (!f || !target || target.kind !== f.track.kind) return t;
  const members = targets(t, clipId, linked).filter((c) => c.id !== clipId);
  if (members.length === 0) return moveOne(t, clipId, toTrackIndex, newStartUs);
  let out = moveOne(t, clipId, toTrackIndex, newStartUs);
  const moved = findClip(out, clipId)!.clip;
  const delta = moved.timelineStartUs - f.clip.timelineStartUs;
  if (delta === 0 && toTrackIndex === f.trackIndex) return t;
  for (const m of members) {
    const mf = findClip(out, m.id)!;
    const next = moveOne(out, m.id, mf.trackIndex, m.timelineStartUs + delta);
    if (findClip(next, m.id)!.clip.timelineStartUs !== m.timelineStartUs + delta) return t;
    out = next;
  }
  return out;
}

function moveOne(t: Timeline, clipId: string, toTrackIndex: number, newStartUs: number): Timeline {
  const f = findClip(t, clipId);
  const target = t.tracks[toTrackIndex];
  if (!f || !target) return t;
  const moved: Clip = { ...f.clip, timelineStartUs: Math.max(0, Math.round(newStartUs)) };
  const start = resolveOverlap(toTrackIndex === f.trackIndex ? f.track.clips : target.clips, moved);
  if (start === null) return t;
  moved.timelineStartUs = start;
  if (toTrackIndex === f.trackIndex && start === f.clip.timelineStartUs) return t;
  const out = replaceTrack(t, f.trackIndex, { ...f.track, clips: f.track.clips.filter((c) => c.id !== clipId) });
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
