import { MediaError } from '../../util/errors';
import { clipEndUs, type Clip, type Track } from '../../timeline/model';
import { clipIndexAt, nextClipIndexAfter, sourceToTimeline } from '../../timeline/mapping';
import { loadChunks } from '../SampleLoader';
import type { OpenSource } from './PlaybackEngine';

export interface PcmChunk {
  trackIndex: number;
  clipId: string;
  timelineUs: number;
  sampleRate: number;
  channels: number;
  /** Planar float samples, channel after channel. */
  data: Float32Array;
  gain: number;
}

interface Feed {
  clipIndex: number;
  clip: Clip;
  source: OpenSource;
  nextIdx: number;
  endIdx: number;
  /** Source time the first delivered sample must not precede. */
  startSourceUs: number;
}

/**
 * Decodes one audio track's clips into PCM chunks tagged with timeline time, staying a bounded
 * lead ahead of the clock. AAC frames are independently decodable, so a seek starts at the frame
 * containing the target and trims the leading samples.
 */
export class AudioTrackPlayer {
  private decoder: AudioDecoder | null = null;
  private configuredFor: string | null = null;
  private feed: Feed | null = null;
  private gen = 0;
  private abort = new AbortController();
  private leadUs = 0;
  private wakeP = Promise.withResolvers<void>();

  private wake(): void {
    const w = this.wakeP;
    this.wakeP = Promise.withResolvers<void>();
    w.resolve();
  }
  private pumping = false;
  feedEnded = true;
  framesDecoded = 0;

  constructor(
    private track: Track,
    private readonly getSource: (id: string) => OpenSource | undefined,
    private readonly emit: (chunk: PcmChunk, transfer: ArrayBuffer) => void,
    private readonly onError: (err: MediaError) => void,
    private readonly trackIndex: number,
    private readonly maxLeadUs = 1_500_000,
  ) {}

  setTrack(track: Track): void {
    this.track = track;
  }

  get lastEmittedUs(): number {
    return this.leadUs;
  }

  /** Starts delivering audio from `timelineUs`; delivery continues as `advance` moves the clock. */
  prime(timelineUs: number, gen: number): void {
    this.cancel(gen);
    const track = this.track;
    if (!track.visible || track.muted) {
      this.feedEnded = true;
      return;
    }
    let clipIndex = clipIndexAt(track, timelineUs);
    let clip = clipIndex >= 0 ? track.clips[clipIndex]! : undefined;
    if (clip && timelineUs >= clipEndUs(clip)) clip = undefined;
    if (!clip) {
      clipIndex = nextClipIndexAfter(track, timelineUs);
      clip = clipIndex >= 0 ? track.clips[clipIndex] : undefined;
      if (!clip) {
        this.feedEnded = true;
        return;
      }
      this.startFeed(clipIndex, clip, clip.sourceInUs);
    } else {
      this.startFeed(clipIndex, clip, clip.sourceInUs + Math.round((timelineUs - clip.timelineStartUs) * clip.playbackRate));
    }
    this.clockUs = timelineUs;
    void this.pump(gen);
  }

  private clockUs = 0;

  /** Tells the player where the clock is so it can keep its lead bounded. */
  advance(nowUs: number): void {
    this.clockUs = nowUs;
    this.wake();
  }

  cancel(gen: number): void {
    this.gen = gen;
    this.abort.abort();
    this.abort = new AbortController();
    this.decoder?.reset();
    this.configuredFor = null;
    this.feed = null;
    this.feedEnded = false;
    this.leadUs = 0;
    this.wake();
  }

  private startFeed(clipIndex: number, clip: Clip, sourceTimeUs: number): void {
    const source = this.getSource(clip.sourceId);
    const audio = source?.parsed.audio;
    if (!source || !audio) {
      this.feedEnded = true;
      return;
    }
    const idx = audio.index;
    const start = Math.max(clip.sourceInUs, Math.min(clip.sourceOutUs - 1, sourceTimeUs, audio.durationUs - 1));
    const first = idx.findSampleAtPts(start);
    const lastUs = Math.min(clip.sourceOutUs, audio.durationUs) - 1;
    const last = idx.findSampleAtPts(Math.max(start, lastUs));
    this.feed = { clipIndex, clip, source, nextIdx: first, endIdx: last, startSourceUs: start };
    this.feedEnded = false;
  }

