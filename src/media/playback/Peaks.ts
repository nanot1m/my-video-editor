import { loadChunks } from '../SampleLoader';
import type { OpenSource } from './PlaybackEngine';

/** Sequentially decodes a source's audio and reduces it to per-bin peak magnitudes (0..127). */
export async function decodePeaks(src: OpenSource, binsPerSecond: number, signal?: AbortSignal): Promise<Int8Array> {
  const audio = src.parsed.audio!;
  const idx = audio.index;
  const bins = Math.max(1, Math.ceil((audio.durationUs / 1_000_000) * binsPerSecond));
  const peaks = new Int8Array(bins);
  const done = Promise.withResolvers<void>();
  const decoder = new AudioDecoder({
    output: (data) => {
      try {
        const frames = data.numberOfFrames;
        const rate = data.sampleRate;
        const buf = new Float32Array(frames);
        data.copyTo(buf, { planeIndex: 0, format: 'f32-planar' });
        const startUs = data.timestamp;
        for (let i = 0; i < frames; i++) {
          const us = startUs + (i * 1_000_000) / rate;
          const b = Math.min(bins - 1, Math.floor((us / 1_000_000) * binsPerSecond));
          const v = Math.min(127, Math.round(Math.abs(buf[i]!) * 127));
          if (v > peaks[b]!) peaks[b] = v;
        }
      } finally {
        data.close();
      }
    },
    error: (e) => done.reject(e),
  });
  const cfg: AudioDecoderConfig = { codec: audio.codec.codec, sampleRate: audio.codec.sampleRate, numberOfChannels: audio.codec.channels };
  if (audio.codec.description) cfg.description = audio.codec.description;
  decoder.configure(cfg);
  try {
    const batch = 256;
    for (let i = 0; i < idx.length; i += batch) {
      const end = Math.min(idx.length - 1, i + batch - 1);
      const chunks = await loadChunks(idx, src.reader, i, end, signal);
      for (const c of chunks) {
        const data = new Uint8Array(c.byteLength);
        c.copyTo(data);
        const init: EncodedAudioChunkInit = { type: 'key', timestamp: c.timestamp, data };
        if (c.duration !== null) init.duration = c.duration;
        decoder.decode(new EncodedAudioChunk(init));
      }
      while (decoder.decodeQueueSize > 64) await new Promise((r) => setTimeout(r, 2));
    }
    await Promise.race([decoder.flush(), done.promise]);
  } finally {
    decoder.close();
  }
  return peaks;
}
