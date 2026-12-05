export interface SampleIndexEntry {
  /** Absolute byte offset in the source file. */
  offset: number;
  size: number;
  /** Decode timestamp, microseconds. */
  dts: number;
  /** Presentation timestamp, microseconds (edit-list shift applied). */
  pts: number;
  duration: number;
  isKeyframe: boolean;
}

export interface SampleIndexData {
  timescale: number;
  /** Subtracted from raw cts to obtain presentation time (from the first edit list entry). */
  ptsShift: number;
  offsets: Float64Array;
  sizes: Uint32Array;
  dts: Float64Array;
  cts: Float64Array;
  durations: Uint32Array;
  keyframes: Uint32Array;
  /** Sample indices sorted by presentation time. */
  ptsOrder: Uint32Array;
}

export function toMicros(units: number, timescale: number): number {
  return Math.round((units * 1_000_000) / timescale);
}

export function toUnits(micros: number, timescale: number): number {
  return Math.round((micros * timescale) / 1_000_000);
}

/**
 * Compact, typed-array backed sample table. Entries are addressed by decode index (file order).
 * Memory per sample is 8+4+8+8+4 = 32 bytes plus 4 for the pts order, so a 1M-frame file costs ~36 MB.
 */
export class SampleIndex {
  readonly length: number;
  readonly durationUs: number;

  constructor(readonly data: SampleIndexData) {
    this.length = data.sizes.length;
    let end = 0;
    for (let i = 0; i < this.length; i++) {
      const e = data.cts[i]! - data.ptsShift + data.durations[i]!;
      if (e > end) end = e;
    }
    this.durationUs = toMicros(end, data.timescale);
  }

  static build(
    timescale: number,
    ptsShift: number,
    samples: Iterable<{ offset: number; size: number; dts: number; cts: number; duration: number; is_sync: boolean }>,
  ): SampleIndex {
    const arr = Array.from(samples);
    const n = arr.length;
    const offsets = new Float64Array(n);
    const sizes = new Uint32Array(n);
    const dts = new Float64Array(n);
    const cts = new Float64Array(n);
    const durations = new Uint32Array(n);
    const keys: number[] = [];
    for (let i = 0; i < n; i++) {
      const s = arr[i]!;
      offsets[i] = s.offset;
      sizes[i] = s.size;
      dts[i] = s.dts;
      cts[i] = s.cts;
      durations[i] = s.duration;
      if (s.is_sync) keys.push(i);
    }
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => cts[a]! - cts[b]! || a - b);
    return new SampleIndex({
      timescale,
      ptsShift,
      offsets,
      sizes,
      dts,
      cts,
      durations,
      keyframes: Uint32Array.from(keys),
      ptsOrder: order,
    });
  }

  at(i: number): SampleIndexEntry {
    const d = this.data;
    if (i < 0 || i >= this.length) throw new RangeError(`sample ${i} out of range`);
    return {
      offset: d.offsets[i]!,
      size: d.sizes[i]!,
      dts: toMicros(d.dts[i]!, d.timescale),
      pts: toMicros(d.cts[i]! - d.ptsShift, d.timescale),
      duration: toMicros(d.durations[i]!, d.timescale),
      isKeyframe: this.isKeyframe(i),
    };
  }

  ptsUs(i: number): number {
    return toMicros(this.data.cts[i]! - this.data.ptsShift, this.data.timescale);
  }

  dtsUs(i: number): number {
    return toMicros(this.data.dts[i]!, this.data.timescale);
  }

  durationUsOf(i: number): number {
    return toMicros(this.data.durations[i]!, this.data.timescale);
  }

  isKeyframe(i: number): boolean {
    const k = this.data.keyframes;
    let lo = 0;
    let hi = k.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = k[mid]!;
      if (v === i) return true;
      if (v < i) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }

  get keyframeCount(): number {
    return this.data.keyframes.length;
  }

  /** Decode index of the sample displayed at presentation time t (last sample with pts <= t). */
  findSampleAtPts(timeUs: number): number {
    const { cts, ptsShift, timescale, ptsOrder } = this.data;
    const target = (timeUs * timescale) / 1_000_000 + ptsShift;
    let lo = 0;
    let hi = ptsOrder.length - 1;
    let ans = ptsOrder[0]!;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const idx = ptsOrder[mid]!;
      if (cts[idx]! <= target + 1e-6) {
        ans = idx;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  /** Decode index of the next sample in presentation order, or -1 at the end. */
  nextInPtsOrder(decodeIndex: number): number {
    const pos = this.ptsPosition(decodeIndex);
    return pos + 1 < this.length ? this.data.ptsOrder[pos + 1]! : -1;
  }

  ptsPosition(decodeIndex: number): number {
    const { cts, ptsOrder } = this.data;
    const c = cts[decodeIndex]!;
    let lo = 0;
    let hi = ptsOrder.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const idx = ptsOrder[mid]!;
      if (cts[idx]! < c || (cts[idx] === c && idx < decodeIndex)) lo = mid + 1;
      else if (idx === decodeIndex) return mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** Latest keyframe whose decode index <= the given one. */
  keyframeBefore(decodeIndex: number): number {
    const k = this.data.keyframes;
    let lo = 0;
    let hi = k.length - 1;
    let ans = k[0] ?? 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (k[mid]! <= decodeIndex) {
        ans = k[mid]!;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  /** Next keyframe with decode index > the given one, or -1. */
  keyframeAfter(decodeIndex: number): number {
    const k = this.data.keyframes;
    let lo = 0;
    let hi = k.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (k[mid]! > decodeIndex) {
        ans = k[mid]!;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return ans;
  }

  /**
   * Decode range [start, end] needed to present sample `target`. Decoding stops once every sample
   * with pts <= target's pts has been emitted, which with B-frames means a few samples past target.
   */
  decodeRangeFor(target: number): { start: number; end: number } {
    const start = this.keyframeBefore(target);
    const tc = this.data.cts[target]!;
    let end = target;
    // Frames after target in decode order can have earlier pts; include them so reordering completes.
    while (end + 1 < this.length && this.data.cts[end + 1]! < tc) end++;
    return { start, end };
  }

  /** Byte extent of a contiguous run of samples in decode order. */
  byteRange(start: number, end: number): { offset: number; length: number } {
    let lo = Infinity;
    let hi = 0;
    for (let i = start; i <= end; i++) {
      const o = this.data.offsets[i]!;
      if (o < lo) lo = o;
      const e = o + this.data.sizes[i]!;
      if (e > hi) hi = e;
    }
    return { offset: lo, length: hi - lo };
  }

  transferables(): ArrayBuffer[] {
    const d = this.data;
    return [d.offsets.buffer, d.sizes.buffer, d.dts.buffer, d.cts.buffer, d.durations.buffer, d.keyframes.buffer, d.ptsOrder.buffer] as ArrayBuffer[];
  }
}
