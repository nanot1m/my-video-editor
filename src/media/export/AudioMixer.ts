import type { Timeline, Track } from '../../timeline/model';
import { clipEndUs } from '../../timeline/model';
import { loadChunks } from '../SampleLoader';
import { audioView, type OpenSource } from '../playback/PlaybackEngine';

export const AUDIO_RATE = 48000;
export const AUDIO_CHANNELS = 2;

interface Decoded {
  startUs: number;
  rate: number;
  channels: number;
  planes: Float32Array[];
}

/** Sequential decoder over one audio track's clips, delivering sample-accurate PCM for any time range. */
class TrackSource {
  private decoder: AudioDecoder | null = null;
  private configuredFor: string | null = null;
  private buffered: Decoded[] = [];
  private clipIndex = -1;
  private nextSample = 0;
  private endSample = -1;
  private pendingFlush: Promise<void> | null = null;

  constructor(
    private readonly track: Track,
    private readonly getSource: (id: string) => OpenSource | undefined,
  ) {}

  /** Mixes this track's contribution for [startUs, startUs + frames/rate) into `out` (planar, AUDIO_RATE). */
  async mixInto(out: Float32Array[], startUs: number, frames: number): Promise<void> {
    const endUs = startUs + (frames * 1_000_000) / AUDIO_RATE;
    for (let ci = 0; ci < this.track.clips.length; ci++) {
      const clip = this.track.clips[ci]!;
      if (clipEndUs(clip) <= startUs || clip.timelineStartUs >= endUs) continue;
      const src = this.getSource(clip.sourceId);
      const audio = src?.parsed.audio;
      if (!src || !audio) continue;
      const gain = clip.gain * (this.track.muted ? 0 : this.track.volume);
      if (gain === 0) continue;
      // Source range needed for this block.
      const fromSrc = clip.sourceInUs + Math.max(0, startUs - clip.timelineStartUs) * clip.playbackRate;
      const toSrc = Math.min(clip.sourceOutUs, clip.sourceInUs + (endUs - clip.timelineStartUs) * clip.playbackRate);
      await this.ensureDecoded(src, ci, fromSrc, toSrc);
      // Chunk timestamps are whole microseconds but frame lengths aren't, so time-range tests would let
      // neighbouring chunks overlap by a fraction of a sample. Address source samples by index instead.
      const chunks = this.buffered
        .map((d) => ({ d, start: Math.round((d.startUs * d.rate) / 1_000_000), len: d.planes[0]!.length }))
        .sort((x, y) => x.start - y.start);
      let k = 0;
      for (let i = 0; i < frames; i++) {
        const tUs = startUs + (i * 1_000_000) / AUDIO_RATE;
        const sUs = clip.sourceInUs + (tUs - clip.timelineStartUs) * clip.playbackRate;
        if (sUs < clip.sourceInUs || sUs >= clip.sourceOutUs) continue;
        const c0 = chunks[0];
        if (!c0) break;
        const srcPos = (sUs * c0.d.rate) / 1_000_000;
        const idx = Math.floor(srcPos);
        while (k < chunks.length && chunks[k]!.start + chunks[k]!.len <= idx) k++;
        const c = chunks[k];
        if (!c || idx < c.start) continue;
        const frac = srcPos - idx;
        const i0 = idx - c.start;
        const next = chunks[k + 1];
        for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
          const plane = c.d.planes[Math.min(ch, c.d.channels - 1)]!;
          const a = plane[i0]!;
          const b = i0 + 1 < c.len ? plane[i0 + 1]! : next && next.start === c.start + c.len ? next.d.planes[Math.min(ch, next.d.channels - 1)]![0]! : a;
          out[ch]![i]! += (a + (b - a) * frac) * gain;
        }
      }
      // Drop decoded data that ends before the block start; nothing will need it again.
      this.buffered = this.buffered.filter((d) => d.startUs + (d.planes[0]!.length * 1_000_000) / d.rate > fromSrc - 50_000);
    }
  }

  private async ensureDecoded(src: OpenSource, clipIndex: number, fromSrc: number, toSrc: number): Promise<void> {
    const audio = src.parsed.audio!;
    const idx = audio.index;
    if (this.clipIndex !== clipIndex || this.configuredFor !== src.id) {
      await this.pendingFlush;
      this.decoder?.close();
      this.decoder = new AudioDecoder({
        output: (data) => {
          const planes: Float32Array[] = [];
          for (let ch = 0; ch < data.numberOfChannels; ch++) {
            const p = new Float32Array(data.numberOfFrames);
            data.copyTo(p, { planeIndex: ch, format: 'f32-planar' });
            planes.push(p);
          }
          this.buffered.push({ startUs: data.timestamp, rate: data.sampleRate, channels: data.numberOfChannels, planes });
          data.close();
        },
        error: () => {},
      });
      const cfg: AudioDecoderConfig = { codec: audio.codec.codec, sampleRate: audio.codec.sampleRate, numberOfChannels: audio.codec.channels };
      if (audio.codec.description) cfg.description = audio.codec.description;
      this.decoder.configure(cfg);
      this.configuredFor = src.id;
      this.clipIndex = clipIndex;
      this.buffered = [];
      this.pendingFlush = null;
      this.nextSample = idx.findSampleAtPts(Math.max(0, Math.min(audio.durationUs - 1, fromSrc)));
      this.endSample = idx.length - 1;
    }
    const need = idx.findSampleAtPts(Math.max(0, Math.min(audio.durationUs - 1, toSrc)));
    // Flushing between blocks would reset the codec's overlap state and glitch every block boundary,
    // so decode well ahead instead and wait until outputs cover the block; flush only at the clip's end.
    const target = Math.min(this.endSample, need + 8);
    if (this.nextSample <= target) {
      const chunks = await loadChunks(idx, src.reader, this.nextSample, target);
      for (const c of chunks) {
        const data = new Uint8Array(c.byteLength);
        c.copyTo(data);
        const init: EncodedAudioChunkInit = { type: 'key', timestamp: c.timestamp, data };
        if (c.duration !== null) init.duration = c.duration;
        this.decoder!.decode(new EncodedAudioChunk(init));
      }
      this.nextSample = target + 1;
    }
    if (this.nextSample > this.endSample) {
      this.pendingFlush ??= this.decoder!.flush().catch(() => {});
      await this.pendingFlush;
      return;
    }
    const covered = () => this.buffered.some((d) => d.startUs + (d.planes[0]!.length * 1_000_000) / d.rate >= toSrc + 1000);
    for (let i = 0; i < 500 && !covered(); i++) await new Promise((r) => setTimeout(r, 1));
  }

  dispose(): void {
    this.decoder?.close();
    this.decoder = null;
    this.buffered = [];
  }
}

/** Sums every audible audio track into AUDIO_RATE stereo planar blocks for the encoder. */
export class AudioMixer {
  private readonly sources: TrackSource[];

  constructor(timeline: Timeline, getSource: (id: string) => OpenSource | undefined) {
    this.sources = timeline.tracks
      .filter((t) => t.visible && !t.muted)
      .map(audioView)
      .filter((t) => t.clips.length > 0)
      .map((t) => new TrackSource(t, getSource));
  }

  /** Returns `frames` planar stereo samples starting at `startUs`, as one Float32Array (L then R). */
  async render(startUs: number, frames: number): Promise<Float32Array> {
    const out = [new Float32Array(frames), new Float32Array(frames)];
    for (const s of this.sources) await s.mixInto(out, startUs, frames);
    const joined = new Float32Array(frames * AUDIO_CHANNELS);
    for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
      const plane = out[ch]!;
      for (let i = 0; i < frames; i++) plane[i] = Math.max(-1, Math.min(1, plane[i]!));
      joined.set(plane, ch * frames);
    }
    return joined;
  }

  dispose(): void {
    for (const s of this.sources) s.dispose();
  }
}
