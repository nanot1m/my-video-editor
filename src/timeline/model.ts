/** Placement of a clip on the project canvas, in project pixels. */
export interface Transform {
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
}

export interface Clip {
  id: string;
  sourceId: string;
  timelineStartUs: number;
  sourceInUs: number;
  sourceOutUs: number;
  playbackRate: number;
  transform: Transform;
  /** Clips sharing a groupId are edited together unless unlinked. */
  groupId?: string;
  /** Linear gain for the clip's audio (attached or on an audio lane). */
  gain: number;
  /** Video clips play their source's audio while this is true; detaching moves it to an audio lane. */
  attachedAudio?: boolean;
}

export type TrackKind = 'video' | 'audio';

export interface Track {
  id: string;
  name: string;
  kind: TrackKind;
  visible: boolean;
  muted: boolean;
  /** Linear track volume, 0–2. */
  volume: number;
  /** Sorted by start, non-overlapping. Gaps are allowed. */
  clips: Clip[];
}

export interface CanvasSettings {
  width: number;
  height: number;
  fps: number;
}

/** tracks[0] is the bottom layer; later tracks composite on top. */
export interface Timeline {
  tracks: Track[];
  canvas: CanvasSettings;
}

export interface SourceAudioRef {
  codec: string;
  sampleRate: number;
  channels: number;
  durationUs: number;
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
  audio?: SourceAudioRef;
  /** The container has audio even if none of it is decodable here. */
  hasAudio?: boolean;
}

export const MAX_TRACKS = 4;

export const CANVAS_PRESETS: Array<{ label: string; width: number; height: number }> = [
  { label: '1080p (1920×1080)', width: 1920, height: 1080 },
  { label: '720p (1280×720)', width: 1280, height: 720 },
  { label: '4K (3840×2160)', width: 3840, height: 2160 },
  { label: 'Vertical (1080×1920)', width: 1080, height: 1920 },
  { label: 'Square (1080×1080)', width: 1080, height: 1080 },
];

export function emptyTimeline(canvas: CanvasSettings = { width: 1920, height: 1080, fps: 30 }): Timeline {
  return { tracks: [newTrack('V1', 'video'), newTrack('A1', 'audio')], canvas };
}

export function newTrack(name: string, kind: TrackKind): Track {
  return { id: newId(), name, kind, visible: true, muted: false, volume: 1, clips: [] };
}

export function tracksOfKind(t: Timeline, kind: TrackKind): Array<{ track: Track; index: number }> {
  return t.tracks.map((track, index) => ({ track, index })).filter((x) => x.track.kind === kind);
}

export function groupMembers(t: Timeline, clipId: string): Clip[] {
  const f = findClip(t, clipId);
  if (!f) return [];
  if (!f.clip.groupId) return [f.clip];
  return allClips(t).filter((c) => c.groupId === f.clip.groupId);
}

export function clipDurationUs(c: Clip): number {
  return Math.round((c.sourceOutUs - c.sourceInUs) / c.playbackRate);
}

export function clipEndUs(c: Clip): number {
  return c.timelineStartUs + clipDurationUs(c);
}

export function trackEndUs(t: Track): number {
  const last = t.clips[t.clips.length - 1];
  return last ? clipEndUs(last) : 0;
}

export function timelineDurationUs(t: Timeline): number {
  let end = 0;
  for (const tr of t.tracks) end = Math.max(end, trackEndUs(tr));
  return end;
}

export function allClips(t: Timeline): Clip[] {
  return t.tracks.flatMap((tr) => tr.clips);
}

export function findClip(t: Timeline, clipId: string): { track: Track; trackIndex: number; clip: Clip; clipIndex: number } | null {
  for (let ti = 0; ti < t.tracks.length; ti++) {
    const track = t.tracks[ti]!;
    const ci = track.clips.findIndex((c) => c.id === clipId);
    if (ci >= 0) return { track, trackIndex: ti, clip: track.clips[ci]!, clipIndex: ci };
  }
  return null;
}

/** Largest centered rectangle with the source aspect that fits the canvas. */
export function fitTransform(sourceW: number, sourceH: number, canvas: CanvasSettings): Transform {
  if (sourceW <= 0 || sourceH <= 0) return { x: 0, y: 0, width: canvas.width, height: canvas.height, opacity: 1 };
  const scale = Math.min(canvas.width / sourceW, canvas.height / sourceH);
  const width = Math.round(sourceW * scale);
  const height = Math.round(sourceH * scale);
  return { x: Math.round((canvas.width - width) / 2), y: Math.round((canvas.height - height) / 2), width, height, opacity: 1 };
}

export function isFullFrame(tr: Transform, canvas: CanvasSettings): boolean {
  return tr.x === 0 && tr.y === 0 && tr.width === canvas.width && tr.height === canvas.height && tr.opacity === 1;
}

export function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
