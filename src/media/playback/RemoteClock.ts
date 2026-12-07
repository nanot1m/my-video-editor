import type { MediaClock } from './Clock';

/**
 * Clock anchored by timestamps posted from the main thread's AudioContext. Between anchors it
 * extrapolates with performance.now(), so video presentation follows the audio hardware clock
 * with at most one message interval of drift, which an anchor then corrects.
 */
export class RemoteClock implements MediaClock {
  private baseUs = 0;
  private anchorWall = 0;
  running = false;
  rate = 1;
  /** Wall-clock ms of the last anchor received, for staleness checks. */
  lastAnchorAt = 0;

  nowUs(): number {
    if (!this.running) return this.baseUs;
    return this.baseUs + (performance.now() - this.anchorWall) * 1000 * this.rate;
  }

  start(atUs: number): void {
    this.baseUs = atUs;
    this.anchorWall = performance.now();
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
    this.anchorWall = performance.now();
  }

  /** `ageMs` is how long ago the main thread sampled `mediaUs` (message latency). */
  anchor(mediaUs: number, ageMs: number): void {
    if (!this.running) return;
    this.baseUs = mediaUs + ageMs * 1000 * this.rate;
    this.anchorWall = performance.now();
    this.lastAnchorAt = this.anchorWall;
  }
}
