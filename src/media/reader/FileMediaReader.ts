import { MediaError, abortError, throwIfAborted } from '../../util/errors';
import { ByteLru } from '../../util/lru';
import type { MediaReader, ReaderStats } from './MediaReader';

export interface FileMediaReaderOptions {
  /** Granularity of source reads and cache entries. */
  chunkSize?: number;
  cacheBytes?: number;
  /** Max simultaneous Blob reads. Extra requests queue (backpressure). */
  maxConcurrentReads?: number;
  /** Adjacent missing chunks are merged into one source read up to this many bytes. */
  maxCoalescedBytes?: number;
}

interface Pending {
  waiters: number;
  deferred: PromiseWithResolvers<Uint8Array>;
}

/**
 * Random-access reader over a Blob/File using slice(). The file is never fully loaded; reads are
 * chunk-aligned, deduplicated while in flight, coalesced when adjacent, and kept in a byte-bounded LRU.
 *
 * Tradeoff: Blob reads cannot be cancelled once started. On abort the caller is released immediately
 * but the underlying read completes and populates the cache, which usually benefits the next request.
 */
export class FileMediaReader implements MediaReader {
  readonly chunkSize: number;
  private readonly cache: ByteLru<Uint8Array>;
  private readonly pending = new Map<number, Pending>();
  private readonly maxConcurrent: number;
  private readonly maxCoalescedBytes: number;
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private closed = false;

  private bytesFromSource = 0;
  private bytesServed = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private sourceReads = 0;
  private window: Array<{ t: number; bytes: number }> = [];

  constructor(
    private readonly blob: Blob,
    opts: FileMediaReaderOptions = {},
  ) {
    this.chunkSize = opts.chunkSize ?? 512 * 1024;
    this.cache = new ByteLru(opts.cacheBytes ?? 64 * 1024 * 1024);
    this.maxConcurrent = opts.maxConcurrentReads ?? 4;
    this.maxCoalescedBytes = opts.maxCoalescedBytes ?? 8 * 1024 * 1024;
  }

  size(): Promise<number> {
    return Promise.resolve(this.blob.size);
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    if (this.closed) throw new MediaError('invalid-state', 'Reader closed');
    if (offset < 0 || length < 0 || offset + length > this.blob.size) {
      throw new MediaError('read-failed', `Range ${offset}+${length} outside file of ${this.blob.size} bytes`);
    }
    if (length === 0) return new Uint8Array(0);

    const first = Math.floor(offset / this.chunkSize);
    const last = Math.floor((offset + length - 1) / this.chunkSize);
    const chunks = await this.getChunks(first, last, signal);
    this.bytesServed += length;

    if (first === last) {
      const c = chunks[0]!;
      const start = offset - first * this.chunkSize;
      return c.subarray(start, start + length);
    }
    const out = new Uint8Array(length);
    let written = 0;
    for (let i = first; i <= last; i++) {
      const c = chunks[i - first]!;
      const chunkStart = i * this.chunkSize;
      const from = Math.max(offset, chunkStart) - chunkStart;
      const to = Math.min(offset + length, chunkStart + c.byteLength) - chunkStart;
      out.set(c.subarray(from, to), written);
      written += to - from;
    }
    return out;
  }

  prefetch(offset: number, length: number, signal?: AbortSignal): void {
    if (this.closed || length <= 0) return;
    const end = Math.min(this.blob.size, offset + length);
    if (end <= offset) return;
    const first = Math.floor(offset / this.chunkSize);
    const last = Math.floor((end - 1) / this.chunkSize);
    this.getChunks(first, last, signal).catch(() => {});
  }

  stats(): ReaderStats {
    const now = performance.now();
    const cutoff = now - 2000;
    while (this.window.length && this.window[0]!.t < cutoff) this.window.shift();
    const bytes = this.window.reduce((a, w) => a + w.bytes, 0);
    const span = this.window.length ? Math.max(250, now - this.window[0]!.t) : 1;
    return {
      bytesFromSource: this.bytesFromSource,
      bytesServed: this.bytesServed,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      sourceReads: this.sourceReads,
      inFlight: this.pending.size,
      cachedBytes: this.cache.usedBytes,
      throughputBps: this.window.length ? (bytes * 1000) / span : 0,
    };
  }

  close(): void {
    this.closed = true;
    this.cache.clear();
    for (const p of this.pending.values()) p.deferred.reject(new MediaError('invalid-state', 'Reader closed'));
    this.pending.clear();
    this.queue.length = 0;
  }

  private async getChunks(first: number, last: number, signal?: AbortSignal): Promise<Uint8Array[]> {
    const promises: Promise<Uint8Array>[] = [];
    let runStart = -1;
    const flush = (endExclusive: number) => {
      if (runStart < 0) return;
      this.startCoalescedRead(runStart, endExclusive - 1);
      runStart = -1;
    };
    for (let i = first; i <= last; i++) {
      const cached = this.cache.get(i);
      if (cached) {
        this.cacheHits++;
        promises.push(Promise.resolve(cached));
        flush(i);
        continue;
      }
      const pend = this.pending.get(i);
      if (pend) {
        this.cacheHits++;
        promises.push(pend.deferred.promise);
        flush(i);
        continue;
      }
      this.cacheMisses++;
      const p = Promise.withResolvers<Uint8Array>();
      this.pending.set(i, { waiters: 1, deferred: p });
      promises.push(p.promise);
      if (runStart < 0) runStart = i;
      else if ((i - runStart + 1) * this.chunkSize > this.maxCoalescedBytes) {
        flush(i);
        runStart = i;
      }
    }
    flush(last + 1);

    if (!signal) return Promise.all(promises);
    return new Promise<Uint8Array[]>((resolve, reject) => {
      const onAbort = () => reject(abortError(signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.all(promises).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  private startCoalescedRead(firstChunk: number, lastChunk: number): void {
    const start = firstChunk * this.chunkSize;
    const end = Math.min(this.blob.size, (lastChunk + 1) * this.chunkSize);
    const run = async () => {
      this.active++;
      try {
        const buf = new Uint8Array(await this.blob.slice(start, end).arrayBuffer());
        this.sourceReads++;
        this.bytesFromSource += buf.byteLength;
        this.window.push({ t: performance.now(), bytes: buf.byteLength });
        if (this.window.length > 512) this.window.shift();
        for (let i = firstChunk; i <= lastChunk; i++) {
          const from = (i - firstChunk) * this.chunkSize;
          // Copy per chunk so evicting one chunk actually frees memory instead of pinning the coalesced buffer.
          const chunk = buf.slice(from, Math.min(buf.byteLength, from + this.chunkSize));
          this.cache.set(i, chunk);
          const p = this.pending.get(i);
          if (p) {
            this.pending.delete(i);
            p.deferred.resolve(chunk);
          }
        }
      } catch (e) {
        const err = new MediaError('read-failed', `Failed reading ${start}-${end}`, e);
        for (let i = firstChunk; i <= lastChunk; i++) {
          const p = this.pending.get(i);
          if (p) {
            this.pending.delete(i);
            p.deferred.reject(err);
          }
        }
      } finally {
        this.active--;
        const next = this.queue.shift();
        if (next) next();
      }
    };
    if (this.active < this.maxConcurrent) void run();
    else this.queue.push(() => void run());
  }
}
