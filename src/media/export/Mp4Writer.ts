import type { VideoCodecConfig } from '../mp4/Mp4Parser';
import { BoxWriter } from './BoxWriter';

export interface OutSample {
  size: number;
  offset: number;
  dts: number;
  cts: number;
  duration: number;
  sync: boolean;
}

/**
 * Incremental single-video-track MP4 writer: ftyp, a 64-bit mdat that grows as samples arrive,
 * then moov at the end. Only the sample table lives in memory.
 */
export class Mp4Writer {
  private writable: FileSystemWritableFileStream | null = null;
  private written = 0;
  private mdatStart = 0;
  private samples: OutSample[] = [];

  constructor(private readonly handle: FileSystemFileHandle) {}

  get bytesWritten(): number {
    return this.written;
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  async begin(): Promise<void> {
    this.writable = await this.handle.createWritable({ keepExistingData: false });
    const fw = new BoxWriter();
    fw.box('ftyp', () => fw.fourcc('isom').u32(512).fourcc('isom').fourcc('iso2').fourcc('avc1').fourcc('mp41'));
    await this.put(fw.toUint8Array());
    this.mdatStart = this.written;
    // 16-byte mdat header with 64-bit size, patched when the payload size is known.
    await this.put(new BoxWriter().u32(1).fourcc('mdat').u64(0).toUint8Array());
  }

  async addSample(data: Uint8Array, dts: number, cts: number, duration: number, sync: boolean): Promise<void> {
    const offset = this.written;
    await this.put(data);
    this.samples.push({ size: data.byteLength, offset, dts, cts, duration, sync });
  }

  async finish(codec: VideoCodecConfig, timescale: number): Promise<number> {
    const w = this.writable!;
    const mdatSize = this.written - this.mdatStart;
    await w.write({ type: 'write', position: this.mdatStart + 8, data: new BoxWriter().u64(mdatSize).toUint8Array() });
    const moov = buildMoov(this.samples, codec, timescale);
    await w.write({ type: 'write', position: this.written, data: moov });
    this.written += moov.length;
    await w.close();
    this.writable = null;
    return this.written;
  }

  async abort(): Promise<void> {
    await this.writable?.abort().catch(() => {});
    this.writable = null;
  }

  private async put(u8: Uint8Array): Promise<void> {
    await this.writable!.write(new Uint8Array(u8.buffer as ArrayBuffer, u8.byteOffset, u8.byteLength));
    this.written += u8.byteLength;
  }
}

function buildMoov(samples: OutSample[], codec: VideoCodecConfig, timescale: number): Uint8Array<ArrayBuffer> {
  const last = samples[samples.length - 1]!;
  const mediaDuration = last.dts + last.duration;
  let minCts = Infinity;
  let maxCtsEnd = 0;
  let negativeOffsets = false;
  for (const s of samples) {
    if (s.cts < minCts) minCts = s.cts;
    if (s.cts + s.duration > maxCtsEnd) maxCtsEnd = s.cts + s.duration;
    if (s.cts < s.dts) negativeOffsets = true;
  }
  const presentationDuration = maxCtsEnd - minCts;
  const w = new BoxWriter();
  const matrix = () => w.u32(0x00010000).u32(0).u32(0).u32(0).u32(0x00010000).u32(0).u32(0).u32(0).u32(0x40000000);

  w.box('moov', () => {
    w.fullBox('mvhd', 1, 0, () => {
      w.u64(0).u64(0).u32(timescale).u64(presentationDuration).u32(0x00010000).u16(0x0100).u16(0).u32(0).u32(0);
      matrix();
      w.zeros(24).u32(2);
    });
    w.box('trak', () => {
      w.fullBox('tkhd', 1, 3, () => {
        w.u64(0).u64(0).u32(1).u32(0).u64(presentationDuration).u32(0).u32(0).u16(0).u16(0).u16(0).u16(0);
        matrix();
        w.u32(codec.codedWidth << 16).u32(codec.codedHeight << 16);
      });
      w.box('edts', () => {
        w.fullBox('elst', 1, 0, () => {
          w.u32(1).u64(presentationDuration).u64(minCts).u16(1).u16(0);
        });
      });
      w.box('mdia', () => {
        w.fullBox('mdhd', 1, 0, () => {
          w.u64(0).u64(0).u32(timescale).u64(mediaDuration).u16(0x55c4).u16(0);
        });
        w.fullBox('hdlr', 0, 0, () => {
          w.u32(0).fourcc('vide').u32(0).u32(0).u32(0).bytes(new TextEncoder().encode('VideoHandler')).u8(0);
        });
        w.box('minf', () => {
          w.fullBox('vmhd', 0, 1, () => w.u16(0).u16(0).u16(0).u16(0));
          w.box('dinf', () => {
            w.fullBox('dref', 0, 0, () => {
              w.u32(1);
              w.fullBox('url ', 0, 1, () => {});
            });
          });
          w.box('stbl', () => {
            w.fullBox('stsd', 0, 0, () => {
              w.u32(1);
              writeAvc1(w, codec);
            });
            writeStts(w, samples);
            if (samples.some((s) => s.cts !== s.dts)) writeCtts(w, samples, negativeOffsets);
            w.fullBox('stss', 0, 0, () => {
              const keys = samples.map((s, i) => (s.sync ? i + 1 : -1)).filter((i) => i > 0);
              w.u32(keys.length);
              for (const k of keys) w.u32(k);
            });
            w.fullBox('stsc', 0, 0, () => w.u32(1).u32(1).u32(1).u32(1));
            w.fullBox('stsz', 0, 0, () => {
              w.u32(0).u32(samples.length);
              for (const s of samples) w.u32(s.size);
            });
            w.fullBox('co64', 0, 0, () => {
              w.u32(samples.length);
              for (const s of samples) w.u64(s.offset);
            });
          });
        });
      });
    });
  });
  return w.toUint8Array();
}

function writeAvc1(w: BoxWriter, codec: VideoCodecConfig): void {
  w.box('avc1', () => {
    w.zeros(6).u16(1).zeros(16).u16(codec.codedWidth).u16(codec.codedHeight).u32(0x00480000).u32(0x00480000).u32(0).u16(1);
    w.zeros(32).u16(0x0018).i16(-1);
    if (codec.description) w.box('avcC', () => w.bytes(codec.description!));
    if (codec.colr) {
      const c = codec.colr;
      w.box('colr', () => w.fourcc('nclx').u16(c.primaries).u16(c.transfer).u16(c.matrix).u8(c.fullRange ? 0x80 : 0));
    }
    if (codec.pasp) w.box('pasp', () => w.u32(codec.pasp!.hSpacing).u32(codec.pasp!.vSpacing));
  });
}

function writeStts(w: BoxWriter, samples: OutSample[]): void {
  const runs: Array<[number, number]> = [];
  for (const s of samples) {
    const last = runs[runs.length - 1];
    if (last && last[1] === s.duration) last[0]++;
    else runs.push([1, s.duration]);
  }
  w.fullBox('stts', 0, 0, () => {
    w.u32(runs.length);
    for (const [count, delta] of runs) w.u32(count).u32(delta);
  });
}

function writeCtts(w: BoxWriter, samples: OutSample[], signed: boolean): void {
  const runs: Array<[number, number]> = [];
  for (const s of samples) {
    const off = s.cts - s.dts;
    const last = runs[runs.length - 1];
    if (last && last[1] === off) last[0]++;
    else runs.push([1, off]);
  }
  w.fullBox('ctts', signed ? 1 : 0, 0, () => {
    w.u32(runs.length);
    for (const [count, off] of runs) {
      w.u32(count);
      if (signed) w.i32(off);
      else w.u32(off);
    }
  });
}
