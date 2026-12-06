import { MediaError } from '../../util/errors';
import { emptyTimeline, timelineDurationUs, type Timeline, type Track } from '../../timeline/model';
import { activeClipsAt, trackTimeToSource } from '../../timeline/mapping';
import type { ParsedMp4 } from '../mp4/Mp4Parser';
import type { MediaReader } from '../reader/MediaReader';
import { VideoDecoderSession, decoderConfigFrom } from '../codec/VideoDecoderSession';
import { loadChunks } from '../SampleLoader';
import { composite, type Layer } from '../render/Compositor';
import { MonotonicClock, type MediaClock } from './Clock';
import { TrackPlayer, type TrackPlayerOptions } from './TrackPlayer';
import type { Metrics, PlaybackState } from '../worker/protocol';

export interface OpenSource {
  id: string;
  reader: MediaReader;
  parsed: ParsedMp4;
  size: number;
}

export interface EngineEvents {
  onStatus(state: PlaybackState, timeUs: number): void;
  onTime(timeUs: number): void;
  onError(err: MediaError): void;
}

const PLAYER_OPTS: TrackPlayerOptions = { frameHighWater: 8, decodeHighWater: 12, batchSamples: 16 };

/**
 * Conductor over one TrackPlayer per track. Seeking primes every player at the same timeline time and
 * composites once all have their frame; playing runs a shared monotonic clock and composites on
 * requestAnimationFrame whenever any player's displayed frame changed. A generation counter cancels
 * stale async work across all players.
 */
export class PlaybackEngine {
  private readonly sources = new Map<string, OpenSource>();
  private timeline: Timeline = emptyTimeline();
  private players: TrackPlayer[] = [];
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private clock: MediaClock = new MonotonicClock();
  private state: PlaybackState = 'idle';
  private generation = 0;
  private playheadUs = 0;
  private wantPlaying = false;
  private rafId = 0;
  private lastTimePost = 0;
  private presented = 0;
  private fpsWindow: number[] = [];
  private seekTimes: number[] = [];
  private lastSeekMs = 0;
  private lastCoarseSeekMs = 0;
  private seekCount = 0;
  private reseeksSkipped = 0;
  private lastSeekCoarse = false;

  constructor(private readonly events: EngineEvents) {}

  addSource(src: OpenSource): void {
    this.sources.set(src.id, src);
  }

  removeSource(id: string): void {
    const s = this.sources.get(id);
    if (!s) return;
    this.sources.delete(id);
    s.reader.close?.();
    this.seek(this.playheadUs);
  }

  getSource(id: string): OpenSource | undefined {
    return this.sources.get(id);
  }

  setCanvas(canvas: OffscreenCanvas): void {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.render();
  }

  resize(width: number, height: number): void {
    if (!this.canvas) return;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.render();
  }

  /**
   * Applies a timeline update. Tracks whose clip timing is unchanged keep decoding; a transform,
   * opacity or canvas change is just a re-composite. Only tracks with timing changes are re-primed.
   */
  setTimeline(t: Timeline): void {
    const prev = this.timeline;
    this.timeline = t;
    while (this.players.length > t.tracks.length) this.players.pop()!.dispose();
    const changed: number[] = [];
    t.tracks.forEach((track, i) => {
      const p = this.players[i];
      if (p) {
        if (!sameTiming(prev.tracks[i], track)) changed.push(i);
        p.setTrack(track);
      } else {
        this.players.push(new TrackPlayer(track, (id) => this.sources.get(id), (e) => this.onPlayerError(e), PLAYER_OPTS));
        if (track.clips.length) changed.push(i);
      }
    });
    const dur = timelineDurationUs(t);
    const now = this.currentTimeUs();
    const playing = this.state === 'playing' || this.state === 'buffering' || this.state === 'seeking';
    if (changed.length === 0 && now <= dur && !playing) {
      this.reseeksSkipped++;
      this.render();
      if (dur === 0) this.setState('idle');
      else if (this.state === 'idle') this.setState('paused');
      return;
    }
    if (playing || now > dur || dur === 0 || changed.length === this.players.length) {
      this.seek(Math.min(now, dur));
      return;
    }
    // Paused: re-prime only the tracks whose timing changed, at the current playhead.
    this.generation++;
    const gen = this.generation;
    this.setState('seeking');
    Promise.all(changed.map((i) => this.players[i]!.prime(now, gen, false))).then(() => {
      if (gen !== this.generation) return;
      for (const i of changed) this.players[i]!.presentHead(now);
      this.render();
      this.setState(now >= dur ? 'ended' : 'paused');
    });
  }

