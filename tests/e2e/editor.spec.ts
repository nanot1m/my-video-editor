import { test, expect } from '@playwright/test';
import { captureFrame, collectErrors, frameDiff, importFixture, seekAndSettle, snapshot } from './helpers';


for (const fixture of ['short-bframes.mp4', 'moov-at-end.mp4', 'short-baseline.mp4', 'vfr.mp4', 'real-1080p.mp4']) {
  test(`opens ${fixture}, seeks frame-accurately, plays to the end`, async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/');
    await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
    await importFixture(page, fixture);

    const s0 = await snapshot(page);
    expect(s0.clips.filter((c) => c.track === 0).length).toBe(1);
    expect(s0.durationUs).toBeGreaterThan(5_000_000);
    expect(s0.notice).toMatch(/(640x360|1920x1080) avc1/);

    await seekAndSettle(page, 1_000_000);
    const a = await captureFrame(page);
    expect(a.mean).toBeGreaterThan(1);
    await seekAndSettle(page, 4_500_000);
    const b = await captureFrame(page);
    expect(frameDiff(a, b)).toBeGreaterThan(0.005);
    await seekAndSettle(page, 1_000_000);
    const a2 = await captureFrame(page);
    expect(frameDiff(a, a2)).toBeLessThan(0.001);

    // Seek to the last frame and beyond.
    await seekAndSettle(page, s0.durationUs - 1);
    await seekAndSettle(page, s0.durationUs);
    expect((await snapshot(page)).playback).toBe('ended');

    // Play the last two seconds to the end.
    await seekAndSettle(page, s0.durationUs - 2_000_000);
    await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
    await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toBe('ended');
    const end = await snapshot(page);
    expect(end.playheadUs).toBe(end.durationUs);
    expect(end.metrics!.presentedFrames as number).toBeGreaterThan(30);
    expect(errors.filter((e) => !/favicon|manifest/.test(e))).toEqual([]);
  });
}

test('playback holds frame rate and respects the clock', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  await seekAndSettle(page, 0);
  const t0 = Date.now();
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
  await page.waitForTimeout(3000);
  const s = await snapshot(page);
  const wallUs = (Date.now() - t0) * 1000;
  expect(s.playback).toBe('playing');
  expect(s.playheadUs).toBeGreaterThan(2_500_000);
  expect(s.playheadUs).toBeLessThan(wallUs + 200_000);
  expect(s.metrics!.fps as number).toBeGreaterThanOrEqual(24);
  expect(s.metrics!.droppedFrames as number).toBeLessThan(10);
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
  await expect.poll(async () => (await snapshot(page)).playback).toBe('paused');
});

test('rapid scrubbing settles on the last seek without errors', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  await page.evaluate(() => {
    const app = (window as unknown as { __app: import('../../src/app').App }).__app;
    // Synchronous burst: only the last generation may complete.
    for (let i = 0; i < 60; i++) app.seek(Math.round(Math.random() * 5_900_000));
    app.seek(2_000_000);
  });
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 10_000 }).toBe('paused');
  await page.waitForTimeout(400);
  const s = await snapshot(page);
  expect(s.playheadUs).toBe(2_000_000);
  // Stale generations must not complete as seeks: import seek + a handful at most.
  expect(s.metrics!.seekCount as number).toBeLessThan(10);
  expect(s.metrics!.decodedQueueSize as number).toBeLessThanOrEqual(16);
  expect(s.metrics!.lastSeekMs as number).toBeLessThan(500);
  const ref = await captureFrame(page);
  await seekAndSettle(page, 2_500_000);
  await seekAndSettle(page, 2_000_000);
  expect(frameDiff(ref, await captureFrame(page))).toBeLessThan(0.001);
  expect(errors.filter((e) => !/favicon|manifest/.test(e))).toEqual([]);
});

