import { MediaError } from '../../util/errors';
import { clipEndUs, type Clip, type Track } from '../../timeline/model';
import { clipIndexAt, nextClipIndexAfter, sourceToTimeline } from '../../timeline/mapping';
import type { SampleIndex } from '../mp4/SampleIndex';
import { VideoDecoderSession, decoderConfigFrom } from '../codec/VideoDecoderSession';
import { loadChunks, prefetchRange } from '../SampleLoader';
import type { OpenSource } from './PlaybackEngine';

export interface DecodedFrame {
  frame: VideoFrame;
  timelineUs: number;
  /** Timeline time at which this frame's clip ends; the frame must not be shown past it. */
  clipEndUs: number;
  clipId: string;
  clipStartUs: number;
}

interface FeedCursor {
  clipIndex: number;
  clip: Clip;
  source: OpenSource;
  gopStart: number;
  nextIdx: number;
  endIdx: number;
  dropBeforePts: number;
}

export interface TrackPlayerOptions {
  frameHighWater: number;
  decodeHighWater: number;
  batchSamples: number;
}

/**
 * Decode pipeline for one track: walks its clips in order, decodes from the preceding keyframe,
 * discards pre-roll, and keeps a bounded queue of frames tagged with timeline time. Owns one decoder.
 * Cancellation is by generation: every await re-checks `gen` and bails when stale.
 */
export class TrackPlayer {
  private decoder: VideoDecoderSession | null = null;
  private feed: FeedCursor | null = null;
  private frames: DecodedFrame[] = [];
  private current: DecodedFrame | null = null;
  /** Resolved and replaced on every wake, so a waiter always holds the promise the next wake resolves. */
  private demand = Promise.withResolvers<void>();

  private wake(): void {
    const d = this.demand;
    this.demand = Promise.withResolvers<void>();
    d.resolve();
  }
  private primed = Promise.withResolvers<void>();
  private gen = 0;
  private abort = new AbortController();
  /** Timeline time of the frame the current prime is waiting for. */
  private primeTargetUs = -Infinity;
  feedEnded = true;
  prerollDropped = 0;
  dropped = 0;
  seeksContinued = 0;
  /** True after a coarse (keyframe-only) prime; playback must re-prime exactly first. */
  coarse = false;

  constructor(
    private track: Track,
    private readonly getSource: (id: string) => OpenSource | undefined,
    private readonly onError: (err: MediaError) => void,
    private readonly opts: TrackPlayerOptions,
  ) {}

  setTrack(track: Track): void {
    this.track = track;
  }

  get queued(): number {
    return this.frames.length;
  }

  get decodeQueueSize(): number {
    return this.decoder?.queueSize ?? 0;
  }

  get decoderResets(): number {
    return this.decoder?.resets ?? 0;
  }

  get framesDecoded(): number {
    return this.decoder?.decoded ?? 0;
  }

  get currentFrame(): DecodedFrame | null {
    return this.current;
  }

  bytesEstimate(): number {
    let n = 0;
    for (const f of this.frames) n += f.frame.allocationSize?.() ?? 0;
    if (this.current) n += this.current.frame.allocationSize?.() ?? 0;
    return n;
  }

  /**
   * Starts decoding at a timeline time. Resolves once the frame for that time is queued (or the track
   * has nothing there). `coarse` decodes only the preceding keyframe for fast scrubbing feedback.
   * A forward exact seek inside the GOP already being decoded continues it instead of resetting.
   */
  prime(timelineUs: number, gen: number, coarse = false): Promise<void> {
    const track = this.track;
    let clipIndex = clipIndexAt(track, timelineUs);
    let clip = clipIndex >= 0 ? track.clips[clipIndex]! : undefined;
    if (clip && timelineUs >= clipEndUs(clip)) clip = undefined;

    if (!coarse && clip && track.visible && this.canContinue(clip, timelineUs)) {
      this.seeksContinued++;
      this.coarse = false;
      const index = this.feed!.source.parsed.index;
      const sourceTime = clip.sourceInUs + Math.round((timelineUs - clip.timelineStartUs) * clip.playbackRate);
      const target = index.findSampleAtPts(Math.max(clip.sourceInUs, Math.min(clip.sourceOutUs - 1, sourceTime)));
      this.feed!.dropBeforePts = Math.max(index.ptsUs(target), clip.sourceInUs);
      this.primeTargetUs = sourceToTimeline(clip, index.ptsUs(target));
      this.primed = Promise.withResolvers<void>();
      // Frames before the new target will never be shown; drop them so a full queue can't stall the pump.
      while (this.frames.length > 1 && this.frames[0]!.timelineUs < this.primeTargetUs && this.frames[1]!.timelineUs <= this.primeTargetUs) {
        this.frames.shift()!.frame.close();
      }
      const last = this.frames[this.frames.length - 1];
      if ((last && last.timelineUs >= this.primeTargetUs) || this.feedEnded) this.primed.resolve();
      this.wake();
      return this.primed.promise;
    }

    this.cancel(gen);
    this.coarse = coarse;
    this.primed = Promise.withResolvers<void>();
    if (!clip || !track.visible) this.clearCurrent();
    if (!clip) {
      // Inside a gap: start with the next clip so playback picks it up when the clock reaches it.
      clipIndex = nextClipIndexAfter(track, timelineUs);
      clip = clipIndex >= 0 ? track.clips[clipIndex] : undefined;
      if (!clip || !track.visible) {
        this.feedEnded = true;
        this.primed.resolve();
        return this.primed.promise;
      }
      if (!this.startFeed(clipIndex, clip, clip.sourceInUs, false)) return this.primed.promise;
      // Nothing is due yet, so the seek is satisfied immediately; decoding continues in the background.
      this.primed.resolve();
      void this.pump(gen);
      return this.primed.promise;
    }
    if (!track.visible) {
      this.feedEnded = true;
      this.primed.resolve();
      return this.primed.promise;
    }
    const local = timelineUs - clip.timelineStartUs;
    const sourceTime = clip.sourceInUs + Math.round(local * clip.playbackRate);
    if (!this.startFeed(clipIndex, clip, sourceTime, coarse)) return this.primed.promise;
    void this.pump(gen);
    return this.primed.promise;
  }

