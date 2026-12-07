import { expect, type Page } from '@playwright/test';
import { join } from 'node:path';

export const FIXTURE_DIR = join(process.cwd(), 'fixtures');

export interface Snapshot {
  playback: string;
  playheadUs: number;
  clips: Array<{ id: string; timelineStartUs: number; sourceInUs: number; sourceOutUs: number; track: number; groupId?: string; gain: number; attachedAudio?: boolean }>;
  tracks: number;
  canvas: { width: number; height: number; fps: number };
  durationUs: number;
  notice: string | null;
  metrics: Record<string, number | string> | null;
  sources: Array<{ id: string; status: string; durationUs: number; hasAudio: boolean; peaks: number }>;
  trackKinds: string[];
  audioState: string;
}

export async function snapshot(page: Page): Promise<Snapshot> {
  return page.evaluate(() => {
    const app = (window as unknown as { __app: import('../../src/app').App }).__app;
    const s = app.state;
    const clips = s.timeline.tracks.flatMap((t, track) => t.clips.map((c) => ({ ...c, track })));
    let durationUs = 0;
    for (const c of clips) durationUs = Math.max(durationUs, c.timelineStartUs + Math.round((c.sourceOutUs - c.sourceInUs) / c.playbackRate));
    return {
      playback: s.playback,
      playheadUs: s.playheadUs,
      clips: clips.map((c) => ({ id: c.id, timelineStartUs: c.timelineStartUs, sourceInUs: c.sourceInUs, sourceOutUs: c.sourceOutUs, track: c.track, ...(c.groupId ? { groupId: c.groupId } : {}), gain: c.gain, ...(c.attachedAudio !== undefined ? { attachedAudio: c.attachedAudio } : {}) })),
      tracks: s.timeline.tracks.length,
      canvas: s.timeline.canvas,
      durationUs,
      notice: s.notice,
      metrics: s.metrics as unknown as Record<string, number | string> | null,
      sources: [...s.sources.values()].map((x) => ({ id: x.ref.id, status: x.status, durationUs: x.ref.durationUs, hasAudio: !!x.ref.audio, peaks: x.peaks?.data.length ?? 0 })),
      trackKinds: s.timeline.tracks.map((t) => t.kind),
      audioState: app.audio.contextState,
    };
  });
}

export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

export async function importFixture(page: Page, name: string): Promise<void> {
  await page.setInputFiles('#file-input', join(FIXTURE_DIR, name));
  await expect.poll(async () => (await snapshot(page)).sources.every((s) => s.status === 'ready'), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toMatch(/paused|ended/);
}

export async function seekAndSettle(page: Page, timeUs: number): Promise<void> {
  await page.evaluate((t) => (window as unknown as { __app: import('../../src/app').App }).__app.seek(t), timeUs);
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 10_000 }).toMatch(/paused|ended/);
  // The OffscreenCanvas commit reaches the screen on the next frame; give it one before screenshots.
  await page.waitForTimeout(60);
}

export interface Frame {
  mean: number;
  width: number;
  height: number;
  lum: Uint8Array;
}

/** Luminance plane of the preview canvas. */
export async function captureFrame(page: Page): Promise<Frame> {
  const buf = await page.locator('.preview canvas:not(.overlay)').screenshot({ type: 'png' });
  const { PNG } = await import('pngjs');
  const png = PNG.sync.read(buf);
  const lum = new Uint8Array(png.width * png.height);
  let sum = 0;
  for (let p = 0; p < lum.length; p++) {
    const i = p * 4;
    const l = (png.data[i]! * 299 + png.data[i + 1]! * 587 + png.data[i + 2]! * 114) / 1000;
    lum[p] = l;
    sum += l;
  }
  return { mean: sum / lum.length, width: png.width, height: png.height, lum };
}

/** Fraction of pixels whose luminance differs by more than `threshold`. */
export function frameDiff(a: Frame, b: Frame, threshold = 24): number {
  if (a.lum.length !== b.lum.length) return 1;
  let n = 0;
  for (let i = 0; i < a.lum.length; i++) if (Math.abs(a.lum[i]! - b.lum[i]!) > threshold) n++;
  return n / a.lum.length;
}
