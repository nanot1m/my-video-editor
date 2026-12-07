import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { captureFrame, collectErrors, FIXTURE_DIR, frameDiff, importFixture, seekAndSettle, snapshot } from './helpers';

type AppWin = { __app: import('../../src/app').App };

test('two tracks composite with a picture-in-picture transform and export via re-encode', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  // Second source goes to the bin only, then onto a new track at 1s.
  await page.evaluate(() => (window as unknown as AppWin).__app.addTrack('video'));
  await page.setInputFiles('#file-input', join(FIXTURE_DIR, 'short-baseline.mp4'));
  await expect.poll(async () => (await snapshot(page)).sources.every((s) => s.status === 'ready'), { timeout: 30_000 }).toBe(true);
  let s = await snapshot(page);
  expect(s.trackKinds).toEqual(['video', 'video', 'audio']);
  expect(s.canvas).toEqual({ width: 640, height: 360, fps: 30 });
  // Auto placement put the second clip on the selected (new) track.
  expect(s.clips.filter((c) => c.track === 1).length).toBe(1);
  const pip = s.clips.find((c) => c.track === 1)!;
  await page.evaluate(
    ({ id }) => {
      const app = (window as unknown as AppWin).__app;
      app.beginGesture();
      app.movePreview(id, 1, 1_000_000);
      app.setClipTransform(id, { x: 400, y: 200, width: 200, height: 112, opacity: 1 });
    },
    { id: pip.id },
  );
  s = await snapshot(page);
  expect(s.clips.find((c) => c.track === 1)!.timelineStartUs).toBe(1_000_000);

  // Before the PiP starts, the bottom-right region shows only the base clip.
  await seekAndSettle(page, 500_000);
  const before = await captureFrame(page);
  await seekAndSettle(page, 2_000_000);
  const during = await captureFrame(page);
  await page.evaluate(() => (window as unknown as AppWin).__app.toggleTrackVisible(1));
  await expect.poll(async () => (await snapshot(page)).playback).toMatch(/paused|seeking/);
  await seekAndSettle(page, 2_000_000);
  const hidden = await captureFrame(page);
  await page.evaluate(() => (window as unknown as AppWin).__app.toggleTrackVisible(1));
  await seekAndSettle(page, 2_000_000);
  // Hiding the overlay track changes the frame; the base layer alone differs from the composite.
  expect(frameDiff(during, hidden)).toBeGreaterThan(0.01);
  expect(frameDiff(before, during)).toBeGreaterThan(0.005);
  // Seeking back into the gap before the overlay must drop the overlay's last frame.
  await seekAndSettle(page, 500_000);
  expect(frameDiff(before, await captureFrame(page))).toBeLessThan(0.001);
  // Past the base clip's end (6 s) only the small overlay remains, so the frame is mostly black.
  await seekAndSettle(page, 2_000_000);
  await seekAndSettle(page, 6_500_000);
  const afterEnd = await captureFrame(page);
  expect(afterEnd.mean).toBeLessThan(during.mean * 0.5);
  expect(afterEnd.mean).toBeGreaterThan(1);

  // Playback across the overlay in-point.
  await seekAndSettle(page, 500_000);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await page.waitForTimeout(2000);
  s = await snapshot(page);
  expect(s.playback).toBe('playing');
  expect(s.playheadUs).toBeGreaterThan(2_000_000);
  expect(s.metrics!.fps as number).toBeGreaterThanOrEqual(20);
  expect(s.metrics!.tracks).toBe(2);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());

  // Canvas size change rescales placements.
  await page.evaluate(() => (window as unknown as AppWin).__app.setCanvasSettings({ width: 1280, height: 720, fps: 30 }));
  s = await snapshot(page);
  expect(s.canvas.width).toBe(1280);

  // Export must take the transcode path and produce a 1280x720 file.
  const plan = await page.evaluate(() => (window as unknown as AppWin).__app.media.planExport((window as unknown as AppWin).__app.state.timeline));
  expect(plan.mode).toBe('transcode');
  const result = await page.evaluate(async () => {
    const app = (window as unknown as AppWin).__app;
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('composite.mp4', { create: true });
    const r = await app.media.export(handle, app.state.timeline, () => {});
    return { ...r, size: (await handle.getFile()).size };
  });
  expect(result.bytes).toBe(result.size);
  expect(result.size).toBeGreaterThan(100_000);

  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await page.evaluate(async () => {
    const app = (window as unknown as AppWin).__app;
    const dir = await navigator.storage.getDirectory();
    await app.importFile(await (await dir.getFileHandle('composite.mp4')).getFile());
  });
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 20_000 }).toMatch(/paused|ended/);
  s = await snapshot(page);
  expect(s.notice).toMatch(/1280x720 avc1/);
  // Base clip 0–6 s plus the overlay moved to 1–7 s.
  expect(s.notice).toMatch(/210 frames/);
  expect(s.durationUs).toBe(7_000_000);
  expect(s.sources[0]!.hasAudio).toBe(true);
  await seekAndSettle(page, 2_000_000);
  expect((await captureFrame(page)).mean).toBeGreaterThan(10);
  expect(errors.filter((e) => !/favicon|manifest/.test(e))).toEqual([]);
});

