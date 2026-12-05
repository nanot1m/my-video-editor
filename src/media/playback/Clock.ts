/**
 * Media clock abstraction. The playback engine never reads wall time directly so an audio-master
 * implementation can replace this one without touching scheduling code.
 */
export interface MediaClock {
  readonly running: boolean;
  rate: number;
  nowUs(): number;
  start(atUs: number): void;
  pause(): number;
  setTime(atUs: number): void;
}

export class MonotonicClock implements MediaClock {
  private baseUs = 0;
  private startedAt = 0;
  running = false;
  rate = 1;

  constructor(private readonly now: () => number = () => performance.now()) {}

  nowUs(): number {
    if (!this.running) return this.baseUs;
    return this.baseUs + (this.now() - this.startedAt) * 1000 * this.rate;
  }

  start(atUs: number): void {
    this.baseUs = atUs;
    this.startedAt = this.now();
    this.running = true;
  }

  pause(): number {
    if (this.running) {
      this.baseUs = this.nowUs();
      this.running = false;
    }
    return this.baseUs;
  }

  setTime(atUs: number): void {
    this.baseUs = atUs;
    this.startedAt = this.now();
  }
}
