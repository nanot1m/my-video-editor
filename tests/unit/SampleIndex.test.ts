import { describe, expect, it } from 'vitest';
import { SampleIndex, toMicros, toUnits } from '../../src/media/mp4/SampleIndex';

function sample(i: number, dts: number, cts: number, sync: boolean, size = 100) {
  return { offset: 1000 + i * 100, size, dts, cts, duration: 1, is_sync: sync };
}

/** Decode order I P B B P B B with pts reordering, timescale 1 unit per frame. */
function bframeIndex(): SampleIndex {
  // decode:  0:I(pts0) 1:P(pts3) 2:B(pts1) 3:B(pts2) 4:P(pts6) 5:B(pts4) 6:B(pts5) 7:I(pts7) 8:P(pts10) 9:B(pts8) 10:B(pts9)
  const pts = [0, 3, 1, 2, 6, 4, 5, 7, 10, 8, 9];
  // cts = pts + 2 (B-frame delay), elst media_time = 2
  const samples = pts.map((p, i) => sample(i, i, p + 2, i === 0 || i === 7));
  return SampleIndex.build(30, 2, samples);
}

describe('timebase conversion', () => {
  it('converts units to micros and back with rounding', () => {
    expect(toMicros(90000, 90000)).toBe(1_000_000);
    expect(toMicros(1, 30)).toBe(33333);
    expect(toUnits(33333, 30)).toBe(1);
    expect(toMicros(3003, 30000)).toBe(100100);
  });
});

describe('SampleIndex', () => {
  it('exposes entries in decode order with pts shifted by the edit list', () => {
    const idx = bframeIndex();
    expect(idx.length).toBe(11);
    const e1 = idx.at(1);
    expect(e1.dts).toBe(toMicros(1, 30));
    expect(e1.pts).toBe(toMicros(3, 30));
    expect(e1.isKeyframe).toBe(false);
    expect(idx.at(0).isKeyframe).toBe(true);
    expect(idx.at(7).isKeyframe).toBe(true);
    expect(idx.keyframeCount).toBe(2);
    expect(idx.durationUs).toBe(toMicros(11, 30));
  });

  it('finds the sample displayed at a presentation time', () => {
    const idx = bframeIndex();
    const f = 1_000_000 / 30;
    expect(idx.findSampleAtPts(0)).toBe(0);
    expect(idx.findSampleAtPts(f * 1 + 1)).toBe(2);
    expect(idx.findSampleAtPts(f * 2 + 1)).toBe(3);
    expect(idx.findSampleAtPts(f * 3 + 1)).toBe(1);
    expect(idx.findSampleAtPts(f * 6.5)).toBe(4);
    expect(idx.findSampleAtPts(f * 9.9)).toBe(10);
    expect(idx.findSampleAtPts(f * 100)).toBe(8);
  });

  it('walks presentation order', () => {
    const idx = bframeIndex();
    const order: number[] = [];
    let i = idx.findSampleAtPts(0);
    while (i !== -1) {
      order.push(i);
      i = idx.nextInPtsOrder(i);
    }
    expect(order).toEqual([0, 2, 3, 1, 5, 6, 4, 7, 9, 10, 8]);
  });

  it('locates keyframes before and after', () => {
    const idx = bframeIndex();
    expect(idx.keyframeBefore(0)).toBe(0);
    expect(idx.keyframeBefore(6)).toBe(0);
    expect(idx.keyframeBefore(7)).toBe(7);
    expect(idx.keyframeBefore(10)).toBe(7);
    expect(idx.keyframeAfter(0)).toBe(7);
    expect(idx.keyframeAfter(7)).toBe(-1);
  });

  it('computes a decode range that covers reordering', () => {
    const idx = bframeIndex();
    // Presenting P(pts3, decode 1) requires decoding B frames 2,3 which have lower pts.
    expect(idx.decodeRangeFor(1)).toEqual({ start: 0, end: 3 });
    expect(idx.decodeRangeFor(2)).toEqual({ start: 0, end: 2 });
    expect(idx.decodeRangeFor(8)).toEqual({ start: 7, end: 10 });
  });

  it('computes byte extents', () => {
    const idx = bframeIndex();
    expect(idx.byteRange(0, 2)).toEqual({ offset: 1000, length: 300 });
  });
});
