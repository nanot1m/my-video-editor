import { clipDurationUs, clipEndUs, newId, type Clip, type Timeline } from './model';
import { clipIndexAt } from './mapping';

/** Minimum clip length. Prevents zero-length clips that would never present a frame. */
export const MIN_CLIP_US = 1000;

function relayout(clips: Clip[]): Clip[] {
  let t = 0;
  return clips.map((c) => {
    const nc = { ...c, timelineStartUs: t };
    t += clipDurationUs(nc);
    return nc;
  });
}

export function appendClip(t: Timeline, sourceId: string, sourceDurationUs: number): Timeline {
  const clip: Clip = {
    id: newId(),
    sourceId,
    timelineStartUs: 0,
    sourceInUs: 0,
    sourceOutUs: sourceDurationUs,
    playbackRate: 1,
  };
  return { clips: relayout([...t.clips, clip]) };
}

export function splitAt(t: Timeline, timeUs: number): Timeline {
  const i = clipIndexAt(t, timeUs);
  if (i < 0) return t;
  const c = t.clips[i]!;
  const local = timeUs - c.timelineStartUs;
  if (local < MIN_CLIP_US || clipEndUs(c) - timeUs < MIN_CLIP_US) return t;
  const splitSource = c.sourceInUs + Math.round(local * c.playbackRate);
  const left: Clip = { ...c, sourceOutUs: splitSource };
  const right: Clip = { ...c, id: newId(), sourceInUs: splitSource };
  const clips = [...t.clips.slice(0, i), left, right, ...t.clips.slice(i + 1)];
  return { clips: relayout(clips) };
}

export function deleteClip(t: Timeline, clipId: string): Timeline {
  const clips = t.clips.filter((c) => c.id !== clipId);
  if (clips.length === t.clips.length) return t;
  return { clips: relayout(clips) };
}

/** Removes [startUs, endUs) from the timeline and closes the gap. */
export function deleteRange(t: Timeline, startUs: number, endUs: number): Timeline {
  if (endUs <= startUs) return t;
  const out: Clip[] = [];
  for (const c of t.clips) {
    const cs = c.timelineStartUs;
    const ce = clipEndUs(c);
    if (ce <= startUs || cs >= endUs) {
      out.push(c);
      continue;
    }
    if (cs < startUs) {
      const keep = { ...c, sourceOutUs: c.sourceInUs + Math.round((startUs - cs) * c.playbackRate) };
      if (clipDurationUs(keep) >= MIN_CLIP_US) out.push(keep);
    }
    if (ce > endUs) {
      const keep = { ...c, id: cs < startUs ? newId() : c.id, sourceInUs: c.sourceInUs + Math.round((endUs - cs) * c.playbackRate) };
      if (clipDurationUs(keep) >= MIN_CLIP_US) out.push(keep);
    }
  }
  return { clips: relayout(out) };
}

export type TrimEdge = 'in' | 'out';

/**
 * Moves a clip edge to a new timeline time. The clip's source range changes; following clips ripple.
 * Trimming is clamped to the source bounds [0, sourceDurationUs] and to MIN_CLIP_US.
 */
export function trimClip(t: Timeline, clipId: string, edge: TrimEdge, newTimelineUs: number, sourceDurationUs: number): Timeline {
  const i = t.clips.findIndex((c) => c.id === clipId);
  if (i < 0) return t;
  const c = t.clips[i]!;
  let nc: Clip;
  if (edge === 'in') {
    const delta = Math.round((newTimelineUs - c.timelineStartUs) * c.playbackRate);
    const newIn = Math.max(0, Math.min(c.sourceOutUs - MIN_CLIP_US, c.sourceInUs + delta));
    nc = { ...c, sourceInUs: newIn };
  } else {
    const delta = Math.round((newTimelineUs - clipEndUs(c)) * c.playbackRate);
    const newOut = Math.min(sourceDurationUs, Math.max(c.sourceInUs + MIN_CLIP_US, c.sourceOutUs + delta));
    nc = { ...c, sourceOutUs: newOut };
  }
  if (nc.sourceInUs === c.sourceInUs && nc.sourceOutUs === c.sourceOutUs) return t;
  const clips = [...t.clips];
  clips[i] = nc;
  return { clips: relayout(clips) };
}

export function moveClip(t: Timeline, clipId: string, toIndex: number): Timeline {
  const from = t.clips.findIndex((c) => c.id === clipId);
  if (from < 0) return t;
  const clips = [...t.clips];
  const [c] = clips.splice(from, 1);
  clips.splice(Math.max(0, Math.min(clips.length, toIndex)), 0, c!);
  return { clips: relayout(clips) };
}