  /** Same clip, same GOP, target not behind what's already shown: the running feed will reach it. */
  private canContinue(clip: Clip, timelineUs: number): boolean {
    const feed = this.feed;
    if (!feed || this.coarse || feed.clip.id !== clip.id) return false;
    if (feed.clip.sourceInUs !== clip.sourceInUs || feed.clip.timelineStartUs !== clip.timelineStartUs) return false;
    const index = feed.source.parsed.index;
    const sourceTime = clip.sourceInUs + Math.round((timelineUs - clip.timelineStartUs) * clip.playbackRate);
    const target = index.findSampleAtPts(Math.max(clip.sourceInUs, Math.min(clip.sourceOutUs - 1, sourceTime)));
    if (index.keyframeBefore(target) !== feed.gopStart) return false;
    const shownUs = this.current?.timelineUs ?? -Infinity;
    return timelineUs >= shownUs;
  }

  private clearCurrent(): void {
    this.current?.frame.close();
    this.current = null;
  }

  /** Stops all work for the previous generation and closes queued frames (keeps the current frame for display). */
  cancel(gen: number): void {
    this.gen = gen;
    this.abort.abort();
    this.abort = new AbortController();
    this.decoder?.reset();
    for (const f of this.frames) f.frame.close();
    this.frames = [];
    this.feed = null;
    this.feedEnded = false;
    this.wake();
  }

  /** Advances to `now`: returns true if the displayed frame changed. */
  advance(now: number): boolean {
    let changed = false;
    while (this.frames.length > 0 && this.frames[0]!.timelineUs <= now) {
      const f = this.frames.shift()!;
      if (this.current) {
        if (changed) this.dropped++;
        this.current.frame.close();
      }
      this.current = f;
      changed = true;
    }
    const cur = this.current;
    if (cur && (now >= cur.clipEndUs || now < cur.clipStartUs)) {
      cur.frame.close();
      this.current = null;
      changed = true;
    }
    if (changed) this.wake();
    return changed;
  }

  /** Shows the head frame immediately (used right after a seek while paused). */
  presentHead(now: number): void {
    this.advance(now);
    if (!this.current && this.frames.length > 0 && this.frames[0]!.timelineUs <= now + 1) {
      this.current = this.frames.shift()!;
    }
  }

  /** True when the clock has run past the last queued frame and more are expected. */
  isStarving(now: number): boolean {
    if (this.frames.length > 0) return false;
    if (this.feedEnded && this.decodeQueueSize === 0) return false;
    const feed = this.feed;
    if (!feed) return false;
    // Not starving if we're in a gap before the next clip.
    if (now < feed.clip.timelineStartUs) return false;
    const cur = this.current;
    const lastEnd = cur ? cur.timelineUs + (cur.frame.duration ?? 0) : feed.clip.timelineStartUs;
    return now - lastEnd > 120_000;
  }

  /** Resolves once a frame at or past `now` is available or the track has no more frames. */
  async waitForFrame(now: number, gen: number): Promise<void> {
    while (gen === this.gen && this.isStarving(now)) {
      await Promise.race([this.demand.promise, this.primed.promise]);
      if (this.frames.length > 0) return;
      await new Promise((r) => setTimeout(r, 4));
    }
  }

  /** Sequential access for export: returns the frame displayed at `t`, decoding as needed. */
  async frameAt(t: number, gen: number): Promise<DecodedFrame | null> {
    const feedingAhead = () => !this.feedEnded || this.decodeQueueSize > 0 || this.frames.length > 0;
    for (let i = 0; i < 100_000 && gen === this.gen; i++) {
      this.advance(t);
      const head = this.frames[0];
      if (this.current && (!head || head.timelineUs > t)) return this.current;
      if (!this.current && head && head.timelineUs > t) return null;
      if (!feedingAhead()) return this.current;
      if (this.feed && t < this.feed.clip.timelineStartUs) return null;
      await Promise.race([this.demand.promise, new Promise((r) => setTimeout(r, 2))]);
    }
    return null;
  }

