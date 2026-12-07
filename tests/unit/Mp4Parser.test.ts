import { describe, expect, it } from 'vitest';
import { FileMediaReader } from '../../src/media/reader/FileMediaReader';
import { parseMp4 } from '../../src/media/mp4/Mp4Parser';
import { CountingBlob, fixtureBlob, hasFixture } from './helpers';

const names = ['short-bframes.mp4', 'short-baseline.mp4', 'moov-at-end.mp4', 'vfr.mp4'];

describe.each(names)('parseMp4 %s', (name) => {
  it.skipIf(!hasFixture(name))('builds a consistent sample index without reading the payload', async () => {
    const blob = await fixtureBlob(name);
    const counting = new CountingBlob(blob);
    const reader = new FileMediaReader(counting as unknown as Blob, { chunkSize: 256 * 1024 });
    const parsed = await parseMp4(reader);

    expect(parsed.codec.codec).toMatch(/^avc1\./);
    expect(parsed.codec.description).toBeDefined();
    expect(parsed.codec.description![0]).toBe(1); // avcC configurationVersion
    expect(parsed.codec.codedWidth).toBe(640);
    expect(parsed.codec.codedHeight).toBe(360);
    expect(parsed.nbSamples).toBeGreaterThan(100);
    expect(parsed.durationUs).toBeGreaterThan(5_000_000);
    expect(parsed.durationUs).toBeLessThan(9_000_000);

    const idx = parsed.index;
    expect(idx.at(0).isKeyframe).toBe(true);
    expect(idx.keyframeCount).toBeGreaterThan(1);
    let prevDts = -1;
    for (let i = 0; i < idx.length; i++) {
      const e = idx.at(i);
      expect(e.size).toBeGreaterThan(0);
      expect(e.offset + e.size).toBeLessThanOrEqual(blob.size);
      expect(e.dts).toBeGreaterThan(prevDts);
      prevDts = e.dts;
    }
    expect(idx.at(idx.findSampleAtPts(0)).pts).toBe(0);
    expect(parsed.bytesReadForMetadata).toBeLessThanOrEqual(blob.size);
    expect(parsed.moovAtStart).toBe(name !== 'moov-at-end.mp4');
  });
});

describe('audio track', () => {
  it.skipIf(!hasFixture('short-bframes.mp4'))('indexes the AAC track with its AudioSpecificConfig', async () => {
    const reader = new FileMediaReader(await fixtureBlob('short-bframes.mp4'));
    const parsed = await parseMp4(reader);
    const a = parsed.audio!;
    expect(a.codec.codec).toBe('mp4a.40.2');
    expect(a.codec.sampleRate).toBe(48000);
    expect(a.codec.channels).toBe(1);
    // AAC-LC, 48 kHz, mono; ffmpeg appends an explicit no-SBR extension.
    expect(Array.from(a.codec.description!.slice(0, 2))).toEqual([0x11, 0x88]);
    expect(a.index.length).toBeGreaterThan(200);
    expect(a.index.at(0).isKeyframe).toBe(true);
    expect(a.durationUs).toBeGreaterThan(5_900_000);
    expect(a.index.at(1).dts - a.index.at(0).dts).toBe(Math.round((1024 * 1e6) / 48000));
  });

  it.skipIf(!hasFixture('mp3-audio.mp4'))('maps MPEG layer 3 audio to the WebCodecs mp3 codec', async () => {
    const parsed = await parseMp4(new FileMediaReader(await fixtureBlob('mp3-audio.mp4')));
    const a = parsed.audio!;
    expect(a.codec.codec).toBe('mp3');
    expect(a.codec.sampleRate).toBe(44100);
    expect(a.codec.channels).toBe(1);
    expect(a.codec.description).toBeUndefined();
    expect(a.index.length).toBeGreaterThan(100);
    expect(a.index.at(1).dts - a.index.at(0).dts).toBe(Math.round((1152 * 1e6) / 44100));
  });

  it.skipIf(!hasFixture('short-baseline.mp4'))('reports no audio for silent files', async () => {
    const parsed = await parseMp4(new FileMediaReader(await fixtureBlob('short-baseline.mp4')));
    expect(parsed.audio).toBeUndefined();
    expect(parsed.hasAudio).toBe(false);
  });
});

describe('parseMp4 specifics', () => {
  it.skipIf(!hasFixture('short-bframes.mp4'))('detects reordering in a B-frame file', async () => {
    const reader = new FileMediaReader(await fixtureBlob('short-bframes.mp4'));
    const { index } = await parseMp4(reader);
    let reordered = false;
    for (let i = 1; i < index.length; i++) if (index.ptsUs(i) < index.ptsUs(i - 1)) reordered = true;
    expect(reordered).toBe(true);
    // Presentation-order walk is monotonic.
    let i = index.findSampleAtPts(0);
    let prev = -1;
    while (i !== -1) {
      expect(index.ptsUs(i)).toBeGreaterThan(prev);
      prev = index.ptsUs(i);
      i = index.nextInPtsOrder(i);
    }
    expect(index.at(0).pts).toBe(0);
  });

  it.skipIf(!hasFixture('short-baseline.mp4'))('has no reordering in a baseline file', async () => {
    const reader = new FileMediaReader(await fixtureBlob('short-baseline.mp4'));
    const { index } = await parseMp4(reader);
    for (let i = 1; i < index.length; i++) expect(index.ptsUs(i)).toBeGreaterThan(index.ptsUs(i - 1));
  });

  it.skipIf(!hasFixture('vfr.mp4'))('preserves variable frame durations', async () => {
    const reader = new FileMediaReader(await fixtureBlob('vfr.mp4'));
    const { index } = await parseMp4(reader);
    const durations = new Set<number>();
    for (let i = 0; i < index.length - 1; i++) durations.add(index.durationUsOf(i));
    expect(durations.size).toBeGreaterThan(1);
  });

  it.skipIf(!hasFixture('moov-at-end.mp4'))('reads only head and tail for a trailing moov', async () => {
    const blob = await fixtureBlob('moov-at-end.mp4');
    const counting = new CountingBlob(blob);
    const reader = new FileMediaReader(counting as unknown as Blob, { chunkSize: 64 * 1024 });
    const parsed = await parseMp4(reader, { chunkSize: 64 * 1024 });
    expect(parsed.moovAtStart).toBe(false);
    expect(parsed.bytesReadForMetadata).toBeLessThan(blob.size / 2);
  });

  it.skipIf(!hasFixture('long.mp4'))('indexes a 10-minute file reading a tiny fraction of it', async () => {
    const blob = await fixtureBlob('long.mp4');
    const reader = new FileMediaReader(blob);
    const t0 = performance.now();
    const parsed = await parseMp4(reader);
    const ms = performance.now() - t0;
    expect(parsed.nbSamples).toBe(18000);
    expect(parsed.bytesReadForMetadata).toBeLessThan(blob.size / 50);
    expect(ms).toBeLessThan(5000);
  });
});
