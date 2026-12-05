import { describe, expect, it } from 'vitest';
import { FileMediaReader } from '../../src/media/reader/FileMediaReader';
import { MediaError } from '../../src/util/errors';
import { CountingBlob, expectedByte, patternBlob } from './helpers';

const CHUNK = 1024;

function makeReader(size: number, opts: Partial<ConstructorParameters<typeof FileMediaReader>[1]> = {}, delay = 0) {
  const counting = new CountingBlob(patternBlob(size), delay);
  const reader = new FileMediaReader(counting as unknown as Blob, { chunkSize: CHUNK, cacheBytes: 8 * CHUNK, ...opts });
  return { reader, counting };
}

function check(bytes: Uint8Array, offset: number) {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== expectedByte(offset + i)) throw new Error(`byte ${offset + i} mismatch`);
  }
}

describe('FileMediaReader', () => {
  it('reads arbitrary ranges correctly, including chunk-spanning and file tail', async () => {
    const { reader } = makeReader(10 * CHUNK + 333);
    expect(await reader.size()).toBe(10 * CHUNK + 333);
    for (const [off, len] of [
      [0, 10],
      [CHUNK - 5, 10],
      [CHUNK * 3 + 100, CHUNK * 4],
      [10 * CHUNK, 333],
      [10 * CHUNK + 300, 33],
      [0, 10 * CHUNK + 333],
    ] as const) {
      const bytes = await reader.read(off, len);
      expect(bytes.length).toBe(len);
      check(bytes, off);
    }
  });

  it('rejects out-of-range reads', async () => {
    const { reader } = makeReader(CHUNK);
    await expect(reader.read(CHUNK, 1)).rejects.toBeInstanceOf(MediaError);
    await expect(reader.read(-1, 1)).rejects.toBeInstanceOf(MediaError);
  });

  it('serves repeated reads from cache', async () => {
    const { reader, counting } = makeReader(4 * CHUNK);
    await reader.read(100, 50);
    await reader.read(120, 10);
    await reader.read(0, CHUNK);
    expect(counting.reads.length).toBe(1);
    const s = reader.stats();
    expect(s.cacheHits).toBe(2);
    expect(s.cacheMisses).toBe(1);
  });

  it('coalesces adjacent missing chunks into one source read', async () => {
    const { reader, counting } = makeReader(16 * CHUNK, { maxCoalescedBytes: 4 * CHUNK });
    await reader.read(0, 8 * CHUNK);
    expect(counting.reads.length).toBe(2);
    expect(counting.reads[0]).toEqual({ start: 0, end: 4 * CHUNK });
    expect(counting.reads[1]).toEqual({ start: 4 * CHUNK, end: 8 * CHUNK });
  });

  it('deduplicates concurrent reads of the same chunk', async () => {
    const { reader, counting } = makeReader(4 * CHUNK, {}, 5);
    const results = await Promise.all([reader.read(0, 100), reader.read(50, 100), reader.read(CHUNK - 30, 20)]);
    results.forEach((r, i) => check(r, [0, 50, CHUNK - 30][i]!));
    expect(counting.reads.length).toBe(1);
  });

  it('bounds cache memory', async () => {
    const { reader } = makeReader(64 * CHUNK, { cacheBytes: 8 * CHUNK });
    for (let i = 0; i < 64; i++) await reader.read(i * CHUNK, CHUNK);
    expect(reader.stats().cachedBytes).toBeLessThanOrEqual(8 * CHUNK);
  });

  it('applies backpressure via concurrency limit but completes all reads', async () => {
    const { reader, counting } = makeReader(32 * CHUNK, { maxConcurrentReads: 2, maxCoalescedBytes: CHUNK }, 2);
    const all = await Promise.all(Array.from({ length: 32 }, (_, i) => reader.read(i * CHUNK, CHUNK)));
    all.forEach((r, i) => check(r, i * CHUNK));
    expect(counting.reads.length).toBe(32);
  });

  it('rejects promptly on abort and still caches the completed read', async () => {
    const { reader, counting } = makeReader(4 * CHUNK, {}, 30);
    const ac = new AbortController();
    const p = reader.read(0, 100, ac.signal);
    ac.abort();
    await expect(p).rejects.toSatisfy((e) => MediaError.isAbort(e));
    await new Promise((r) => setTimeout(r, 50));
    await reader.read(0, 100);
    expect(counting.reads.length).toBe(1);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const { reader, counting } = makeReader(CHUNK);
    const ac = new AbortController();
    ac.abort();
    await expect(reader.read(0, 10, ac.signal)).rejects.toSatisfy((e) => MediaError.isAbort(e));
    expect(counting.reads.length).toBe(0);
  });

  it('prefetch warms the cache', async () => {
    const { reader, counting } = makeReader(8 * CHUNK);
    reader.prefetch(2 * CHUNK, 2 * CHUNK);
    await new Promise((r) => setTimeout(r, 10));
    await reader.read(2 * CHUNK + 5, 100);
    expect(counting.reads.length).toBe(1);
  });
});
