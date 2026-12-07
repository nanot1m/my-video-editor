import type { Timeline } from '../timeline/model';

interface Scheduled {
  source: AudioBufferSourceNode;
  gain: GainNode;
  endCtxTime: number;
}

/**
 * Main-thread audio sink. PCM chunks from the worker are scheduled as gapless AudioBufferSourceNodes
 * on the AudioContext timeline; the context clock is reported back so the worker can follow it.
 * Graph: source → clip gain → track gain → master.
 */
export class AudioOutput {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private trackGains = new Map<number, GainNode>();
  private scheduled: Scheduled[] = [];
  private startCtxTime = 0;
  private startMediaUs = 0;
  private running = false;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private timeline: Timeline | null = null;

  constructor(private readonly postClock: (mediaUs: number, sentAt: number) => void) {}

  get available(): boolean {
    return typeof AudioContext !== 'undefined';
  }

  get contextState(): AudioContextState | 'none' {
    return this.ctx?.state ?? 'none';
  }

  private ensure(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
      this.ctx.onstatechange = () => this.onStateChange?.(this.ctx!.state);
    }
    return this.ctx;
  }

  onStateChange: ((state: AudioContextState) => void) | null = null;

  /**
   * Must be called from a user gesture: Chrome only lets a context start (or resume) with user
   * activation, and the worker's "audio started" message arrives outside any gesture.
   */
  unlock(): Promise<void> {
    const ctx = this.ensure();
    return ctx.state === 'running' ? Promise.resolve() : ctx.resume().catch(() => {});
  }

  setTimeline(t: Timeline): void {
    this.timeline = t;
    if (!this.ctx) return;
    for (const [i, g] of this.trackGains) {
      const track = t.tracks[i];
      g.gain.value = track && !track.muted && track.visible ? track.volume : 0;
    }
  }

  private trackGain(index: number): GainNode {
    const ctx = this.ensure();
    let g = this.trackGains.get(index);
    if (!g) {
      g = ctx.createGain();
      g.connect(this.master!);
      this.trackGains.set(index, g);
      const track = this.timeline?.tracks[index];
      g.gain.value = track && !track.muted && track.visible ? track.volume : 0;
    }
    return g;
  }

  /** Media time now, derived from the context clock. */
  mediaTimeUs(): number {
    if (!this.ctx || !this.running) return this.startMediaUs;
    return this.startMediaUs + (this.ctx.currentTime - this.startCtxTime) * 1_000_000;
  }

  start(atUs: number): void {
    const ctx = this.ensure();
    if (ctx.state === 'suspended') void ctx.resume();
    this.stopSources();
    this.startMediaUs = atUs;
    // Small lead so the first buffers have time to arrive before the clock reaches them.
    this.startCtxTime = ctx.currentTime + 0.05;
    this.running = true;
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = setInterval(() => this.postClock(this.mediaTimeUs(), Date.now()), 50);
    this.postClock(this.mediaTimeUs(), Date.now());
  }

  stop(): void {
    this.running = false;
    this.stopSources();
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = null;
  }

  private stopSources(): void {
    for (const s of this.scheduled) {
      try {
        s.source.stop();
      } catch {
        // already stopped
      }
      s.source.disconnect();
      s.gain.disconnect();
    }
    this.scheduled = [];
  }

  schedule(trackIndex: number, timelineUs: number, sampleRate: number, channels: number, data: Float32Array, gain: number): void {
    if (!this.running || !this.ctx) return;
    const ctx = this.ctx;
    const frames = data.length / channels;
    if (frames <= 0) return;
    const buffer = ctx.createBuffer(channels, frames, sampleRate);
    for (let ch = 0; ch < channels; ch++) buffer.copyToChannel(data.subarray(ch * frames, (ch + 1) * frames) as Float32Array<ArrayBuffer>, ch);
    const when = this.startCtxTime + (timelineUs - this.startMediaUs) / 1_000_000;
    const now = ctx.currentTime;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const g = ctx.createGain();
    g.gain.value = gain;
    source.connect(g);
    g.connect(this.trackGain(trackIndex));
    const entry: Scheduled = { source, gain: g, endCtxTime: when + buffer.duration };
    if (when >= now) source.start(when);
    else {
      // Late chunk: play the remaining part from the right offset instead of shifting everything.
      const offset = now - when;
      if (offset >= buffer.duration) return;
      source.start(now, offset);
    }
    this.scheduled.push(entry);
    source.onended = () => {
      const i = this.scheduled.indexOf(entry);
      if (i >= 0) this.scheduled.splice(i, 1);
      source.disconnect();
      g.disconnect();
    };
  }

  get scheduledCount(): number {
    return this.scheduled.length;
  }
}