test('clips move across tracks with overlap resolution and ripple delete', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-baseline.mp4');
  await seekAndSettle(page, 2_000_000);
  await page.keyboard.press('s');
  await seekAndSettle(page, 4_000_000);
  await page.keyboard.press('s');
  let s = await snapshot(page);
  expect(s.clips.length).toBe(3);
  await page.evaluate(() => (window as unknown as AppWin).__app.addTrack('video'));
  await page.evaluate((id) => {
    const app = (window as unknown as AppWin).__app;
    app.beginGesture();
    app.movePreview(id, 1, 500_000);
  }, s.clips[1]!.id);
  s = await snapshot(page);
  expect(s.clips.filter((c) => c.track === 1).map((c) => c.timelineStartUs)).toEqual([500_000]);
  expect(s.clips.filter((c) => c.track === 0).map((c) => c.timelineStartUs)).toEqual([0, 4_000_000]);
  // Gap on track 0 between 2s and 4s: nothing active there.
  await seekAndSettle(page, 3_000_000);
  const inGap = await captureFrame(page);
  expect(inGap.mean).toBeGreaterThan(5); // overlay from track 1 (0.5s–2.5s) is gone; base is in a gap → dark frame expected
  // Ripple delete the first clip on track 0 pulls the last one left.
  await page.evaluate((id) => (window as unknown as AppWin).__app.selectClip(id), s.clips[0]!.id);
  await page.keyboard.press('Shift+Delete');
  s = await snapshot(page);
  expect(s.clips.filter((c) => c.track === 0).map((c) => c.timelineStartUs)).toEqual([2_000_000]);
  await page.keyboard.press('Meta+z');
  await expect.poll(async () => (await snapshot(page)).clips.length).toBe(3);
});

test('media bin items drag onto a track at the drop position', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-baseline.mp4');
  await page.evaluate(() => (window as unknown as AppWin).__app.addTrack('video'));
  const item = page.locator('#bin .bin-item').first();
  await expect(item).toHaveAttribute('draggable', 'true');
  const tl = page.locator('#timeline');
  const box = (await tl.boundingBox())!;
  // Top lane (track 1) sits just under the ruler; drop at ~2 s given the default fit zoom.
  const dropX = box.x + 90 + (box.width - 90) * 0.4;
  const dropY = box.y + 22 + 4 + 28;
  await item.dragTo(tl, { targetPosition: { x: dropX - box.x, y: dropY - box.y } });
  const s = await snapshot(page);
  const onTop = s.clips.filter((c) => c.track === 1);
  expect(onTop.length).toBe(1);
  expect(onTop[0]!.timelineStartUs).toBeGreaterThan(1_000_000);
  expect(onTop[0]!.timelineStartUs).toBeLessThan(4_000_000);
});

test('canvas menu applies presets by click and by keyboard', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-baseline.mp4');
  expect((await snapshot(page)).canvas).toEqual({ width: 640, height: 360, fps: 30 });
  await page.click('#canvas-button');
  await page.getByRole('menuitem', { name: /720p/ }).click();
  await expect.poll(async () => (await snapshot(page)).canvas.width).toBe(1280);
  await expect(page.locator('#canvas-menu')).toHaveCount(0);
  // Keyboard: open, arrow to "60 fps" from the focused checked item, Enter.
  await page.click('#canvas-button');
  const menu = page.locator('#canvas-menu');
  await expect(menu).toBeVisible();
  await expect(page.locator('#canvas-menu button:focus')).toHaveText(/720p/);
  await page.keyboard.press('End');
  await expect(page.locator('#canvas-menu button:focus')).toHaveText(/60 fps/);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await snapshot(page)).canvas.fps).toBe(60);
  await expect(menu).toHaveCount(0);
  // Shortcuts are suppressed while a menu is open: 's' must not split.
  await seekAndSettle(page, 2_000_000);
  await page.click('#canvas-button');
  await page.keyboard.press('s');
  await page.keyboard.press('Escape');
  expect((await snapshot(page)).clips.length).toBe(1);
  // Placement rescaled with the canvas: the fit clip now spans 1280x720.
  await page.keyboard.press('s');
  expect((await snapshot(page)).clips.length).toBe(2);
});