  private ensureDecoder(src: OpenSource): AudioDecoder {
    if (!this.decoder || this.decoder.state === 'closed') {
      this.decoder = new AudioDecoder({
        output: (data) => this.onAudio(data),
        error: (e) => {
          this.onError(new MediaError('decoder-error', `Audio decoder: ${e.message}`, e));
          this.feedEnded = true;
        },
      });
      this.configuredFor = null;
    }
    if (this.configuredFor !== src.id) {
      const a = src.parsed.audio!;
      const cfg: AudioDecoderConfig = { codec: a.codec.codec, sampleRate: a.codec.sampleRate, numberOfChannels: a.codec.channels };
      if (a.codec.description) cfg.description = a.codec.description;
      this.decoder.configure(cfg);
      this.configuredFor = src.id;
    }
    return this.decoder;
  }

  private async pump(gen: number): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (gen === this.gen && this.feed) {
        // Stay at most maxLead ahead of the clock.
        while (gen === this.gen && this.leadUs > this.clockUs + this.maxLeadUs) {
          await Promise.race([this.wakeP.promise, new Promise((r) => setTimeout(r, 50))]);
        }
        if (gen !== this.gen) return;
        const feed = this.feed;
        if (!feed) return;
        const decoder = this.ensureDecoder(feed.source);
        const idx = feed.source.parsed.audio!.index;
        if (feed.nextIdx > feed.endIdx) {
          await decoder.flush();
          if (gen !== this.gen) return;
          const next = this.track.clips[feed.clipIndex + 1];
          if (!next) {
            this.feedEnded = true;
            this.feed = null;
            return;
          }
          this.startFeed(feed.clipIndex + 1, next, next.sourceInUs);
          continue;
        }
        const batchEnd = Math.min(feed.endIdx, feed.nextIdx + 24);
        let chunks: EncodedAudioChunk[] | EncodedVideoChunk[];
        try {
          chunks = await loadChunks(idx, feed.source.reader, feed.nextIdx, batchEnd, this.abort.signal);
        } catch (e) {
          if (gen !== this.gen || MediaError.isAbort(e)) return;
          throw e;
        }
        if (gen !== this.gen || this.feed !== feed) return;
        for (const c of chunks as EncodedVideoChunk[]) {
          const data = new Uint8Array(c.byteLength);
          c.copyTo(data);
          const init: EncodedAudioChunkInit = { type: 'key', timestamp: c.timestamp, data };
          if (c.duration !== null) init.duration = c.duration;
          decoder.decode(new EncodedAudioChunk(init));
        }
        feed.nextIdx = batchEnd + 1;
        while (gen === this.gen && decoder.decodeQueueSize > 8) await new Promise((r) => setTimeout(r, 2));
      }
    } catch (e) {
      if (gen !== this.gen) return;
      this.onError(e instanceof MediaError ? e : new MediaError('read-failed', String(e), e));
      this.feedEnded = true;
    } finally {
      this.pumping = false;
    }
  }

  private onAudio(data: AudioData): void {
    const feed = this.feed;
    if (!feed) {
      data.close();
      return;
    }
    try {
      this.framesDecoded++;
      const clip = feed.clip;
      const rate = data.sampleRate;
      const frames = data.numberOfFrames;
      const channels = data.numberOfChannels;
      const startUs = data.timestamp;
      const endUs = startUs + Math.round((frames * 1_000_000) / rate);
      const fromUs = Math.max(startUs, feed.startSourceUs, clip.sourceInUs);
      const toUs = Math.min(endUs, clip.sourceOutUs);
      if (toUs <= fromUs) return;
      const skip = Math.round(((fromUs - startUs) * rate) / 1_000_000);
      const keep = Math.min(frames - skip, Math.round(((toUs - fromUs) * rate) / 1_000_000));
      if (keep <= 0) return;
      const out = new Float32Array(keep * channels);
      const fmt = data.format ?? 'f32-planar';
      if (fmt === 'f32-planar') {
        for (let ch = 0; ch < channels; ch++) {
          data.copyTo(out.subarray(ch * keep, (ch + 1) * keep), { planeIndex: ch, frameOffset: skip, frameCount: keep, format: 'f32-planar' });
        }
      } else {
        // Interleaved formats: request f32-planar conversion plane by plane (Chrome supports this).
        for (let ch = 0; ch < channels; ch++) {
          data.copyTo(out.subarray(ch * keep, (ch + 1) * keep), { planeIndex: ch, frameOffset: skip, frameCount: keep, format: 'f32-planar' });
        }
      }
      const timelineUs = sourceToTimeline(clip, fromUs);
      this.leadUs = timelineUs + Math.round((keep * 1_000_000) / rate);
      this.emit({ trackIndex: this.trackIndex, clipId: clip.id, timelineUs, sampleRate: rate, channels, data: out, gain: clip.gain }, out.buffer);
    } finally {
      data.close();
    }
  }

  dispose(): void {
    this.cancel(this.gen + 1);
    this.decoder?.close();
    this.decoder = null;
  }
}
