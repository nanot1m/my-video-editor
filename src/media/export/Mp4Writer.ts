import type { AudioCodecConfig, VideoCodecConfig } from '../mp4/Mp4Parser';
import { BoxWriter } from './BoxWriter';

export interface OutSample {
  size: number;
  offset: number;
  dts: number;
  cts: number;
  duration: number;
  sync: boolean;
}

export type OutTrack =
  | { kind: 'video'; codec: VideoCodecConfig; timescale: number; samples: OutSample[]; skipStart: number }
  | { kind: 'audio'; codec: AudioCodecConfig; timescale: number; samples: OutSample[]; skipStart: number };

/**
 * Incremental MP4 writer: ftyp, a 64-bit mdat that grows as samples arrive, then moov at the end.
 * Video and audio samples may interleave in any order. Only the sample tables live in memory.
 */
export class Mp4Writer {
  private writable: FileSystemWritableFileStream | null = null;
  private written = 0;
  private mdatStart = 0;
  private tracks: OutTrack[] = [];

  constructor(private readonly handle: FileSystemFileHandle) {}

  get bytesWritten(): number {
    return this.written;
  }

  get sampleCount(): number {
    return this.tracks.reduce((a, t) => a + t.samples.length, 0);
  }

  /** Declares a track; returns its index for addSample. Video must be declared first. */
  addVideoTrack(codec: VideoCodecConfig, timescale: number): number {
    this.tracks.push({ kind: 'video', codec, timescale, samples: [], skipStart: 0 });
    return this.tracks.length - 1;
  }

  /** The encoder only reveals its avcC after the first chunk, so the video codec may be finalized late. */
  setVideoCodec(track: number, codec: VideoCodecConfig): void {
    const t = this.tracks[track];
    if (t?.kind === 'video') t.codec = codec;
  }

  setAudioCodec(track: number, codec: AudioCodecConfig): void {
    const t = this.tracks[track];
    if (t?.kind === 'audio') t.codec = codec;
  }

