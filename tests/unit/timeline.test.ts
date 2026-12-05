import { describe, expect, it } from 'vitest';
import { clipEndUs, emptyTimeline, fitTransform, timelineDurationUs, type Timeline } from '../../src/timeline/model';
import { activeClipsAt, sourceToTimeline, trackTimeToSource } from '../../src/timeline/mapping';
import {
  addClip,
  addTrack,
  deleteClip,
  deleteRange,
  moveClip,
  rippleDeleteClip,
  setCanvas,
  setTransform,
  snapTime,
  splitAt,
  trimClip,
} from '../../src/timeline/ops';
import { History } from '../../src/timeline/history';

const SRC = 10_000_000;
const DIMS = { width: 1920, height: 1080 };

function base(): Timeline {
  return addClip(emptyTimeline(), 0, 'src', SRC, DIMS);
}

describe('placement', () => {
  it('fits sources inside the canvas, centered', () => {
    expect(fitTransform(1920, 1080, { width: 1280, height: 720, fps: 30 })).toEqual({ x: 0, y: 0, width: 1280, height: 720, opacity: 1 });
    expect(fitTransform(1080, 1920, { width: 1920, height: 1080, fps: 30 })).toEqual({ x: 656, y: 0, width: 608, height: 1080, opacity: 1 });
  });

  it('appends clips end to end and nudges overlapping placements to a free slot', () => {
    let t = base();
    t = addClip(t, 0, 'src', 2_000_000, DIMS);
    expect(t.tracks[0]!.clips[1]!.timelineStartUs).toBe(SRC);
    t = addClip(t, 0, 'src', 1_000_000, DIMS, 5_000_000);
    expect(t.tracks[0]!.clips.length).toBe(3);
    const starts = t.tracks[0]!.clips.map((c) => c.timelineStartUs);
    expect(starts).toEqual([0, SRC, SRC + 2_000_000]);
  });

  it('caps the track count', () => {
    let t = emptyTimeline();
    for (let i = 0; i < 10; i++) t = addTrack(t);
    expect(t.tracks.length).toBe(4);
  });
});

describe('mapping', () => {
  it('maps track time into source time and reports active clips per track', () => {
    let t = base();
    t = splitAt(t, 4_000_000);
    t = rippleDeleteClip(t, t.tracks[0]!.clips[0]!.id);
    const track = t.tracks[0]!;
    expect(track.clips.length).toBe(1);
    expect(track.clips[0]!.timelineStartUs).toBe(0);
    const pos = trackTimeToSource(track, 1_500_000)!;
    expect(pos.sourceTimeUs).toBe(5_500_000);
    expect(sourceToTimeline(pos.clip, 5_500_000)).toBe(1_500_000);
    expect(trackTimeToSource(track, 7_000_000)).toBeNull();
    t = addTrack(t);
    t = addClip(t, 1, 'src', 1_000_000, DIMS, 2_000_000);
    expect(activeClipsAt(t, 2_500_000).map((a) => a.trackIndex)).toEqual([0, 1]);
    expect(activeClipsAt(t, 3_500_000).map((a) => a.trackIndex)).toEqual([0]);
    expect(timelineDurationUs(t)).toBe(6_000_000);
  });

  it('respects playback rate', () => {
    const t = base();
    const c = { ...t.tracks[0]!.clips[0]!, sourceOutUs: 4_000_000, playbackRate: 2 };
    const t2: Timeline = { ...t, tracks: [{ ...t.tracks[0]!, clips: [c] }] };
    expect(timelineDurationUs(t2)).toBe(2_000_000);
    expect(trackTimeToSource(t2.tracks[0]!, 1_000_000)!.sourceTimeUs).toBe(2_000_000);
  });
});