test('split, delete and trim edit metadata only and play across the boundary', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  const full = (await snapshot(page)).durationUs;

  await seekAndSettle(page, 2_000_000);
  await page.keyboard.press('s');
  await seekAndSettle(page, 4_000_000);
  await page.keyboard.press('s');
  let s = await snapshot(page);
  const v = () => s.clips.filter((c) => c.track === 0);
  expect(v().length).toBe(3);
  expect(v()[1]!.sourceInUs).toBe(2_000_000);
  expect(v()[1]!.sourceOutUs).toBe(4_000_000);

  // Frame at timeline 3s before deletion is source 3s.
  await seekAndSettle(page, 3_000_000);
  const before = await captureFrame(page);

  await page.evaluate((id) => (window as unknown as { __app: import('../../src/app').App }).__app.selectClip(id), v()[1]!.id);
  await page.keyboard.press('Shift+Delete');
  s = await snapshot(page);
  expect(v().length).toBe(2);
  expect(s.durationUs).toBe(full - 2_000_000);
  expect(v()[1]!.timelineStartUs).toBe(2_000_000);
  expect(v()[1]!.sourceInUs).toBe(4_000_000);

  // Timeline 3s now shows source 5s, which must differ from source 3s.
  await seekAndSettle(page, 3_000_000);
  const after = await captureFrame(page);
  expect(frameDiff(before, after)).toBeGreaterThan(0.005);
  // And timeline 2s (source 4s) should match what source 4s looked like originally.
  await page.keyboard.press('Meta+z');
  await expect.poll(async () => (await snapshot(page)).clips.filter((c) => c.track === 0).length).toBe(3);
  await seekAndSettle(page, 4_000_000);
  const src4 = await captureFrame(page);
  await page.keyboard.press('Meta+Shift+z');
  await expect.poll(async () => (await snapshot(page)).clips.filter((c) => c.track === 0).length).toBe(2);
  await seekAndSettle(page, 2_000_000);
  expect(frameDiff(src4, await captureFrame(page))).toBeLessThan(0.001);

  // Play across the cut.
  await seekAndSettle(page, 1_500_000);
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
  await page.waitForTimeout(1500);
  s = await snapshot(page);
  expect(s.playback).toBe('playing');
  expect(s.playheadUs).toBeGreaterThan(2_500_000);
  expect(s.metrics!.droppedFrames as number).toBeLessThan(10);
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toBe('ended');

  // Trim via the public API path used by the timeline drag.
  await page.evaluate((id) => {
    const app = (window as unknown as { __app: import('../../src/app').App }).__app;
    app.beginGesture();
    app.trimPreview(id, 'out', 1_000_000);
  }, v()[0]!.id);
  s = await snapshot(page);
  expect(v()[0]!.sourceOutUs).toBe(1_000_000);
  // Trimming no longer ripples: the second clip keeps its position and a gap opens.
  expect(v()[1]!.timelineStartUs).toBe(2_000_000);
});

test('project persists across reload and reports sources needing relink', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await importFixture(page, 'short-baseline.mp4');
  await seekAndSettle(page, 1_000_000);
  await page.keyboard.press('s');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.save());
  const before = await snapshot(page);
  await page.reload();
  await expect.poll(async () => (await snapshot(page)).clips.length, { timeout: 10_000 }).toBe(2);
  const after = await snapshot(page);
  expect(after.clips.map((c) => c.sourceInUs)).toEqual(before.clips.map((c) => c.sourceInUs));
  // Files from <input type=file> have no persistent handle, so the source must be flagged.
  await expect.poll(async () => (await snapshot(page)).sources[0]!.status).toBe('missing');
  const json = await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.exportProjectJson());
  const parsed = JSON.parse(json);
  expect(parsed.format).toBe('video-editor-project');
  expect(parsed.timeline.tracks[0].clips.length).toBe(2);
  expect(JSON.stringify(parsed)).not.toMatch(/handle/);
});

test('second open of the same file uses the OPFS index cache', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await importFixture(page, 'vfr.mp4');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await importFixture(page, 'vfr.mp4');
  expect((await snapshot(page)).notice).toMatch(/from cache/);
});

test('service worker and manifest are served', async ({ page }) => {
  await page.goto('/');
  const manifest = await page.evaluate(async () => {
    const link = document.querySelector('link[rel="manifest"]') as HTMLLinkElement | null;
    if (!link) return null;
    return (await fetch(link.href)).json();
  });
  expect(manifest?.display).toBe('standalone');
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)), { timeout: 15_000 }).toBeGreaterThan(0);
});

test('exports a stream-copy MP4 to OPFS that re-imports and plays', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  // Cut [1s, 3s) at the keyframes (GOP = 1s) so the copy is exact.
  await page.evaluate(() => {
    const app = (window as unknown as { __app: import('../../src/app').App }).__app;
    app.deleteRange(3_000_000, 10_000_000);
    app.deleteRange(0, 1_000_000);
  });
  const result = await page.evaluate(async () => {
    const app = (window as unknown as { __app: import('../../src/app').App }).__app;
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('export-test.mp4', { create: true });
    const r = await app.media.export(handle, app.state.timeline, () => {});
    const file = await handle.getFile();
    return { ...r, size: file.size };
  });
  expect(result.bytes).toBe(result.size);
  expect(result.warnings).toEqual([]);

  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.newProject());
  await page.evaluate(async () => {
    const app = (window as unknown as { __app: import('../../src/app').App }).__app;
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('export-test.mp4');
    await app.importFile(await handle.getFile());
  });
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toMatch(/paused|ended/);
  const s = await snapshot(page);
  expect(s.durationUs).toBe(2_000_000);
  expect(s.notice).toMatch(/60 frames/);
  expect(s.sources[0]!.hasAudio).toBe(true);
  await seekAndSettle(page, 1_500_000);
  expect((await captureFrame(page)).mean).toBeGreaterThan(10);
  await seekAndSettle(page, 0);
  await page.evaluate(() => (window as unknown as { __app: import('../../src/app').App }).__app.togglePlay());
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toBe('ended');
  expect((await snapshot(page)).metrics!.presentedFrames as number).toBeGreaterThanOrEqual(55);
});
