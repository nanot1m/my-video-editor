import { describe, expect, it } from 'vitest';
import { clipEndUs, timelineDurationUs, type Timeline } from '../../src/timeline/model';
import { sourceToTimeline, timelineToSource } from '../../src/timeline/mapping';
import { appendClip, deleteClip, deleteRange, splitAt, trimClip } from '../../src/timeline/ops';
import { History } from '../../src/timeline/history';

const SRC = 10_000_000;

function base(): Timeline {
  return appendClip({ clips: [] }, 'src', SRC);
}

describe('timeline mapping', () => {
  it('maps timeline time into source time across clips', () => {
    let t = base();
    t = splitAt(t, 4_000_000);
    t = deleteClip(t, t.clips[0]!.id);
    expect(t.clips.length).toBe(1);
    expect(t.clips[0]!.timelineStartUs).toBe(0);
    expect(t.clips[0]!.sourceInUs).toBe(4_000_000);
    const pos = timelineToSource(t, 1_500_000)!;
    expect(pos.sourceTimeUs).toBe(5_500_000);
    expect(sourceToTimeline(pos.clip, 5_500_000)).toBe(1_500_000);
    expect(timelineToSource(t, 6_000_000)!.sourceTimeUs).toBe(SRC);
    expect(timelineToSource(t, 7_000_000)).toBeNull();
    expect(timelineToSource({ clips: [] }, 0)).toBeNull();
  });

  it('respects playback rate', () => {
    const t: Timeline = { clips: [{ id: 'a', sourceId: 's', timelineStartUs: 0, sourceInUs: 0, sourceOutUs: 4_000_000, playbackRate: 2 }] };
    expect(timelineDurationUs(t)).toBe(2_000_000);
    expect(timelineToSource(t, 1_000_000)!.sourceTimeUs).toBe(2_000_000);
  });
});

describe('split / trim / delete', () => {
  it('splits at the playhead into two contiguous clips covering the same source', () => {
    const t = splitAt(base(), 3_000_000);
    expect(t.clips.length).toBe(2);
    const [a, b] = t.clips as [typeof t.clips[0], typeof t.clips[0]];
    expect(a.sourceOutUs).toBe(3_000_000);
    expect(b.sourceInUs).toBe(3_000_000);
    expect(b.timelineStartUs).toBe(clipEndUs(a));
    expect(timelineDurationUs(t)).toBe(SRC);
    expect(a.id).not.toBe(b.id);
  });

  it('ignores splits at clip edges', () => {
    const t = base();
    expect(splitAt(t, 0)).toBe(t);
    expect(splitAt(t, SRC)).toBe(t);
  });

  it('deletes a range spanning clips and closes the gap', () => {
    let t = splitAt(base(), 5_000_000);
    t = deleteRange(t, 4_000_000, 6_000_000);
    expect(timelineDurationUs(t)).toBe(8_000_000);
    expect(t.clips.length).toBe(2);
    expect(t.clips[0]!.sourceOutUs).toBe(4_000_000);
    expect(t.clips[1]!.sourceInUs).toBe(6_000_000);
    expect(t.clips[1]!.timelineStartUs).toBe(4_000_000);
  });

  it('deletes a range inside one clip, producing two clips', () => {
    const t = deleteRange(base(), 2_000_000, 3_000_000);
    expect(t.clips.length).toBe(2);
    expect(timelineToSource(t, 2_000_000)!.sourceTimeUs).toBe(3_000_000);
  });

  it('trims the out edge and ripples following clips', () => {
    let t = splitAt(base(), 5_000_000);
    const first = t.clips[0]!;
    t = trimClip(t, first.id, 'out', 4_000_000, SRC);
    expect(t.clips[0]!.sourceOutUs).toBe(4_000_000);
    expect(t.clips[1]!.timelineStartUs).toBe(4_000_000);
    expect(timelineDurationUs(t)).toBe(9_000_000);
  });

  it('trims the in edge, clamped to source start and minimum length', () => {
    let t = splitAt(base(), 5_000_000);
    const second = t.clips[1]!;
    t = trimClip(t, second.id, 'in', 6_000_000, SRC);
    expect(t.clips[1]!.sourceInUs).toBe(6_000_000);
    t = trimClip(t, second.id, 'in', -10_000_000, SRC);
    expect(t.clips[1]!.sourceInUs).toBe(0);
    t = trimClip(t, second.id, 'in', 99_000_000, SRC);
    expect(t.clips[1]!.sourceOutUs - t.clips[1]!.sourceInUs).toBeGreaterThan(0);
  });

  it('extending the out edge is clamped to source duration', () => {
    let t = splitAt(base(), 5_000_000);
    t = trimClip(t, t.clips[1]!.id, 'out', 20_000_000, SRC);
    expect(t.clips[1]!.sourceOutUs).toBe(SRC);
  });
});

describe('History', () => {
  it('undoes and redoes', () => {
    const h = new History<number>(0);
    h.push(1);
    h.push(2);
    expect(h.undo()).toBe(1);
    expect(h.undo()).toBe(0);
    expect(h.undo()).toBe(0);
    expect(h.redo()).toBe(1);
    h.push(5);
    expect(h.canRedo).toBe(false);
    expect(h.value).toBe(5);
  });
});
