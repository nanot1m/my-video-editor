import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { captureFrame, collectErrors, FIXTURE_DIR, type Frame, frameDiff, importFixture, seekAndSettle, snapshot } from './helpers';

const LONG = 'long.mp4';
const HUGE = 'huge.mp4';

test.skip(!existsSync(join(FIXTURE_DIR, LONG)), 'run `npm run fixtures -- --long`');

test('10-minute file: indexes from a small prefix, seeks anywhere, plays with bounded memory', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  const t0 = Date.now();
  await importFixture(page, LONG);
  const importMs = Date.now() - t0;
  const s0 = await snapshot(page);
  expect(s0.durationUs).toBe(600_000_000);
  expect(s0.notice).toMatch(/18000 frames/);
  // Metadata read must be a tiny fraction of the 323 MB file.
  const kib = Number(/reading (\d+) KiB/.exec(s0.notice!)?.[1]);
  expect(kib).toBeLessThan(2048);
  console.log(`import ${importMs} ms, metadata ${kib} KiB`);

  const seeks = [599_900_000, 300_000_000, 30_000_000, 450_123_456, 1_000_000];
  const frames: Frame[] = [];
  const latencies: number[] = [];
  for (const t of seeks) {
    const t1 = Date.now();
    await seekAndSettle(page, t);
    latencies.push(Date.now() - t1);
    frames.push(await captureFrame(page));
  }
  for (let i = 1; i < frames.length; i++) expect(frameDiff(frames[i - 1]!, frames[i]!)).toBeGreaterThan(0.005);
  console.log(`seek round-trips ms: ${latencies.join(', ')}`);
  const m1 = (await snapshot(page)).metrics!;
  expect(m1.lastSeekMs as number).toBeLessThan(1000);

  await seekAndSettle(page, 400_000_000);
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
  await page.waitForTimeout(4000);
  const s = await snapshot(page);
  const m = s.metrics!;
  expect(s.playback).toBe('playing');
  expect(s.playheadUs).toBeGreaterThan(403_000_000);
  expect(m.fps as number).toBeGreaterThanOrEqual(24);
  expect(m.decodedQueueSize as number).toBeLessThanOrEqual(16);
  expect(m.compressedCacheBytes as number).toBeLessThanOrEqual(96 * 1024 * 1024);
  expect(m.jsBufferBytesEstimate as number).toBeLessThan(120 * 1024 * 1024);
  console.log(`playing 720p: fps=${m.fps} dropped=${m.droppedFrames} cache=${m.compressedCacheBytes} throughput=${m.readThroughputBps}`);
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
  expect(errors.filter((e) => !/favicon|manifest/.test(e))).toEqual([]);
});

test('multi-GB file: open, seek and play without loading it', async ({ page }) => {
  test.skip(!existsSync(join(FIXTURE_DIR, HUGE)), 'run `npm run fixtures -- --huge`');
  test.setTimeout(300_000);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  const t0 = Date.now();
  await importFixture(page, HUGE);
  const s0 = await snapshot(page);
  console.log(`huge import ${Date.now() - t0} ms: ${s0.notice}`);
  expect(s0.durationUs).toBe(3_600_000_000);
  const kib = Number(/reading (\d+) KiB/.exec(s0.notice!)?.[1]);
  expect(kib).toBeLessThan(16 * 1024);

  for (const t of [3_599_000_000, 1_800_000_000, 42_000_000]) {
    const t1 = Date.now();
    await seekAndSettle(page, t);
    console.log(`seek to ${t / 1e6}s: ${Date.now() - t1} ms`);
  }
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
  await page.waitForTimeout(4000);
  const s = await snapshot(page);
  const m = s.metrics!;
  console.log(`playing 1080p: fps=${m.fps} dropped=${m.droppedFrames} cache=${m.compressedCacheBytes} js=${m.jsBufferBytesEstimate} index=${m.indexBytes}`);
  expect(s.playback).toBe('playing');
  expect(s.playheadUs).toBeGreaterThan(44_000_000);
  expect(m.jsBufferBytesEstimate as number).toBeLessThan(160 * 1024 * 1024);
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
});
