import type { SampleIndex } from './mp4/SampleIndex';
import type { MediaReader } from './reader/MediaReader';

/**
 * Reads samples [start, end] (decode order) and wraps them as EncodedVideoChunks whose timestamp is
 * the presentation time. One range read is used when samples are nearly contiguous; otherwise each
 * sample is read separately so interleaved audio is not pulled in needlessly.
 */
export async function loadChunks(
  index: SampleIndex,
  reader: MediaReader,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<EncodedVideoChunk[]> {
  const range = index.byteRange(start, end);
  let total = 0;
  for (let i = start; i <= end; i++) total += index.data.sizes[i]!;
  const contiguous = range.length <= total * 1.5 + 2 * 1024 * 1024;

  const chunks: EncodedVideoChunk[] = [];
  if (contiguous) {
    const bytes = await reader.read(range.offset, range.length, signal);
    for (let i = start; i <= end; i++) {
      const off = index.data.offsets[i]! - range.offset;
      chunks.push(makeChunk(index, i, bytes.subarray(off, off + index.data.sizes[i]!)));
    }
  } else {
    const reads: Promise<Uint8Array>[] = [];
    for (let i = start; i <= end; i++) reads.push(reader.read(index.data.offsets[i]!, index.data.sizes[i]!, signal));
    const all = await Promise.all(reads);
    for (let i = start; i <= end; i++) chunks.push(makeChunk(index, i, all[i - start]!));
  }
  return chunks;
}

function makeChunk(index: SampleIndex, i: number, data: Uint8Array): EncodedVideoChunk {
  return new EncodedVideoChunk({
    type: index.isKeyframe(i) ? 'key' : 'delta',
    timestamp: index.ptsUs(i),
    duration: index.durationUsOf(i),
    data,
  });
}

/** Byte range of the next decode batch, for read-ahead. */
export function prefetchRange(index: SampleIndex, start: number, count: number): { offset: number; length: number } | null {
  if (start >= index.length) return null;
  const end = Math.min(index.length - 1, start + count - 1);
  return index.byteRange(start, end);
}