  private ensureDecoder(src: OpenSource): VideoDecoderSession {
    if (!this.decoder) {
      this.decoder = new VideoDecoderSession(
        (frame) => this.onFrame(frame),
        (err) => {
          this.onError(err);
          this.decoder?.close();
          this.decoder = null;
        },
        () => this.wake(),
      );
    }
    this.decoder.configure(src.id, decoderConfigFrom(src.parsed.codec));
    return this.decoder;
  }

  private clipEndDecodeIdx(index: SampleIndex, clip: Clip): number {
    const lastShown = index.findSampleAtPts(Math.max(clip.sourceInUs, clip.sourceOutUs - 1));
    return index.decodeRangeFor(lastShown).end;
  }

  private startFeed(clipIndex: number, clip: Clip, sourceTimeUs: number, coarse: boolean): boolean {
    const source = this.getSource(clip.sourceId);
    if (!source) {
      this.onError(new MediaError('file-missing', `Source for clip is not open`));
      this.feedEnded = true;
      this.primed.resolve();
      return false;
    }
    const index = source.parsed.index;
    const t = Math.max(clip.sourceInUs, Math.min(clip.sourceOutUs - 1, sourceTimeUs));
    const target = index.findSampleAtPts(t);
    const gopStart = index.keyframeBefore(target);
    // Coarse: just the keyframe, unless it falls before the clip's in-point (then the exact frame is needed anyway).
    const useCoarse = coarse && index.ptsUs(gopStart) >= clip.sourceInUs;
    const shown = useCoarse ? gopStart : target;
    this.feed = {
      clipIndex,
      clip,
      source,
      gopStart,
      nextIdx: gopStart,
      endIdx: useCoarse ? gopStart : Math.max(index.decodeRangeFor(target).end, this.clipEndDecodeIdx(index, clip)),
      dropBeforePts: Math.max(index.ptsUs(shown), clip.sourceInUs),
    };
    this.primeTargetUs = sourceToTimeline(clip, index.ptsUs(shown));
    this.feedEnded = false;
    return true;
  }

  private advanceFeed(): boolean {
    if (!this.feed) return false;
    const next = this.track.clips[this.feed.clipIndex + 1];
    if (!next || this.coarse) return false;
    return this.startFeed(this.feed.clipIndex + 1, next, next.sourceInUs, false);
  }

  private inFlight(): number {
    return this.frames.length + this.decodeQueueSize;
  }

  private hasDemand(): boolean {
    return this.inFlight() < this.opts.frameHighWater && this.decodeQueueSize < this.opts.decodeHighWater;
  }

  private async waitForDemand(gen: number): Promise<void> {
    while (gen === this.gen && !this.hasDemand()) await this.demand.promise;
  }

  private async pump(gen: number): Promise<void> {
    try {
      while (gen === this.gen && this.feed) {
        await this.waitForDemand(gen);
        if (gen !== this.gen) return;
        const feed = this.feed;
        if (!feed) return;
        const decoder = this.ensureDecoder(feed.source);
        const index = feed.source.parsed.index;
        if (feed.nextIdx > feed.endIdx) {
          await decoder.flush();
          if (gen !== this.gen) return;
          if (!this.advanceFeed()) {
            this.feedEnded = true;
            this.feed = null;
            this.primed.resolve();
            this.wake();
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
          if (gen !== this.gen || MediaError.isAbort(e)) return;
          throw e;
        }
        if (gen !== this.gen || this.feed !== feed) return;
        for (const c of chunks) decoder.decode(c);
        feed.nextIdx = batchEnd + 1;
        const ahead = prefetchRange(index, feed.nextIdx, this.opts.batchSamples * 2);
        if (ahead && feed.nextIdx <= feed.endIdx) feed.source.reader.prefetch?.(ahead.offset, ahead.length, signal);
      }
    } catch (e) {
      if (gen !== this.gen) return;
      this.onError(e instanceof MediaError ? e : new MediaError('read-failed', String(e), e));
      this.feedEnded = true;
      this.primed.resolve();
    }
  }

  private onFrame(frame: VideoFrame): void {
    const feed = this.feed;
    if (!feed) {
      frame.close();
      return;
    }
    const pts = frame.timestamp;
    if (pts < feed.dropBeforePts || pts >= feed.clip.sourceOutUs) {
      frame.close();
      this.prerollDropped++;
      return;
    }
    const timelineUs = sourceToTimeline(feed.clip, pts);
    this.frames.push({ frame, timelineUs, clipEndUs: clipEndUs(feed.clip), clipId: feed.clip.id, clipStartUs: feed.clip.timelineStartUs });
    if (timelineUs >= this.primeTargetUs) this.primed.resolve();
    this.wake();
  }

  dispose(): void {
    this.cancel(this.gen + 1);
    this.current?.frame.close();
    this.current = null;
    this.decoder?.close();
    this.decoder = null;
  }
}
