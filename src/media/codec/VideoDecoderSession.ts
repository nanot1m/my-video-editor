import { MediaError } from '../../util/errors';
import type { VideoCodecConfig } from '../mp4/Mp4Parser';

export function decoderConfigFrom(c: VideoCodecConfig): VideoDecoderConfig {
  const cfg: VideoDecoderConfig = {
    codec: c.codec,
    codedWidth: c.codedWidth,
    codedHeight: c.codedHeight,
    hardwareAcceleration: 'no-preference',
    // Emit frames as soon as they're decodable so a seek target isn't held back by reorder buffering.
    optimizeForLatency: true,
  };
  if (c.description && !c.inBandParameterSets) cfg.description = c.description;
  return cfg;
}

/**
 * Thin wrapper over VideoDecoder that owns configuration and tracks errors. Callers must treat any
 * error as fatal for the decoder instance and reset.
 */
export class VideoDecoderSession {
  private decoder: VideoDecoder;
  private config: VideoDecoderConfig | null = null;
  private configuredFor: string | null = null;
  resets = 0;
  decoded = 0;

  constructor(
    private readonly onFrame: (frame: VideoFrame) => void,
    private readonly onError: (err: MediaError) => void,
    private readonly onDequeue: () => void,
  ) {
    this.decoder = this.create();
  }

  static async isSupported(config: VideoDecoderConfig): Promise<boolean> {
    if (typeof VideoDecoder === 'undefined') return false;
    try {
      const r = await VideoDecoder.isConfigSupported(config);
      return r.supported === true;
    } catch {
      return false;
    }
  }

  private create(): VideoDecoder {
    const d = new VideoDecoder({
      output: (frame) => {
        this.decoded++;
        this.onFrame(frame);
      },
      error: (e) => this.onError(new MediaError('decoder-error', e.message, e)),
    });
    d.addEventListener('dequeue', () => this.onDequeue());
    return d;
  }

  get queueSize(): number {
    return this.decoder.decodeQueueSize;
  }

  get state(): CodecState {
    return this.decoder.state;
  }

  /** Configures if needed. `key` identifies the source so same-source reconfigures are skipped. */
  configure(key: string, config: VideoDecoderConfig): void {
    if (this.decoder.state === 'closed') this.decoder = this.create();
    if (this.decoder.state === 'configured' && this.configuredFor === key) return;
    this.decoder.configure(config);
    this.config = config;
    this.configuredFor = key;
  }

  decode(chunk: EncodedVideoChunk): void {
    if (this.decoder.state !== 'configured') throw new MediaError('invalid-state', 'Decoder not configured');
    this.decoder.decode(chunk);
  }

  async flush(): Promise<void> {
    if (this.decoder.state !== 'configured') return;
    await this.decoder.flush();
  }

  /** Drops queued work and pending outputs. The decoder must be configured again before use. */
  reset(): void {
    if (this.decoder.state === 'closed') return;
    this.resets++;
    this.decoder.reset();
    this.configuredFor = null;
  }

  close(): void {
    if (this.decoder.state !== 'closed') this.decoder.close();
    this.configuredFor = null;
    this.config = null;
  }

  get currentConfig(): VideoDecoderConfig | null {
    return this.config;
  }
}
