/** Byte-budgeted LRU keyed by number. Insertion order of a Map doubles as recency order. */
export class ByteLru<V extends { byteLength: number }> {
  private map = new Map<number, V>();
  private bytes = 0;

  constructor(readonly capacityBytes: number) {}

  get size(): number {
    return this.map.size;
  }

  get usedBytes(): number {
    return this.bytes;
  }

  get(key: number): V | undefined {
    const v = this.map.get(key);
    if (v === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }

  peek(key: number): V | undefined {
    return this.map.get(key);
  }

  has(key: number): boolean {
    return this.map.has(key);
  }

  set(key: number, value: V): void {
    const prev = this.map.get(key);
    if (prev) {
      this.bytes -= prev.byteLength;
      this.map.delete(key);
    }
    this.map.set(key, value);
    this.bytes += value.byteLength;
    this.evict();
  }

  delete(key: number): void {
    const prev = this.map.get(key);
    if (!prev) return;
    this.bytes -= prev.byteLength;
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }

  private evict(): void {
    for (const [k, v] of this.map) {
      if (this.bytes <= this.capacityBytes || this.map.size <= 1) break;
      this.map.delete(k);
      this.bytes -= v.byteLength;
    }
  }
}
