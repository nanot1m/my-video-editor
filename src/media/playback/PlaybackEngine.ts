import { MediaError } from '../../util/errors';
import { clipEndUs, timelineDurationUs, type Clip, type Timeline } from '../../timeline/model';
import { sourceToTimeline, timelineToSource } from '../../timeline/mapping';
import type { ParsedMp4 } from '../mp4/Mp4Parser';
import type { SampleIndex } from '../mp4/SampleIndex';
import type { MediaReader } from '../reader/MediaReader';
import { VideoDecoderSession, decoderConfigFrom } from '../codec/VideoDecoderSession';
import { loadChunks, prefetchRange } from '../SampleLoader';
import type { FrameRenderer } from '../render/FrameRenderer';
import { MonotonicClock, type MediaClock } from './Clock';
import type { Metrics, PlaybackState } from '../worker/protocol';

export interface OpenSource {
  id: string;
  reader: MediaReader;
  parsed: ParsedMp4;
  size: number;
}

interface DecodedFrame {
  frame: VideoFrame;
  timelineUs: number;
}

/** Where the feeder is in the current clip, in decode indices. */
interface FeedCursor {
  clipIndex: number;
  clip: Clip;
  source: OpenSource;
  nextIdx: number;
  /** Inclusive last decode index needed for this clip. */
  endIdx: number;
  /** Frames with pts below this are pre-roll from the keyframe and are closed on output. */
  dropBeforePts: number;
}

export interface EngineOptions {
  frameHighWater: number;
  frameLowWater: number;
  decodeHighWater: number;
  batchSamples: number;
}

export interface EngineEvents {
  onStatus(state: PlaybackState, timeUs: number): void;
  onTime(timeUs: number): void;
  onError(err: MediaError): void;
}

/** How far the clock may run past the last presented frame before we declare a stall. */
const STALL_THRESHOLD_US = 120_000;

const DEFAULTS: EngineOptions = { frameHighWater: 8, frameLowWater: 3, decodeHighWater: 12, batchSamples: 16 };

/**
 * Single state machine for seeking and playback. A seek primes the pipeline at a timeline time by
 * decoding from the preceding keyframe and discarding pre-roll; while paused the head of the decoded
 * queue is the exact frame for that time, and play() just starts the clock over the same queue.
 *
 * Every seek bumps `generation`; async work checks it after each await and bails out when stale,
 * which gives latest-seek-wins without locks. The decoder is reset on each new generation.
 */
export class PlaybackEngine {
  private readonly sources = new Map<string, OpenSource>();
  private timeline: Timeline = { clips: [] };
  private decoder: VideoDecoderSession | null = null;
  private renderer: FrameRenderer | null = null;
  private clock: MediaClock = new MonotonicClock();
  private opts: EngineOptions;

  private state: PlaybackState = 'idle';
  private generation = 0;
  private abort = new AbortController();
  private feed: FeedCursor | null = null;
  private feedEnded = false;
  private frames: DecodedFrame[] = [];
  private demand = Promise.withResolvers<void>();
  private primed = Promise.withResolvers<void>();
  private lastPresented: DecodedFrame | null = null;
  private playheadUs = 0;
  private wantPlaying = false;
  private rafId = 0;
  private lastTimePost = 0;

  private presented = 0;
  private dropped = 0;
  private prerollDropped = 0;
  private fpsWindow: number[] = [];
  private seekTimes: number[] = [];
  private lastSeekMs = 0;
  private seekCount = 0;
  private seekStartedAt = 0;

