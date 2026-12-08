import { test, expect } from '@playwright/test';
import { captureFrame, collectErrors, frameDiff, importFixture, seekAndSettle, snapshot } from './helpers';

type AppWin = { __app: import('../../src/app').App };
const metrics = async (page: import('@playwright/test').Page) => (await snapshot(page)).metrics as Record<string, number>;

test('transform edits re-composite without touching the decoder', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'real-1080p.mp4');
  await seekAndSettle(page, 3_000_000);
  const id = (await snapshot(page)).clips[0]!.id;
  const m0 = await metrics(page);
  const t0 = Date.now();
  await page.evaluate((id) => {
    const app = (window as unknown as AppWin).__app;
    app.beginGesture();
    for (let i = 1; i <= 60; i++) app.transformPreview(id, { x: i * 4, y: i * 2, width: 1920 - i * 8, height: 1080 - i * 4, opacity: 1 });
  }, id);
  await expect.poll(async () => (await metrics(page)).reseeksSkipped, { timeout: 5000 }).toBeGreaterThanOrEqual(60);
  const elapsed = Date.now() - t0;
  const m1 = await metrics(page);
  expect(m1.decoderResets).toBe(m0.decoderResets);
  expect(m1.framesDecoded).toBe(m0.framesDecoded);
  expect(m1.seekCount).toBe(m0.seekCount);
  console.log(`60 transform updates in ${elapsed} ms, no decode`);
  // The composite reflects the final transform: content shrank, so the frame differs from the full-frame one.
  await page.waitForTimeout(100);
  const shrunk = await captureFrame(page);
  await page.evaluate((id) => (window as unknown as AppWin).__app.setClipTransform(id, { x: 0, y: 0, width: 1920, height: 1080, opacity: 1 }), id);
  await page.waitForTimeout(100);
  expect(frameDiff(shrunk, await captureFrame(page))).toBeGreaterThan(0.01);
  expect((await metrics(page)).decoderResets).toBe(m0.decoderResets);
  expect(errors.filter((e) => !/favicon|manifest/.test(e))).toEqual([]);
});

test('coarse scrubbing is fast and exact seeks refine to the right frame', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'real-1080p.mp4');
  // Reference frames via exact seeks.
  await seekAndSettle(page, 10_500_000);
  const exact = await captureFrame(page);
  const exactMs = (await metrics(page)).lastSeekMs;

  // Coarse seek to the same time shows the preceding keyframe quickly.
  await seekAndSettle(page, 20_000_000);
  const decodedBefore = (await metrics(page)).framesDecoded;
  await page.evaluate(() => (window as unknown as AppWin).__app.media.seek(10_500_000, true));
  await expect.poll(async () => (await snapshot(page)).playback).toBe('paused');
  await expect.poll(async () => (await metrics(page)).lastCoarseSeekMs).toBeGreaterThan(0);
  const afterCoarse = await metrics(page);
  const coarseMs = afterCoarse.lastCoarseSeekMs;
  console.log(`exact ${exactMs.toFixed(1)} ms, coarse ${coarseMs.toFixed(1)} ms`);
  expect(coarseMs).toBeLessThan(exactMs);
  // A coarse seek decodes a single keyframe.
  expect(afterCoarse.framesDecoded - decodedBefore).toBe(1);

  // scrub() refines automatically after the pointer rests.
  await page.evaluate(() => (window as unknown as AppWin).__app.scrub(10_500_000));
  await page.waitForTimeout(400);
  await expect.poll(async () => (await snapshot(page)).playback).toBe('paused');
  expect(frameDiff(exact, await captureFrame(page))).toBeLessThan(0.001);

  // Stepping forward inside a GOP continues the running decode instead of resetting.
  const before = await metrics(page);
  for (let i = 1; i <= 10; i++) await seekAndSettle(page, 10_500_000 + i * 33_367);
  await expect.poll(async () => (await metrics(page)).seeksContinued - before.seeksContinued).toBeGreaterThanOrEqual(10);
  expect((await metrics(page)).decoderResets).toBe(before.decoderResets);
  // And the continued frame equals a cold exact seek to the same time.
  const continued = await captureFrame(page);
  await seekAndSettle(page, 25_000_000);
  await seekAndSettle(page, 10_500_000 + 10 * 33_367);
  expect(frameDiff(continued, await captureFrame(page))).toBeLessThan(0.001);

  // Play after a coarse scrub starts from an exact frame.
  await page.evaluate(() => (window as unknown as AppWin).__app.media.seek(5_000_000, true));
  await expect.poll(async () => (await snapshot(page)).playback).toBe('paused');
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await page.waitForTimeout(1500);
  const s = await snapshot(page);
  expect(s.playback).toBe('playing');
  expect(s.playheadUs).toBeGreaterThan(6_000_000);
  expect((s.metrics as Record<string, number>).fps).toBeGreaterThanOrEqual(24);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
});

test('re-encode export crosses clip boundaries without stalling', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  await page.evaluate(() => {
    const app = (window as unknown as AppWin).__app;
    app.addTrack('video');
  });
  await page.setInputFiles('#file-input', 'fixtures/short-baseline.mp4');
  await expect.poll(async () => (await snapshot(page)).sources.every((s) => s.status === 'ready'), { timeout: 30_000 }).toBe(true);
  // Split the base clip at 3 s and end the overlay at 3 s so two tracks change at the same instant.
  await seekAndSettle(page, 3_000_000);
  await page.evaluate(() => {
    const app = (window as unknown as AppWin).__app;
    const base = app.state.timeline.tracks[0]!.clips[0]!;
    const over = app.state.timeline.tracks[1]!.clips[0]!;
    app.selectClip(base.id);
    app.splitAtPlayhead();
    app.beginGesture();
    app.trimPreview(over.id, 'out', 3_000_000);
    app.setClipTransform(over.id, { x: 0, y: 0, width: 320, height: 180, opacity: 1 });
  });
  const s = await snapshot(page);
  expect(s.clips.filter((c) => c.track === 0).length).toBe(2);
  const result = await page.evaluate(async () => {
    const app = (window as unknown as AppWin).__app;
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('boundary.mp4', { create: true });
    const t0 = performance.now();
    const r = await Promise.race([
      app.media.export(handle, app.state.timeline, () => {}),
      new Promise<'timeout'>((res) => setTimeout(() => res('timeout'), 60_000)),
    ]);
    return { r, ms: performance.now() - t0 };
  });
  expect(result.r).not.toBe('timeout');
  expect((result.r as { bytes: number }).bytes).toBeGreaterThan(100_000);
  console.log(`boundary export ${result.ms.toFixed(0)} ms`);
});
