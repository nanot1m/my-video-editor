import { existsSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export const FIXTURES = join(process.cwd(), 'fixtures');

export function fixturePath(name: string): string {
  return join(FIXTURES, name);
}

export function hasFixture(name: string): boolean {
  return existsSync(fixturePath(name));
}

/**
 * Blob-compatible view over a file. Node's openAsBlob truncates sizes to 32 bits, which breaks
 * multi-GB fixtures, so reads go through a file handle instead.
 */
export class NodeFileBlob {
  readonly size: number;
  constructor(
    private readonly path: string,
    private readonly start = 0,
    end?: number,
  ) {
    this.size = (end ?? statSync(path).size) - start;
  }
  slice(start: number, end: number): NodeFileBlob {
    return new NodeFileBlob(this.path, this.start + start, this.start + Math.min(end, this.size));
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const fh = await open(this.path, 'r');
    try {
      const buf = new Uint8Array(this.size);
      let done = 0;
      while (done < this.size) {
        const { bytesRead } = await fh.read(buf, done, this.size - done, this.start + done);
        if (bytesRead === 0) break;
        done += bytesRead;
      }
      return buf.buffer;
    } finally {
      await fh.close();
    }
  }
}

export async function fixtureBlob(name: string): Promise<Blob> {
  return new NodeFileBlob(fixturePath(name)) as unknown as Blob;
}

/** Blob with deterministic content: byte i == (i * 31 + 7) & 0xff. */
export function patternBlob(size: number): Blob {
  const u8 = new Uint8Array(size);
  for (let i = 0; i < size; i++) u8[i] = (i * 31 + 7) & 0xff;
  return new Blob([u8]);
}

export function expectedByte(i: number): number {
  return (i * 31 + 7) & 0xff;
}

/** Wraps a Blob so each slice().arrayBuffer() is counted and optionally delayed. */
export class CountingBlob {
  reads: Array<{ start: number; end: number }> = [];
  constructor(
    private inner: Blob,
    private delayMs = 0,
  ) {}
  get size() {
    return this.inner.size;
  }
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } {
    this.reads.push({ start, end });
    const inner = this.inner.slice(start, end);
    const delay = this.delayMs;
    return {
      async arrayBuffer() {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        return inner.arrayBuffer();
      },
    };
  }
}