  constructor(
    private readonly events: EngineEvents,
    opts: Partial<EngineOptions> = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  addSource(src: OpenSource): void {
    this.sources.set(src.id, src);
  }

  removeSource(id: string): void {
    const s = this.sources.get(id);
    if (!s) return;
    this.sources.delete(id);
    s.reader.close?.();
    if (this.feed?.source.id === id) this.seek(this.playheadUs);
  }

  getSource(id: string): OpenSource | undefined {
    return this.sources.get(id);
  }

  setRenderer(r: FrameRenderer): void {
    this.renderer = r;
    if (this.lastPresented) r.draw(this.lastPresented.frame);
    else r.clear();
  }

  resize(width: number, height: number): void {
    if (!this.renderer) return;
    this.renderer.resize(width, height);
    if (this.lastPresented) this.renderer.draw(this.lastPresented.frame);
    else this.renderer.clear();
  }

  setTimeline(t: Timeline): void {
    this.timeline = t;
    const dur = timelineDurationUs(t);
    const target = Math.min(this.currentTimeUs(), dur);
    this.seek(target);
  }

  currentTimeUs(): number {
    return this.state === 'playing' ? this.clock.nowUs() : this.playheadUs;
  }

  seek(timelineUs: number): void {
    const dur = timelineDurationUs(this.timeline);
    const t = Math.max(0, Math.min(dur, Math.round(timelineUs)));
    this.beginGeneration();
    this.playheadUs = t;
    this.clock.pause();
    this.clock.setTime(t);
    this.seekStartedAt = performance.now();

    const pos = timelineToSource(this.timeline, t);
    if (!pos || this.timeline.clips.length === 0) {
      this.feed = null;
      this.feedEnded = true;
      this.releaseLastPresented();
      this.renderer?.clear();
      this.setState(this.timeline.clips.length === 0 ? 'idle' : 'paused');
      return;
    }
    const src = this.sources.get(pos.clip.sourceId);
    if (!src) {
      this.events.onError(new MediaError('file-missing', `Source ${pos.clip.sourceId} is not open`));
      this.setState('error');
      return;
    }

    this.setState('seeking');
    const gen = this.generation;
    const atEnd = t >= dur;
    this.startFeed(pos.clipIndex, pos.clip, src, atEnd ? pos.clip.sourceOutUs - 1 : pos.sourceTimeUs);
    this.primed = Promise.withResolvers<void>();
    void this.pump(gen);
    void this.primed.promise.then(() => {
      if (gen !== this.generation) return;
      this.lastSeekMs = performance.now() - this.seekStartedAt;
      this.seekTimes.push(this.lastSeekMs);
      if (this.seekTimes.length > 50) this.seekTimes.shift();
      this.seekCount++;
      if (this.wantPlaying && !atEnd) this.startClock();
      else {
        const head = this.frames[0];
        if (head) this.present(head, false);
        this.setState(atEnd ? 'ended' : 'paused');
        if (atEnd) this.wantPlaying = false;
      }
    });
  }

  play(): void {
    if (this.timeline.clips.length === 0) return;
    if (this.state === 'ended' || this.playheadUs >= timelineDurationUs(this.timeline)) {
      this.wantPlaying = true;
      this.seek(0);
      return;
    }
    this.wantPlaying = true;
    if (this.state === 'paused') {
      if (this.frames.length > 0 || this.feedEnded) this.startClock();
      else this.seek(this.playheadUs);
    }
  }

  pause(): void {
    this.wantPlaying = false;
    if (this.state === 'playing' || this.state === 'buffering') {
      this.playheadUs = this.clock.pause();
      this.stopRaf();
      this.setState('paused');
      this.events.onTime(this.playheadUs);
    }
  }

  /** Moves by whole source frames in presentation order. */
  step(frames: number): void {
    this.pause();
    const pos = timelineToSource(this.timeline, this.playheadUs);
    if (!pos) return;
    const src = this.sources.get(pos.clip.sourceId);
    if (!src) return;
    const index = src.parsed.index;
    let i = index.findSampleAtPts(pos.sourceTimeUs);
    let n = Math.abs(frames);
    while (n-- > 0) {
      const p = index.ptsPosition(i);
      const np = p + Math.sign(frames);
      if (np < 0 || np >= index.length) break;
      i = index.data.ptsOrder[np]!;
    }
    let pts = index.ptsUs(i);
    let t: number;
    if (pts < pos.clip.sourceInUs) t = pos.clip.timelineStartUs - 1;
    else if (pts >= pos.clip.sourceOutUs) t = clipEndUs(pos.clip);
    else t = sourceToTimeline(pos.clip, pts);
    this.seek(Math.max(0, t));
  }

  private beginGeneration(): void {
    this.generation++;
    this.abort.abort();
    this.abort = new AbortController();
    this.stopRaf();
    this.decoder?.reset();
    for (const f of this.frames) f.frame.close();
    this.frames = [];
    this.feed = null;
    this.feedEnded = false;
    this.signalDemand();
  }

  private ensureDecoder(src: OpenSource): VideoDecoderSession {
    if (!this.decoder) {
      this.decoder = new VideoDecoderSession(
        (frame) => this.onFrame(frame),
        (err) => this.onDecoderError(err),
        () => this.signalDemand(),
      );
    }
    this.decoder.configure(src.id, decoderConfigFrom(src.parsed.codec));
    return this.decoder;
  }

  private onDecoderError(err: MediaError): void {
    this.events.onError(err);
    this.decoder?.close();
    this.decoder = null;
    this.setState('error');
  }

  /** Last decode index whose frame lies inside [in, out) of the clip, including reorder tail. */
  private clipEndDecodeIdx(index: SampleIndex, clip: Clip): number {
    const lastShown = index.findSampleAtPts(Math.max(clip.sourceInUs, clip.sourceOutUs - 1));
    return index.decodeRangeFor(lastShown).end;
  }

  private startFeed(clipIndex: number, clip: Clip, source: OpenSource, sourceTimeUs: number): void {
    const index = source.parsed.index;
    const t = Math.max(clip.sourceInUs, Math.min(clip.sourceOutUs - 1, sourceTimeUs));
    const target = index.findSampleAtPts(t);
    const start = index.keyframeBefore(target);
    this.feed = {
      clipIndex,
      clip,
      source,
      nextIdx: start,
      endIdx: Math.max(index.decodeRangeFor(target).end, this.clipEndDecodeIdx(index, clip)),
      dropBeforePts: Math.max(index.ptsUs(target), clip.sourceInUs),
    };
    this.feedEnded = false;
  }

  private advanceFeed(): boolean {
    if (!this.feed) return false;
    const nextIndex = this.feed.clipIndex + 1;
    const clip = this.timeline.clips[nextIndex];
    if (!clip) return false;
    const src = this.sources.get(clip.sourceId);
    if (!src) {
      this.events.onError(new MediaError('file-missing', `Source ${clip.sourceId} is not open`));
      return false;
    }
    this.startFeed(nextIndex, clip, src, clip.sourceInUs);
    return true;
  }

  private signalDemand(): void {
    this.demand.resolve();
  }

  /** Decoded frames plus inputs still queued bound what the decoder can hand us, so both count. */
  private inFlight(): number {
    return this.frames.length + (this.decoder?.queueSize ?? 0);
  }

  private hasDemand(): boolean {
    return this.inFlight() < this.opts.frameHighWater && (this.decoder?.queueSize ?? 0) < this.opts.decodeHighWater;
  }

  private async waitForDemand(gen: number): Promise<void> {
    while (gen === this.generation && !this.hasDemand()) {
      this.demand = Promise.withResolvers<void>();
      await this.demand.promise;
    }
  }

  /** Feeds compressed samples into the decoder while there is demand. One pump runs per generation. */
  private async pump(gen: number): Promise<void> {
    try {
      while (gen === this.generation && this.feed) {
        await this.waitForDemand(gen);
        if (gen !== this.generation) return;
        const feed = this.feed;
        if (!feed) return;
        const decoder = this.ensureDecoder(feed.source);
        const index = feed.source.parsed.index;

        if (feed.nextIdx > feed.endIdx) {
          await decoder.flush();
          if (gen !== this.generation) return;
          if (!this.advanceFeed()) {
            this.feedEnded = true;
            this.feed = null;
            // Nothing decoded in this generation (e.g. zero-length tail): unblock the seek.
            this.primed.resolve();
            return;
          }
          continue;
        }

        const budget = Math.max(1, Math.min(this.opts.batchSamples, this.opts.frameHighWater - this.inFlight()));
        const batchEnd = Math.min(feed.endIdx, feed.nextIdx + budget - 1);
        const signal = this.abort.signal;
        let chunks: EncodedVideoChunk[];
        try {
          chunks = await loadChunks(index, feed.source.reader, feed.nextIdx, batchEnd, signal);
        } catch (e) {
          if (gen !== this.generation || MediaError.isAbort(e)) return;
          throw e;
        }
        if (gen !== this.generation || this.feed !== feed) return;
        for (const c of chunks) decoder.decode(c);
        feed.nextIdx = batchEnd + 1;

        const ahead = prefetchRange(index, feed.nextIdx, this.opts.batchSamples * 2);
        if (ahead && feed.nextIdx <= feed.endIdx) feed.source.reader.prefetch?.(ahead.offset, ahead.length, signal);
      }
    } catch (e) {
      if (gen !== this.generation) return;
      const err = e instanceof MediaError ? e : new MediaError('read-failed', String(e), e);
      this.events.onError(err);
      this.setState('error');
    }
  }

  private onFrame(frame: VideoFrame): void {
    const feed = this.feed;
    if (!feed || this.state === 'error') {
      frame.close();
      return;
    }
    const pts = frame.timestamp;
    if (pts < feed.dropBeforePts || pts >= feed.clip.sourceOutUs) {
      frame.close();
      this.prerollDropped++;
      return;
    }
    this.frames.push({ frame, timelineUs: sourceToTimeline(feed.clip, pts) });
    this.primed.resolve();
    if (this.state === 'buffering' && (this.frames.length >= this.opts.frameLowWater || this.feedEnded)) {
      this.resumeFromBuffering();
    }
  }

  private startClock(): void {
    this.clock.start(this.playheadUs);
    this.setState('playing');
    this.startRaf();
  }

  private resumeFromBuffering(): void {
    const head = this.frames[0];
    // Re-anchor the clock on the next frame so the stall doesn't register as late frames.
    this.clock.start(head ? head.timelineUs : this.playheadUs);
    this.setState('playing');
  }

  private startRaf(): void {
    if (this.rafId) return;
    const loop = () => {
      this.rafId = 0;
      if (this.state !== 'playing' && this.state !== 'buffering') return;
      this.tick();
      if (this.state === 'playing' || this.state === 'buffering') this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private stopRaf(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
  }

  private tick(): void {
    const decoderIdle = (this.decoder?.queueSize ?? 0) === 0;
    if (this.frames.length === 0 && this.feedEnded && decoderIdle) {
      this.finish();
      return;
    }
    if (this.state !== 'playing') return;
    const now = this.clock.nowUs();
    let due: DecodedFrame | null = null;
    while (this.frames.length > 0 && this.frames[0]!.timelineUs <= now) {
      const f = this.frames.shift()!;
      if (due) {
        due.frame.close();
        this.dropped++;
      }
      due = f;
    }
    if (due) {
      this.present(due, true);
      this.signalDemand();
    }
    if (this.frames.length === 0 && !due) {
      const last = this.lastPresented;
      const lastEnd = last ? last.timelineUs + (last.frame.duration ?? 0) : now;
      if (now - lastEnd > STALL_THRESHOLD_US) {
        this.playheadUs = this.clock.pause();
        this.setState('buffering');
        this.signalDemand();
        return;
      }
    }
    const wall = performance.now();
    if (wall - this.lastTimePost > 100) {
      this.lastTimePost = wall;
      this.events.onTime(now);
    }
  }

  private finish(): void {
    const dur = timelineDurationUs(this.timeline);
    this.playheadUs = dur;
    this.clock.pause();
    this.clock.setTime(dur);
    this.wantPlaying = false;
    this.stopRaf();
    this.setState('ended');
    this.events.onTime(dur);
  }

  private present(f: DecodedFrame, counted: boolean): void {
    this.renderer?.draw(f.frame);
    this.releaseLastPresented();
    this.lastPresented = f;
    if (this.frames[0] === f) this.frames.shift();
    if (counted) {
      this.presented++;
      const t = performance.now();
      this.fpsWindow.push(t);
      while (this.fpsWindow.length && this.fpsWindow[0]! < t - 1000) this.fpsWindow.shift();
    }
  }

  private releaseLastPresented(): void {
    if (this.lastPresented) {
      this.lastPresented.frame.close();
      this.lastPresented = null;
    }
  }

  private setState(s: PlaybackState): void {
    if (this.state === s) return;
    this.state = s;
    this.events.onStatus(s, this.currentTimeUs());
  }

  getState(): PlaybackState {
    return this.state;
  }

  metrics(): Metrics {
    const src = this.feed?.source ?? this.sources.values().next().value;
    const rs = src?.reader.stats?.();
    const hits = rs?.cacheHits ?? 0;
    const misses = rs?.cacheMisses ?? 0;
    let decodedBytes = 0;
    for (const f of this.frames) decodedBytes += f.frame.allocationSize?.() ?? 0;
    if (this.lastPresented) decodedBytes += this.lastPresented.frame.allocationSize?.() ?? 0;
    let indexBytes = 0;
    for (const s of this.sources.values()) for (const b of s.parsed.index.transferables()) indexBytes += b.byteLength;
    const compressed = rs?.cachedBytes ?? 0;
    return {
      state: this.state,
      fps: this.fpsWindow.length,
      droppedFrames: this.dropped,
      presentedFrames: this.presented,
      decodeQueueSize: this.decoder?.queueSize ?? 0,
      decodedQueueSize: this.frames.length,
      decodedQueueBytesEstimate: decodedBytes,
      compressedCacheBytes: compressed,
      readThroughputBps: rs?.throughputBps ?? 0,
      cacheHitRate: hits + misses > 0 ? hits / (hits + misses) : 0,
      cacheHits: hits,
      cacheMisses: misses,
      lastSeekMs: this.lastSeekMs,
      avgSeekMs: this.seekTimes.length ? this.seekTimes.reduce((a, b) => a + b, 0) / this.seekTimes.length : 0,
      seekCount: this.seekCount,
      jsBufferBytesEstimate: compressed + indexBytes,
      indexBytes,
      sourceSize: src?.size ?? 0,
      decoderResets: this.decoder?.resets ?? 0,
      framesDecoded: this.decoder?.decoded ?? 0,
      prerollDropped: this.prerollDropped,
      hardwareAccelerated: 'unknown',
    };
  }

  /** Decodes a single frame at a source time without touching playback state. Used for thumbnails. */
  async decodeStill(src: OpenSource, sourceTimeUs: number, signal?: AbortSignal): Promise<VideoFrame | null> {
    const index = src.parsed.index;
    const target = index.findSampleAtPts(Math.max(0, Math.min(src.parsed.durationUs - 1, sourceTimeUs)));
    const range = index.decodeRangeFor(target);
    const targetPts = index.ptsUs(target);
    const result: { frame: VideoFrame | null } = { frame: null };
    const done = Promise.withResolvers<void>();
    const dec = new VideoDecoderSession(
      (frame) => {
        if (frame.timestamp === targetPts && !result.frame) result.frame = frame;
        else frame.close();
      },
      (err) => done.reject(err),
      () => {},
    );
    try {
      dec.configure(src.id, decoderConfigFrom(src.parsed.codec));
      const chunks = await loadChunks(index, src.reader, range.start, range.end, signal);
      for (const c of chunks) dec.decode(c);
      await Promise.race([dec.flush(), done.promise]);
      return result.frame;
    } finally {
      dec.close();
    }
  }

  dispose(): void {
    this.beginGeneration();
    this.releaseLastPresented();
    this.decoder?.close();
    for (const s of this.sources.values()) s.reader.close?.();
    this.sources.clear();
  }
}
