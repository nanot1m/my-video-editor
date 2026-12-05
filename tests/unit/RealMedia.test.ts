import { describe, expect, it } from 'vitest';
import { FileMediaReader } from '../../src/media/reader/FileMediaReader';
import { parseMp4 } from '../../src/media/mp4/Mp4Parser';
import { fixtureBlob, hasFixture } from './helpers';

describe('real-world media', () => {
  it.skipIf(!hasFixture('real-1080p.mp4'))('indexes a real 1080p sample', async () => {
    const blob = await fixtureBlob('real-1080p.mp4');
    const parsed = await parseMp4(new FileMediaReader(blob));
    const idx = parsed.index;
    console.log({
      codec: parsed.codec.codec,
      size: `${parsed.codec.codedWidth}x${parsed.codec.codedHeight}`,
      timescale: parsed.timescale,
      durationUs: parsed.durationUs,
      samples: parsed.nbSamples,
      keyframes: idx.keyframeCount,
      ptsShift: idx.data.ptsShift,
      firstPts: idx.at(0).pts,
      firstDts: idx.at(0).dts,
      moovAtStart: parsed.moovAtStart,
      metadataBytes: parsed.bytesReadForMetadata,
      audio: parsed.hasAudio,
      inBand: parsed.codec.inBandParameterSets,
    });
    expect(parsed.codec.codec).toMatch(/^avc1/);
    expect(idx.at(idx.findSampleAtPts(0)).pts).toBe(0);
    let i = idx.findSampleAtPts(0);
    let prev = -1;
    let n = 0;
    while (i !== -1) {
      expect(idx.ptsUs(i)).toBeGreaterThan(prev);
      prev = idx.ptsUs(i);
      i = idx.nextInPtsOrder(i);
      n++;
    }
    expect(n).toBe(idx.length);
  });

  it.skipIf(!hasFixture('huge.mp4'))('indexes a 9 GB file reading only head and tail', async () => {
    const blob = await fixtureBlob('huge.mp4');
    const t0 = performance.now();
    const parsed = await parseMp4(new FileMediaReader(blob));
    console.log({ ms: performance.now() - t0, samples: parsed.nbSamples, metadataBytes: parsed.bytesReadForMetadata, moovAtStart: parsed.moovAtStart, indexBytes: parsed.index.transferables().reduce((a, b) => a + b.byteLength, 0) });
    expect(parsed.nbSamples).toBe(108000);
    expect(parsed.bytesReadForMetadata).toBeLessThan(16 * 1024 * 1024);
    const last = parsed.index.at(parsed.nbSamples - 1);
    expect(last.offset + last.size).toBeLessThanOrEqual(blob.size);
    expect(last.offset).toBeGreaterThan(2 ** 32);
  });
});
