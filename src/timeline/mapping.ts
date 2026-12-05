import { clipEndUs, type Clip, type Timeline } from './model';

export interface SourcePosition {
  clip: Clip;
  clipIndex: number;
  sourceTimeUs: number;
}

/** Index of the clip containing t, or -1. The end of the last clip maps to that clip. */
export function clipIndexAt(t: Timeline, timeUs: number): number {
  const clips = t.clips;
  if (clips.length === 0 || timeUs < 0 || timeUs > clipEndUs(clips[clips.length - 1]!)) return -1;
  let lo = 0;
  let hi = clips.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = clips[mid]!;
    if (timeUs < c.timelineStartUs) hi = mid - 1;
    else if (timeUs >= clipEndUs(c) && mid !== clips.length - 1) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export function timelineToSource(t: Timeline, timeUs: number): SourcePosition | null {
  const i = clipIndexAt(t, timeUs);
  if (i < 0) return null;
  const clip = t.clips[i]!;
  const local = Math.min(timeUs, clipEndUs(clip)) - clip.timelineStartUs;
  const sourceTimeUs = Math.min(clip.sourceOutUs, clip.sourceInUs + Math.round(local * clip.playbackRate));
  return { clip, clipIndex: i, sourceTimeUs };
}

export function sourceToTimeline(clip: Clip, sourceTimeUs: number): number {
  return clip.timelineStartUs + Math.round((sourceTimeUs - clip.sourceInUs) / clip.playbackRate);
}
