import { describe, expect, it } from 'vitest';
import { deserializeIndex, serializeIndex, cacheKey } from '../../src/cache/IndexCache';
import { FileMediaReader } from '../../src/media/reader/FileMediaReader';
import { parseMp4 } from '../../src/media/mp4/Mp4Parser';
import { MediaError } from '../../src/util/errors';
import { fixtureBlob, hasFixture } from './helpers';

describe('IndexCache serialization', () => {
  it.skipIf(!hasFixture('short-bframes.mp4'))('round-trips a parsed index and rejects mismatched sources', async () => {
    const blob = await fixtureBlob('short-bframes.mp4');
    const parsed = await parseMp4(new FileMediaReader(blob));
    const sig = { name: 'short-bframes.mp4', size: blob.size, lastModified: 123 };
    const buf = serializeIndex(sig, parsed);
    const back = deserializeIndex(buf, sig);
    expect(back.nbSamples).toBe(parsed.nbSamples);
    expect(back.durationUs).toBe(parsed.durationUs);
    expect(back.codec.codec).toBe(parsed.codec.codec);
    expect(Array.from(back.codec.description!)).toEqual(Array.from(parsed.codec.description!));
    for (const i of [0, 1, 50, parsed.nbSamples - 1]) expect(back.index.at(i)).toEqual(parsed.index.at(i));
    expect(back.index.keyframeCount).toBe(parsed.index.keyframeCount);
    expect(back.audio!.codec).toEqual(parsed.audio!.codec);
    expect(back.audio!.index.length).toBe(parsed.audio!.index.length);
    expect(back.audio!.index.at(10)).toEqual(parsed.audio!.index.at(10));

    expect(() => deserializeIndex(buf, { ...sig, size: sig.size + 1 })).toThrow(MediaError);
    expect(() => deserializeIndex(buf, { ...sig, lastModified: 999 })).toThrow(MediaError);
    expect(() => deserializeIndex(buf.slice(0, 100), sig)).toThrow(MediaError);
    const corrupt = buf.slice(0);
    new DataView(corrupt).setUint32(0, 0);
    expect(() => deserializeIndex(corrupt, sig)).toThrow(MediaError);
  });

  it('builds filesystem-safe keys', () => {
    expect(cacheKey({ name: 'my video (1).mp4', size: 10, lastModified: 20 })).toBe('my_video__1_.mp4-10-20.idx');
  });
});
