import { test, expect } from '@playwright/test';
import { collectErrors, importFixture, seekAndSettle, snapshot } from './helpers';

type AppWin = { __app: import('../../src/app').App };
const metrics = async (page: import('@playwright/test').Page) => (await snapshot(page)).metrics as Record<string, number>;
const videoClips = (s: Awaited<ReturnType<typeof snapshot>>) => s.clips.filter((c) => c.track === 0);
const audioClips = (s: Awaited<ReturnType<typeof snapshot>>) => s.clips.filter((c) => c.track === 1);

test('video keeps its audio attached, plays with the audio clock, and can be detached', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  let s = await snapshot(page);
  expect(s.trackKinds).toEqual(['video', 'audio']);
  expect(s.sources[0]!.hasAudio).toBe(true);
  expect(videoClips(s).length).toBe(1);
  expect(videoClips(s)[0]!.attachedAudio).toBe(true);
  expect(audioClips(s).length).toBe(0);
  await expect.poll(async () => (await snapshot(page)).sources[0]!.peaks, { timeout: 20_000 }).toBeGreaterThan(100);

  await seekAndSettle(page, 500_000);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await page.waitForTimeout(1500);
  s = await snapshot(page);
  expect(s.playback).toBe('playing');
  expect(s.audioState).toBe('running');
  const m = await metrics(page);
  expect(m.audioTracks).toBe(1);
  expect(m.audioLeadUs).toBeGreaterThan(100_000);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await expect.poll(async () => (await snapshot(page)).playback).toBe('paused');

  // Split keeps attached audio on both halves.
  await seekAndSettle(page, 3_000_000);
  await page.keyboard.press('s');
  s = await snapshot(page);
  expect(videoClips(s).map((c) => c.attachedAudio)).toEqual([true, true]);

  // Detach the second half: it lands on A1 at the same time, the video half goes silent.
  const second = videoClips(s)[1]!;
  await page.evaluate((id) => (window as unknown as AppWin).__app.selectClip(id), second.id);
  await page.keyboard.press('a');
  s = await snapshot(page);
  expect(videoClips(s).map((c) => c.attachedAudio)).toEqual([true, false]);
  expect(audioClips(s).map((c) => [c.timelineStartUs, c.sourceInUs])).toEqual([[3_000_000, 3_000_000]]);
  expect(audioClips(s)[0]!.groupId).toBeUndefined();
  await expect(page.locator('#detach-audio')).toBeDisabled();

  // Both the attached first half and the detached clip feed audio during playback.
  await seekAndSettle(page, 2_500_000);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await page.waitForTimeout(1500);
  s = await snapshot(page);
  expect(s.playback).toBe('playing');
  expect((await metrics(page)).audioTracks).toBe(2);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());

  // Muting both tracks silences attached and detached audio alike.
  await page.evaluate(() => {
    const app = (window as unknown as AppWin).__app;
    app.toggleTrackMuted(0);
    app.toggleTrackMuted(1);
  });
  await seekAndSettle(page, 500_000);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await page.waitForTimeout(800);
  expect((await metrics(page)).audioLeadUs).toBe(0);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  expect(errors.filter((e) => !/favicon|manifest/.test(e))).toEqual([]);
});

test('clip gain and track volume are editable and persist', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  let s = await snapshot(page);
  const v = videoClips(s)[0]!;
  await page.evaluate((id) => {
    const app = (window as unknown as AppWin).__app;
    app.selectClip(id);
    app.beginGesture();
    app.setClipGain(id, 0.5);
    app.setTrackVolume(0, 1.5);
  }, v.id);
  s = await snapshot(page);
  expect(videoClips(s)[0]!.gain).toBe(0.5);
  await expect(page.locator('#clip-gain')).toBeVisible();
  await page.evaluate(() => (window as unknown as AppWin).__app.save());
  await page.reload();
  await expect.poll(async () => (await snapshot(page)).clips.length, { timeout: 10_000 }).toBe(1);
  s = await snapshot(page);
  expect(videoClips(s)[0]!.gain).toBe(0.5);
  expect(videoClips(s)[0]!.attachedAudio).toBe(true);
});

