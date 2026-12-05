export interface ReaderStats {
  bytesFromSource: number;
  bytesServed: number;
  cacheHits: number;
  cacheMisses: number;
  sourceReads: number;
  inFlight: number;
  cachedBytes: number;
  /** Bytes/second over the recent window, measured at the source. */
  throughputBps: number;
}

export interface MediaReader {
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  size(): Promise<number>;
  /** Hint that a range will be needed soon. Never rejects. */
  prefetch?(offset: number, length: number, signal?: AbortSignal): void;
  stats?(): ReaderStats;
  close?(): void;
}
