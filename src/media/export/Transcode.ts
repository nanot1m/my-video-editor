import { MediaError } from '../../util/errors';
import { timelineDurationUs, type Timeline } from '../../timeline/model';
import type { OpenSource } from '../playback/PlaybackEngine';
import { TrackPlayer } from '../playback/TrackPlayer';
import { composite, type Layer } from '../render/Compositor';
import type { AudioCodecConfig, VideoCodecConfig } from '../mp4/Mp4Parser';
import { Mp4Writer } from './Mp4Writer';
import type { ExportPlan, ExportResult } from './Remux';
import { AudioMixer, AUDIO_RATE, AUDIO_CHANNELS } from './AudioMixer';
import { audioView } from '../playback/PlaybackEngine';

const TIMESCALE = 1_000_000;

export function audioEncoderConfig(): AudioEncoderConfig {
  return { codec: 'mp4a.40.2', sampleRate: AUDIO_RATE, numberOfChannels: AUDIO_CHANNELS, bitrate: 192_000 };
}

async function audioEncoderSupported(): Promise<boolean> {
  if (typeof AudioEncoder === 'undefined') return false;
  try {
    return (await AudioEncoder.isConfigSupported(audioEncoderConfig())).supported === true;
  } catch {
    return false;
  }
}

function hasAudioClips(timeline: Timeline, getSource: (id: string) => OpenSource | undefined): boolean {
  return timeline.tracks.some((t) => t.visible && !t.muted && audioView(t).clips.some((c) => getSource(c.sourceId)?.parsed.audio));
}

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
  let bitrate = config.bitrate!;
  if (hasAudioClips(timeline, getSource)) {
    if (await audioEncoderSupported()) {
      warnings.push(`Audio mixed to ${AUDIO_CHANNELS === 2 ? 'stereo' : 'mono'} AAC ${AUDIO_RATE / 1000} kHz, 192 kbit/s.`);
      bitrate += 192_000;
    } else warnings.push('No AAC encoder available in this browser; audio was not exported.');
  }
  return { mode: 'transcode', warnings, estimatedBytes: Math.round((bitrate / 8) * (dur / 1e6)) };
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
  const videoTrack = writer.addVideoTrack({ codec: pickEncoderConfig(width, height, fps).codec, codedWidth: width, codedHeight: height, description: undefined, inBandParameterSets: true }, TIMESCALE);
  const withAudio = hasAudioClips(timeline, getSource) && (await audioEncoderSupported());
  // Chrome's AAC encoder emits 2112 priming samples before the first real one; the edit list skips them.
  const AAC_PRIMING = 2112;
  const audioTrack = withAudio ? writer.addAudioTrack({ codec: 'mp4a.40.2', sampleRate: AUDIO_RATE, channels: AUDIO_CHANNELS, description: undefined }, AUDIO_RATE, AAC_PRIMING) : -1;
  let description: Uint8Array | undefined;
  let audioDescription: Uint8Array | undefined;
  let encodeError: Error | null = null;
  const pending: Array<Promise<void>> = [];
  let chain = Promise.resolve();
  const mixer = withAudio ? new AudioMixer(timeline, getSource) : null;
  const audioEncoder = withAudio
    ? new AudioEncoder({
        output: (chunk, meta) => {
          const d = meta?.decoderConfig?.description;
          if (d && !audioDescription) audioDescription = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array((d as ArrayBufferView).buffer, (d as ArrayBufferView).byteOffset, (d as ArrayBufferView).byteLength);
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          // AAC timestamps are in microseconds; the audio track's timescale is the sample rate.
          const dts = Math.round((chunk.timestamp * AUDIO_RATE) / 1_000_000);
          const dur = Math.round(((chunk.duration ?? (1024 * 1_000_000) / AUDIO_RATE) * AUDIO_RATE) / 1_000_000);
          chain = chain.then(() => writer.addSample(data, dts, dts, dur, true, audioTrack));
          pending.push(chain);
        },
        error: (e) => {
          encodeError = e;
        },
      })
    : null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description && !description) {
        const d = meta.decoderConfig.description;
        description = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array((d as ArrayBufferView).buffer, (d as ArrayBufferView).byteOffset, (d as ArrayBufferView).byteLength);
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chain = chain.then(() => writer.addSample(data, chunk.timestamp, chunk.timestamp, Math.round(chunk.duration ?? frameUs), chunk.type === 'key', videoTrack));
      pending.push(chain);
    },
    error: (e) => {
      encodeError = e;
    },
  });

  try {
    await writer.begin();
    encoder.configure(pickEncoderConfig(width, height, fps));
    audioEncoder?.configure(audioEncoderConfig());
    const gen = 1;
    await Promise.all(players.map((p) => p.prime(0, gen)));
    // Audio is mixed in blocks that keep pace with the video frames being encoded.
    let audioDoneUs = 0;
    const audioBlockFrames = 4096;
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
      if (mixer && audioEncoder) {
        const targetUs = Math.min(dur, Math.round((n + 2) * frameUs));
        while (audioDoneUs < targetUs) {
          // The final block is trimmed so audio ends with the video.
          const remaining = Math.max(1, Math.round(((dur - audioDoneUs) * AUDIO_RATE) / 1_000_000));
          const frames = Math.min(audioBlockFrames, remaining);
          const block = await mixer.render(audioDoneUs, frames);
          const audioData = new AudioData({ format: 'f32-planar', sampleRate: AUDIO_RATE, numberOfFrames: frames, numberOfChannels: AUDIO_CHANNELS, timestamp: audioDoneUs, data: block as Float32Array<ArrayBuffer> });
          while (audioEncoder.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 2));
          audioEncoder.encode(audioData);
          audioData.close();
          audioDoneUs += Math.round((frames * 1_000_000) / AUDIO_RATE);
          if (frames < audioBlockFrames) break;
        }
      }
      if (n % 5 === 0) progress(n / totalFrames, `frame ${n} of ${totalFrames}`);
    }
    await encoder.flush();
    if (audioEncoder) await audioEncoder.flush();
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
    writer.setVideoCodec(videoTrack, codec);
    if (withAudio) {
      const acodec: AudioCodecConfig = { codec: 'mp4a.40.2', sampleRate: AUDIO_RATE, channels: AUDIO_CHANNELS, description: audioDescription ?? aacAudioSpecificConfig(AUDIO_RATE, AUDIO_CHANNELS) };
      writer.setAudioCodec(audioTrack, acodec);
    }
    const bytes = await writer.finish();
    progress(1, 'Done');
    return { bytes, warnings: plan.warnings };
  } catch (e) {
    await writer.abort();
    throw e;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
    if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close();
    mixer?.dispose();
    for (const p of players) p.dispose();
  }
}

/** AAC-LC AudioSpecificConfig: 5 bits object type, 4 bits rate index, 4 bits channels. */
function aacAudioSpecificConfig(sampleRate: number, channels: number): Uint8Array {
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const idx = Math.max(0, rates.indexOf(sampleRate));
  const bits = (2 << 11) | (idx << 7) | (channels << 3);
  return new Uint8Array([(bits >> 8) & 0xff, bits & 0xff]);
}