test('export carries audio: stream copy keeps AAC, re-encode mixes it', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'short-bframes.mp4');
  await page.evaluate(() => {
    const app = (window as unknown as AppWin).__app;
    app.deleteRange(3_000_000, 10_000_000);
    app.deleteRange(0, 1_000_000);
  });
  const copyPlan = await page.evaluate(() => (window as unknown as AppWin).__app.media.planExport((window as unknown as AppWin).__app.state.timeline));
  expect(copyPlan.mode).toBe('copy');
  expect(copyPlan.warnings).toEqual([]);
  await page.evaluate(async () => {
    const app = (window as unknown as AppWin).__app;
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('copy-audio.mp4', { create: true });
    await app.media.export(handle, app.state.timeline, () => {});
    app.newProject();
    await app.importFile(await handle.getFile());
  });
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toMatch(/paused|ended/);
  let s = await snapshot(page);
  expect(s.sources[0]!.hasAudio).toBe(true);
  expect(s.clips.length).toBe(1);
  expect(s.durationUs).toBe(2_000_000);

  // Detached audio forces the mixing path.
  await page.evaluate(() => {
    const app = (window as unknown as AppWin).__app;
    app.selectClip(app.state.timeline.tracks[0]!.clips[0]!.id);
    app.detachSelectedAudio();
  });
  const plan = await page.evaluate(() => (window as unknown as AppWin).__app.media.planExport((window as unknown as AppWin).__app.state.timeline));
  expect(plan.mode).toBe('transcode');
  expect(plan.warnings.join(' ')).toMatch(/AAC/);
  await page.evaluate(async () => {
    const app = (window as unknown as AppWin).__app;
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('mixed.mp4', { create: true });
    await app.media.export(handle, app.state.timeline, () => {});
    app.newProject();
    await app.importFile(await handle.getFile());
  });
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 20_000 }).toMatch(/paused|ended/);
  s = await snapshot(page);
  expect(s.sources[0]!.hasAudio).toBe(true);
  expect(s.durationUs).toBe(2_000_000);
  // The mixed tone must be continuous: no interior dropouts or clicks.
  const audit = await page.evaluate(async () => {
    const dir = await navigator.storage.getDirectory();
    const buf = await (await (await dir.getFileHandle('mixed.mp4')).getFile()).arrayBuffer();
    const ctx = new OfflineAudioContext(1, 48000, 48000);
    const decoded = await ctx.decodeAudioData(buf);
    const x = decoded.getChannelData(0);
    const n = x.length;
    let silentRuns = 0;
    let jumps = 0;
    let run = 0;
    let peak = 0;
    const from = Math.floor(0.1 * decoded.sampleRate);
    const to = n - from;
    for (let i = from; i < to; i++) {
      peak = Math.max(peak, Math.abs(x[i]!));
      if (Math.abs(x[i]! - x[i - 1]!) > 0.05) jumps++;
      if (Math.abs(x[i]!) < 1e-3) {
        if (++run === 8) silentRuns++;
      } else run = 0;
    }
    return { seconds: n / decoded.sampleRate, silentRuns, jumps, peak };
  });
  expect(audit.silentRuns).toBe(0);
  expect(audit.jumps).toBe(0);
  expect(audit.peak).toBeGreaterThan(0.05);
  expect(audit.seconds).toBeGreaterThan(1.9);
  expect(audit.seconds).toBeLessThan(2.15);
  await seekAndSettle(page, 0);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toBe('ended');
});

test('MP3 audio decodes, shows peaks, plays, and survives stream copy', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => (window as unknown as AppWin).__app.newProject());
  await importFixture(page, 'mp3-audio.mp4');
  let s = await snapshot(page);
  expect(s.sources[0]!.hasAudio).toBe(true);
  expect(videoClips(s)[0]!.attachedAudio).toBe(true);
  await expect(page.locator('#bin .bin-meta')).toContainText('MP3');
  await expect.poll(async () => (await snapshot(page)).sources[0]!.peaks, { timeout: 20_000 }).toBeGreaterThan(50);
  const loud = await page.evaluate(() => [...(window as unknown as AppWin).__app.state.sources.values()][0]!.peaks!.data.some((v) => v > 5));
  expect(loud).toBe(true);
  await seekAndSettle(page, 500_000);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());
  await page.waitForTimeout(1200);
  s = await snapshot(page);
  expect(s.playback).toBe('playing');
  expect((await metrics(page)).audioLeadUs).toBeGreaterThan(100_000);
  await page.evaluate(() => (window as unknown as AppWin).__app.togglePlay());

  await page.evaluate(async () => {
    const app = (window as unknown as AppWin).__app;
    app.deleteRange(3_000_000, 60_000_000);
    app.deleteRange(0, 1_000_000);
    const dir = await navigator.storage.getDirectory();
    const handle = await dir.getFileHandle('mp3-copy.mp4', { create: true });
    await app.media.export(handle, app.state.timeline, () => {});
    app.newProject();
    await app.importFile(await handle.getFile());
  });
  await expect.poll(async () => (await snapshot(page)).playback, { timeout: 15_000 }).toMatch(/paused|ended/);
  s = await snapshot(page);
  expect(s.sources[0]!.hasAudio).toBe(true);
  await expect.poll(async () => (await snapshot(page)).sources[0]!.peaks, { timeout: 20_000 }).toBeGreaterThan(50);
});