  /** `skipStart` (media units) is hidden by the edit list: codec priming samples the decoder emits before real audio. */
  addAudioTrack(codec: AudioCodecConfig, timescale: number, skipStart = 0): number {
    this.tracks.push({ kind: 'audio', codec, timescale, samples: [], skipStart });
    return this.tracks.length - 1;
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

  async addSample(data: Uint8Array, dts: number, cts: number, duration: number, sync: boolean, track = 0): Promise<void> {
    const offset = this.written;
    await this.put(data);
    this.tracks[track]!.samples.push({ size: data.byteLength, offset, dts, cts, duration, sync });
  }

  async finish(): Promise<number> {
    const w = this.writable!;
    const mdatSize = this.written - this.mdatStart;
    await w.write({ type: 'write', position: this.mdatStart + 8, data: new BoxWriter().u64(mdatSize).toUint8Array() });
    const moov = buildMoov(this.tracks.filter((t) => t.samples.length > 0));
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

/** The movie timescale is the first (video) track's so durations stay exact for it. */
function buildMoov(tracks: OutTrack[]): Uint8Array<ArrayBuffer> {
  const movieTimescale = tracks[0]!.timescale;
  const stats = tracks.map((t) => {
    const last = t.samples[t.samples.length - 1]!;
    let minCts = Infinity;
    let maxCtsEnd = 0;
    let negativeOffsets = false;
    for (const s of t.samples) {
      if (s.cts < minCts) minCts = s.cts;
      if (s.cts + s.duration > maxCtsEnd) maxCtsEnd = s.cts + s.duration;
      if (s.cts < s.dts) negativeOffsets = true;
    }
    const presentation = Math.max(1, maxCtsEnd - minCts - t.skipStart);
    return { mediaDuration: last.dts + last.duration, minCts: minCts + t.skipStart, presentation, negativeOffsets, movieDuration: Math.round((presentation * movieTimescale) / t.timescale) };
  });
  const movieDuration = Math.max(...stats.map((s) => s.movieDuration));
  const w = new BoxWriter();
  const matrix = () => w.u32(0x00010000).u32(0).u32(0).u32(0).u32(0x00010000).u32(0).u32(0).u32(0).u32(0x40000000);

  w.box('moov', () => {
    w.fullBox('mvhd', 1, 0, () => {
      w.u64(0).u64(0).u32(movieTimescale).u64(movieDuration).u32(0x00010000).u16(0x0100).u16(0).u32(0).u32(0);
      matrix();
      w.zeros(24).u32(tracks.length + 1);
    });
    tracks.forEach((t, ti) => {
      const st = stats[ti]!;
      const isVideo = t.kind === 'video';
      w.box('trak', () => {
        w.fullBox('tkhd', 1, 3, () => {
          w.u64(0).u64(0).u32(ti + 1).u32(0).u64(st.movieDuration).u32(0).u32(0).u16(0).u16(0).u16(isVideo ? 0 : 0x0100).u16(0);
          matrix();
          if (isVideo) w.u32(t.codec.codedWidth << 16).u32(t.codec.codedHeight << 16);
          else w.u32(0).u32(0);
        });
        w.box('edts', () => {
          w.fullBox('elst', 1, 0, () => {
            w.u32(1).u64(st.movieDuration).u64(st.minCts).u16(1).u16(0);
          });
        });
        w.box('mdia', () => {
          w.fullBox('mdhd', 1, 0, () => {
            w.u64(0).u64(0).u32(t.timescale).u64(st.mediaDuration).u16(0x55c4).u16(0);
          });
          w.fullBox('hdlr', 0, 0, () => {
            w.u32(0).fourcc(isVideo ? 'vide' : 'soun').u32(0).u32(0).u32(0).bytes(new TextEncoder().encode(isVideo ? 'VideoHandler' : 'SoundHandler')).u8(0);
          });
          w.box('minf', () => {
            if (isVideo) w.fullBox('vmhd', 0, 1, () => w.u16(0).u16(0).u16(0).u16(0));
            else w.fullBox('smhd', 0, 0, () => w.u16(0).u16(0));
            w.box('dinf', () => {
              w.fullBox('dref', 0, 0, () => {
                w.u32(1);
                w.fullBox('url ', 0, 1, () => {});
              });
            });
            w.box('stbl', () => {
              w.fullBox('stsd', 0, 0, () => {
                w.u32(1);
                if (t.kind === 'video') writeAvc1(w, t.codec);
                else writeMp4a(w, t.codec);
              });
              writeStts(w, t.samples);
              if (t.samples.some((s) => s.cts !== s.dts)) writeCtts(w, t.samples, st.negativeOffsets);
              if (isVideo) {
                w.fullBox('stss', 0, 0, () => {
                  const keys = t.samples.map((s, i) => (s.sync ? i + 1 : -1)).filter((i) => i > 0);
                  w.u32(keys.length);
                  for (const k of keys) w.u32(k);
                });
              }
              w.fullBox('stsc', 0, 0, () => w.u32(1).u32(1).u32(1).u32(1));
              w.fullBox('stsz', 0, 0, () => {
                w.u32(0).u32(t.samples.length);
                for (const s of t.samples) w.u32(s.size);
              });
              w.fullBox('co64', 0, 0, () => {
                w.u32(t.samples.length);
                for (const s of t.samples) w.u64(s.offset);
              });
            });
          });
        });
      });
    });
  });
  return w.toUint8Array();
}

/** mp4a sample entry with an esds: AAC (OTI 0x40 + AudioSpecificConfig) or MP3 (OTI 0x6B, no config). */
function writeMp4a(w: BoxWriter, codec: AudioCodecConfig): void {
  const isMp3 = codec.codec === 'mp3';
  w.box('mp4a', () => {
    w.zeros(6).u16(1).zeros(8).u16(codec.channels).u16(16).u16(0).u16(0).u32(codec.sampleRate << 16);
    w.fullBox('esds', 0, 0, () => {
      const dsi = isMp3 ? new Uint8Array(0) : (codec.description ?? new Uint8Array(0));
      const dsiLen = isMp3 ? 0 : 2 + dsi.length;
      const dcdLen = 13 + dsiLen;
      const esdLen = 3 + 2 + dcdLen + 3;
      w.u8(3).u8(esdLen).u16(1).u8(0);
      w.u8(4).u8(dcdLen).u8(isMp3 ? 0x6b : 0x40).u8(0x15).u8(0).u16(0).u32(0).u32(0);
      if (!isMp3) w.u8(5).u8(dsi.length).bytes(dsi);
      w.u8(6).u8(1).u8(2);
    });
  });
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
