export interface Clip {
  id: string;
  sourceId: string;
  timelineStartUs: number;
  sourceInUs: number;
  sourceOutUs: number;
  playbackRate: number;
}

export interface SourceRef {
  id: string;
  name: string;
  size: number;
  lastModified: number;
  durationUs: number;
  width: number;
  height: number;
  codec: string;
}

/** Clips are kept sorted and contiguous: each clip starts where the previous one ends. */
export interface Timeline {
  clips: Clip[];
}

export function clipDurationUs(c: Clip): number {
  return Math.round((c.sourceOutUs - c.sourceInUs) / c.playbackRate);
}

export function clipEndUs(c: Clip): number {
  return c.timelineStartUs + clipDurationUs(c);
}

export function timelineDurationUs(t: Timeline): number {
  const last = t.clips[t.clips.length - 1];
  return last ? clipEndUs(last) : 0;
}

export function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