describe('editing', () => {
  it('splits at the playhead into two contiguous clips', () => {
    const t = splitAt(base(), 3_000_000);
    const [a, b] = t.tracks[0]!.clips as [Timeline['tracks'][0]['clips'][0], Timeline['tracks'][0]['clips'][0]];
    expect(a.sourceOutUs).toBe(3_000_000);
    expect(b.sourceInUs).toBe(3_000_000);
    expect(b.timelineStartUs).toBe(clipEndUs(a));
    expect(timelineDurationUs(t)).toBe(SRC);
    expect(a.id).not.toBe(b.id);
    const same = base();
    expect(splitAt(same, 0)).toBe(same);
  });

  it('delete leaves a gap; ripple delete closes it', () => {
    let t = splitAt(base(), 5_000_000);
    const first = t.tracks[0]!.clips[0]!.id;
    const gap = deleteClip(t, first);
    expect(gap.tracks[0]!.clips[0]!.timelineStartUs).toBe(5_000_000);
    expect(activeClipsAt(gap, 1_000_000)).toEqual([]);
    const rippled = rippleDeleteClip(t, first);
    expect(rippled.tracks[0]!.clips[0]!.timelineStartUs).toBe(0);
  });

  it('deletes a range across tracks and shifts later clips', () => {
    let t = splitAt(base(), 5_000_000);
    t = addTrack(t);
    t = addClip(t, 1, 'src', 1_000_000, DIMS, 7_000_000);
    t = deleteRange(t, 4_000_000, 6_000_000);
    expect(timelineDurationUs(t)).toBe(8_000_000);
    expect(t.tracks[0]!.clips[1]!.sourceInUs).toBe(6_000_000);
    expect(t.tracks[0]!.clips[1]!.timelineStartUs).toBe(4_000_000);
    expect(t.tracks[1]!.clips[0]!.timelineStartUs).toBe(5_000_000);
  });

  it('trims edges without crossing neighbours or source bounds', () => {
    let t = splitAt(base(), 5_000_000);
    const [a, b] = t.tracks[0]!.clips.map((c) => c.id) as [string, string];
    t = trimClip(t, a, 'out', 4_000_000, SRC);
    expect(t.tracks[0]!.clips[0]!.sourceOutUs).toBe(4_000_000);
    expect(t.tracks[0]!.clips[1]!.timelineStartUs).toBe(5_000_000);
    t = trimClip(t, a, 'out', 9_000_000, SRC);
    expect(clipEndUs(t.tracks[0]!.clips[0]!)).toBe(5_000_000);
    t = trimClip(t, b, 'in', 6_000_000, SRC);
    expect(t.tracks[0]!.clips[1]!.sourceInUs).toBe(6_000_000);
    expect(t.tracks[0]!.clips[1]!.timelineStartUs).toBe(6_000_000);
    t = trimClip(t, b, 'in', 1_000_000, SRC);
    expect(t.tracks[0]!.clips[1]!.timelineStartUs).toBe(5_000_000);
    expect(t.tracks[0]!.clips[1]!.sourceInUs).toBe(5_000_000);
  });

  it('moves clips across tracks and resolves overlaps', () => {
    let t = splitAt(base(), 5_000_000);
    t = addTrack(t);
    const b = t.tracks[0]!.clips[1]!.id;
    t = moveClip(t, b, 1, 1_000_000);
    expect(t.tracks[0]!.clips.length).toBe(1);
    expect(t.tracks[1]!.clips[0]!.timelineStartUs).toBe(1_000_000);
    const a = t.tracks[0]!.clips[0]!.id;
    t = moveClip(t, a, 1, 2_000_000);
    expect(t.tracks[1]!.clips.map((c) => c.timelineStartUs)).toEqual([1_000_000, 6_000_000]);
  });

  it('updates transforms and rescales on canvas change', () => {
    let t = base();
    const id = t.tracks[0]!.clips[0]!.id;
    t = setTransform(t, id, { x: 100, y: 50, width: 960, height: 540, opacity: 0.5 });
    t = setCanvas(t, { width: 1280, height: 720, fps: 60 });
    const tr = t.tracks[0]!.clips[0]!.transform;
    expect(tr).toEqual({ x: 67, y: 33, width: 640, height: 360, opacity: 0.5 });
    expect(t.canvas.fps).toBe(60);
  });

  it('snaps within tolerance', () => {
    expect(snapTime(1_020_000, [0, 1_000_000, 5_000_000], 50_000)).toBe(1_000_000);
    expect(snapTime(1_200_000, [0, 1_000_000], 50_000)).toBe(1_200_000);
  });
});

describe('History', () => {
  it('undoes and redoes', () => {
    const h = new History<number>(0);
    h.push(1);
    h.push(2);
    expect(h.undo()).toBe(1);
    expect(h.undo()).toBe(0);
    expect(h.redo()).toBe(1);
    h.push(5);
    expect(h.canRedo).toBe(false);
  });
});