  currentTimeUs(): number {
    return this.state === 'playing' ? this.clock.nowUs() : this.playheadUs;
  }

  /** `coarse` shows the nearest preceding keyframe only; used while scrubbing. */
  seek(timelineUs: number, coarse = false): void {
    const dur = timelineDurationUs(this.timeline);
    const t = Math.max(0, Math.min(dur, Math.round(timelineUs)));
    this.generation++;
    const gen = this.generation;
    this.stopRaf();
    this.playheadUs = t;
    this.lastSeekCoarse = coarse;
    this.clock.pause();
    this.clock.setTime(t);
    const started = performance.now();

    if (dur === 0) {
      for (const p of this.players) p.cancel(gen);
      this.render();
      this.setState('idle');
      return;
    }
    this.setState('seeking');
    const atEnd = t >= dur;
    const primeAt = atEnd ? Math.max(0, t - 1) : t;
    Promise.all(this.players.map((p) => p.prime(primeAt, gen, coarse))).then(() => {
      if (gen !== this.generation) return;
      const ms = performance.now() - started;
      if (coarse) this.lastCoarseSeekMs = ms;
      else {
        this.lastSeekMs = ms;
        this.seekTimes.push(ms);
        if (this.seekTimes.length > 50) this.seekTimes.shift();
      }
      this.seekCount++;
      for (const p of this.players) p.presentHead(primeAt);
      this.render();
      if (this.wantPlaying && !atEnd) this.startClock();
      else {
        this.setState(atEnd ? 'ended' : 'paused');
        if (atEnd) this.wantPlaying = false;
      }
    });
  }

