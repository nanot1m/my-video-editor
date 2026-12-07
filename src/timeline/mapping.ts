import { clipEndUs, type Clip, type Timeline, type Track } from './model';

export interface SourcePosition {
  clip: Clip;
  clipIndex: number;
  sourceTimeUs: number;
}

/** Index of the clip in the track containing t, or -1. A clip's end is exclusive except for the track's last clip. */
export function clipIndexAt(track: Track, timeUs: number): number {
  const clips = track.clips;
  if (clips.length === 0 || timeUs < 0) return -1;
  let lo = 0;
  let hi = clips.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = clips[mid]!;
    if (timeUs < c.timelineStartUs) hi = mid - 1;
    else if (timeUs >= clipEndUs(c)) {
      if (mid === clips.length - 1 && timeUs === clipEndUs(c)) return mid;
      lo = mid + 1;
    } else return mid;
  }
  return -1;
}

/** First clip starting at or after t, or -1. */
export function nextClipIndexAfter(track: Track, timeUs: number): number {
  const i = track.clips.findIndex((c) => c.timelineStartUs >= timeUs);
  return i;
}

export function trackTimeToSource(track: Track, timeUs: number): SourcePosition | null {
  const i = clipIndexAt(track, timeUs);
  if (i < 0) return null;
  const clip = track.clips[i]!;
  const local = Math.min(timeUs, clipEndUs(clip)) - clip.timelineStartUs;
  const sourceTimeUs = Math.min(clip.sourceOutUs, clip.sourceInUs + Math.round(local * clip.playbackRate));
  return { clip, clipIndex: i, sourceTimeUs };
}

export function sourceToTimeline(clip: Clip, sourceTimeUs: number): number {
  return clip.timelineStartUs + Math.round((sourceTimeUs - clip.sourceInUs) / clip.playbackRate);
}

/** Video clips visible at t, bottom track first. */
export function activeClipsAt(t: Timeline, timeUs: number): Array<{ trackIndex: number; clip: Clip }> {
  const out: Array<{ trackIndex: number; clip: Clip }> = [];
  t.tracks.forEach((track, trackIndex) => {
    if (!track.visible || track.kind !== 'video') return;
    const i = clipIndexAt(track, timeUs);
    if (i >= 0 && timeUs < clipEndUs(track.clips[i]!)) out.push({ trackIndex, clip: track.clips[i]! });
  });
  return out;
}
