import { MediaError } from '../../util/errors';
import { timelineDurationUs, type Timeline } from '../../timeline/model';
import type { OpenSource } from '../playback/PlaybackEngine';
import { TrackPlayer } from '../playback/TrackPlayer';
import { composite, type Layer } from '../render/Compositor';
import type { VideoCodecConfig } from '../mp4/Mp4Parser';
import { Mp4Writer } from './Mp4Writer';
import type { ExportPlan, ExportResult } from './Remux';

const TIMESCALE = 1_000_000;

export function pickEncoderConfig(width: number, height: number, fps: number): VideoEncoderConfig {
  const pixels = width * height;
  // Level 4.0 covers 1080p30; 5.1 covers 4K30.
  const level = pixels > 1920 * 1088 || fps > 30 ? '33' : '28';
  return {
    codec: `avc1.6400${level}`,
    width,
    height,
    framerate: fps,
    bitrate: Math.round(pixels * fps * 0.1),
    hardwareAcceleration: 'no-preference',
    latencyMode: 'quality',
    avc: { format: 'avc' },
  };
}

export async function planTranscode(timeline: Timeline, getSource: (id: string) => OpenSource | undefined): Promise<ExportPlan> {
  const dur = timelineDurationUs(timeline);
  if (dur === 0) throw new MediaError('export-unsupported', 'Timeline is empty');
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (!getSource(clip.sourceId)) throw new MediaError('file-missing', 'A clip refers to a source that is not open (missing file or permission not granted)');
    }
  }
  const { width, height, fps } = timeline.canvas;
  if (width % 2 || height % 2) throw new MediaError('export-unsupported', 'Canvas width and height must be even for H.264');
  const config = pickEncoderConfig(width, height, fps);
  if (typeof VideoEncoder === 'undefined') throw new MediaError('export-unsupported', 'VideoEncoder is not available');
  const support = await VideoEncoder.isConfigSupported(config);
  if (!support.supported) throw new MediaError('export-unsupported', `No H.264 encoder for ${width}x${height}@${fps}`);
  const warnings = [`Re-encoding ${width}x${height} at ${fps} fps, ~${(config.bitrate! / 1e6).toFixed(1)} Mbit/s H.264.`];
  if (timeline.tracks.some((t) => t.clips.some((c) => getSource(c.sourceId)?.parsed.hasAudio))) warnings.push('Audio tracks were not exported.');
  return { mode: 'transcode', warnings, estimatedBytes: Math.round((config.bitrate! / 8) * (dur / 1e6)) };
}

/**
 * Renders the composite at a fixed frame rate and encodes it with VideoEncoder. Each track gets its
 * own TrackPlayer so playback state is untouched; frames are pulled sequentially, which keeps memory
 * at a handful of frames per track regardless of timeline length.
 */
export async function exportTranscode(
  handle: FileSystemFileHandle,
  timeline: Timeline,
  getSource: (id: string) => OpenSource | undefined,
  progress: (fraction: number, message: string) => void,
): Promise<ExportResult> {
  const plan = await planTranscode(timeline, getSource);
  const { width, height, fps } = timeline.canvas;
  const dur = timelineDurationUs(timeline);
  const frameUs = 1_000_000 / fps;
  const totalFrames = Math.max(1, Math.round(dur / frameUs));

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const players = timeline.tracks.map(
    (track) => new TrackPlayer(track, getSource, (e) => { throw e; }, { frameHighWater: 6, decodeHighWater: 8, batchSamples: 8 }),
  );
  const writer = new Mp4Writer(handle);
  let description: Uint8Array | undefined;
  let encodeError: Error | null = null;
  const pending: Array<Promise<void>> = [];
  let chain = Promise.resolve();
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description && !description) {
        const d = meta.decoderConfig.description;
        description = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array((d as ArrayBufferView).buffer, (d as ArrayBufferView).byteOffset, (d as ArrayBufferView).byteLength);
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chain = chain.then(() => writer.addSample(data, chunk.timestamp, chunk.timestamp, Math.round(chunk.duration ?? frameUs), chunk.type === 'key'));
      pending.push(chain);
    },
    error: (e) => {
      encodeError = e;
    },
  });

  try {
    await writer.begin();
    encoder.configure(pickEncoderConfig(width, height, fps));
    const gen = 1;
    await Promise.all(players.map((p) => p.prime(0, gen)));
    for (let n = 0; n < totalFrames; n++) {
      if (encodeError) throw new MediaError('decoder-error', `Encoder failed: ${(encodeError as Error).message}`);
      const t = Math.round(n * frameUs);
      const layers: Layer[] = [];
      for (let i = 0; i < players.length; i++) {
        const track = timeline.tracks[i]!;
        if (!track.visible) continue;
        const f = await players[i]!.frameAt(t, gen);
        const clip = f && track.clips.find((c) => c.id === f.clipId);
        if (f && clip) layers.push({ frame: f.frame, transform: clip.transform });
      }
      composite(ctx, width, height, timeline.canvas, layers);
      const frame = new VideoFrame(canvas, { timestamp: t, duration: Math.round(frameUs) });
      while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 2));
      encoder.encode(frame, { keyFrame: n % Math.round(fps * 2) === 0 });
      frame.close();
      if (n % 5 === 0) progress(n / totalFrames, `frame ${n} of ${totalFrames}`);
    }
    await encoder.flush();
    await Promise.all(pending);
    if (encodeError) throw new MediaError('decoder-error', `Encoder failed: ${(encodeError as Error).message}`);
    if (writer.sampleCount === 0) throw new MediaError('export-unsupported', 'Encoder produced no frames');
    const codec: VideoCodecConfig = {
      codec: pickEncoderConfig(width, height, fps).codec,
      codedWidth: width,
      codedHeight: height,
      description,
      inBandParameterSets: !description,
      colr: { primaries: 1, transfer: 1, matrix: 1, fullRange: false },
    };
    const bytes = await writer.finish(codec, TIMESCALE);
    progress(1, 'Done');
    return { bytes, warnings: plan.warnings };
  } catch (e) {
    await writer.abort();
    throw e;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
    for (const p of players) p.dispose();
  }
}