  play(): void {
    const dur = timelineDurationUs(this.timeline);
    if (dur === 0) return;
    if (this.state === 'ended' || this.playheadUs >= dur) {
      this.wantPlaying = true;
      this.seek(0);
      return;
    }
    this.wantPlaying = true;
    // A coarse scrub left only keyframes queued; prime exactly before the clock starts.
    if (this.lastSeekCoarse) {
      this.seek(this.playheadUs);
      return;
    }
    if (this.state === 'paused') this.startClock();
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

  /** Steps by one frame of the topmost clip under the playhead (or 1/fps in gaps). */
  step(frames: number): void {
    this.pause();
    const active = activeClipsAt(this.timeline, this.playheadUs);
    const top = active[active.length - 1];
    const frameUs = Math.round(1_000_000 / this.timeline.canvas.fps);
    if (!top) {
      this.seek(this.playheadUs + Math.sign(frames) * frameUs);
      return;
    }
    const track = this.timeline.tracks[top.trackIndex]!;
    const pos = trackTimeToSource(track, this.playheadUs);
    const src = pos && this.sources.get(pos.clip.sourceId);
    if (!pos || !src) {
      this.seek(this.playheadUs + Math.sign(frames) * frameUs);
      return;
    }
    const index = src.parsed.index;
    let i = index.findSampleAtPts(pos.sourceTimeUs);
    let n = Math.abs(frames);
    while (n-- > 0) {
      const np = index.ptsPosition(i) + Math.sign(frames);
      if (np < 0 || np >= index.length) break;
      i = index.data.ptsOrder[np]!;
    }
    const pts = index.ptsUs(i);
    const t = pos.clip.timelineStartUs + Math.round((pts - pos.clip.sourceInUs) / pos.clip.playbackRate);
    this.seek(Math.max(0, t));
  }

  private onPlayerError(err: MediaError): void {
    this.events.onError(err);
    this.setState('error');
    this.stopRaf();
  }

  private startClock(): void {
    this.clock.start(this.playheadUs);
    this.setState('playing');
    this.startRaf();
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
    const dur = timelineDurationUs(this.timeline);
    if (this.state === 'buffering') {
      const now = this.playheadUs;
      if (!this.players.some((p) => p.isStarving(now))) {
        this.clock.start(now);
        this.setState('playing');
      } else return;
    }
    const now = this.clock.nowUs();
    if (now >= dur) {
      for (const p of this.players) p.advance(dur);
      this.render();
      this.finish(dur);
      return;
    }
    let changed = false;
    for (const p of this.players) if (p.advance(now)) changed = true;
    if (changed) {
      this.render();
      this.presented++;
      const t = performance.now();
      this.fpsWindow.push(t);
      while (this.fpsWindow.length && this.fpsWindow[0]! < t - 1000) this.fpsWindow.shift();
    }
    if (this.players.some((p) => p.isStarving(now))) {
      this.playheadUs = this.clock.pause();
      this.setState('buffering');
      return;
    }
    const wall = performance.now();
    if (wall - this.lastTimePost > 100) {
      this.lastTimePost = wall;
      this.events.onTime(now);
    }
  }

  private finish(dur: number): void {
    this.playheadUs = dur;
    this.clock.pause();
    this.clock.setTime(dur);
    this.wantPlaying = false;
    this.stopRaf();
    this.setState('ended');
    this.events.onTime(dur);
  }

  private render(): void {
    if (!this.ctx || !this.canvas) return;
    const layers: Layer[] = [];
    this.players.forEach((p, i) => {
      const track = this.timeline.tracks[i];
      const f = p.currentFrame;
      if (!f || !track?.visible) return;
      // Transforms are read from the live timeline so edits apply without re-decoding.
      const clip = track.clips.find((c) => c.id === f.clipId);
      if (clip) layers.push({ frame: f.frame, transform: clip.transform });
    });
    composite(this.ctx, this.canvas.width, this.canvas.height, this.timeline.canvas, layers);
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
    const src = this.sources.values().next().value as OpenSource | undefined;
    let hits = 0;
    let misses = 0;
    let compressed = 0;
    let throughput = 0;
    let indexBytes = 0;
    let sourceSize = 0;
    for (const s of this.sources.values()) {
      const rs = s.reader.stats?.();
      hits += rs?.cacheHits ?? 0;
      misses += rs?.cacheMisses ?? 0;
      compressed += rs?.cachedBytes ?? 0;
      throughput += rs?.throughputBps ?? 0;
      for (const b of s.parsed.index.transferables()) indexBytes += b.byteLength;
      sourceSize += s.size;
    }
    let decodedQueue = 0;
    let decodedBytes = 0;
    let decodeQueue = 0;
    let dropped = 0;
    let resets = 0;
    let decoded = 0;
    let preroll = 0;
    let continued = 0;
    for (const p of this.players) {
      continued += p.seeksContinued;
      decodedQueue += p.queued;
      decodedBytes += p.bytesEstimate();
      decodeQueue += p.decodeQueueSize;
      dropped += p.dropped;
      resets += p.decoderResets;
      decoded += p.framesDecoded;
      preroll += p.prerollDropped;
    }
    return {
      state: this.state,
      fps: this.fpsWindow.length,
      droppedFrames: dropped,
      presentedFrames: this.presented,
      decodeQueueSize: decodeQueue,
      decodedQueueSize: decodedQueue,
      decodedQueueBytesEstimate: decodedBytes,
      compressedCacheBytes: compressed,
      readThroughputBps: throughput,
      cacheHitRate: hits + misses > 0 ? hits / (hits + misses) : 0,
      cacheHits: hits,
      cacheMisses: misses,
      lastSeekMs: this.lastSeekMs,
      avgSeekMs: this.seekTimes.length ? this.seekTimes.reduce((a, b) => a + b, 0) / this.seekTimes.length : 0,
      seekCount: this.seekCount,
      jsBufferBytesEstimate: compressed + indexBytes,
      indexBytes,
      sourceSize: src ? sourceSize : 0,
      decoderResets: resets,
      framesDecoded: decoded,
      prerollDropped: preroll,
      hardwareAccelerated: 'unknown',
      tracks: this.players.length,
      lastCoarseSeekMs: this.lastCoarseSeekMs,
      seeksContinued: continued,
      reseeksSkipped: this.reseeksSkipped,
    };
  }

  /** Decodes a single frame at a source time with a throwaway decoder. Used for thumbnails. */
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
    this.generation++;
    this.stopRaf();
    for (const p of this.players) p.dispose();
    this.players = [];
    for (const s of this.sources.values()) s.reader.close?.();
    this.sources.clear();
  }
}

/** Equal clip ids and timing; transforms and opacity may differ. */
function sameTiming(a: Track | undefined, b: Track): boolean {
  if (!a || a.visible !== b.visible || a.clips.length !== b.clips.length) return false;
  for (let i = 0; i < a.clips.length; i++) {
    const x = a.clips[i]!;
    const y = b.clips[i]!;
    if (
      x.id !== y.id ||
      x.sourceId !== y.sourceId ||
      x.timelineStartUs !== y.timelineStartUs ||
      x.sourceInUs !== y.sourceInUs ||
      x.sourceOutUs !== y.sourceOutUs ||
      x.playbackRate !== y.playbackRate
    )
      return false;
  }
  return true;
}
