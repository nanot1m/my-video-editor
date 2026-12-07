import type { Timeline } from '../../timeline/model';
import type { MediaErrorCode } from '../../util/errors';

export interface SourceInfo {
  id: string;
  name: string;
  size: number;
  lastModified: number;
  durationUs: number;
  width: number;
  height: number;
  codec: string;
  nbSamples: number;
  audio?: { codec: string; sampleRate: number; channels: number; durationUs: number };
  keyframeCount: number;
  moovAtStart: boolean;
  bytesReadForMetadata: number;
  hasAudio: boolean;
  indexFromCache: boolean;
  parseMs: number;
}

export type PlaybackState = 'idle' | 'paused' | 'seeking' | 'playing' | 'buffering' | 'ended' | 'error';

export interface Metrics {
  state: PlaybackState;
  fps: number;
  droppedFrames: number;
  presentedFrames: number;
  decodeQueueSize: number;
  decodedQueueSize: number;
  decodedQueueBytesEstimate: number;
  compressedCacheBytes: number;
  readThroughputBps: number;
  cacheHitRate: number;
  cacheHits: number;
  cacheMisses: number;
  lastSeekMs: number;
  avgSeekMs: number;
  seekCount: number;
  jsBufferBytesEstimate: number;
  indexBytes: number;
  sourceSize: number;
  decoderResets: number;
  framesDecoded: number;
  prerollDropped: number;
  hardwareAccelerated: 'unknown' | 'yes' | 'no';
  tracks: number;
  lastCoarseSeekMs: number;
  /** Seeks served by continuing the current GOP instead of resetting the decoder. */
  seeksContinued: number;
  /** Timeline updates applied without re-priming any track. */
  reseeksSkipped: number;
  /** How far decoded audio runs ahead of the clock, microseconds. */
  audioLeadUs: number;
  audioTracks: number;
}

export type MainToWorker =
  | { type: 'open'; id: string; file: File }
  | { type: 'close'; id: string }
  | { type: 'canvas'; canvas: OffscreenCanvas }
  | { type: 'resize'; width: number; height: number }
  | { type: 'timeline'; timeline: Timeline }
  | { type: 'seek'; timeUs: number; coarse?: boolean }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'step'; frames: number }
  | { type: 'thumbnail'; requestId: number; sourceId: string; timeUs: number; height: number }
  | { type: 'export-plan'; requestId: number; timeline: Timeline }
  | { type: 'export'; requestId: number; handle: FileSystemFileHandle; timeline: Timeline }
  | { type: 'clear-cache' }
  /** Audio clock anchor from the main thread: media time at `sentAt` (epoch ms). */
  | { type: 'audio-clock'; mediaUs: number; sentAt: number }
  | { type: 'peaks'; sourceId: string };

export type WorkerToMain =
  | { type: 'opened'; info: SourceInfo; keyframePtsUs: Float64Array }
  | { type: 'open-error'; id: string; code: MediaErrorCode; message: string }
  | { type: 'status'; state: PlaybackState; timeUs: number }
  | { type: 'time'; timeUs: number }
  | { type: 'metrics'; metrics: Metrics }
  | { type: 'error'; code: MediaErrorCode; message: string }
  | { type: 'thumbnail'; requestId: number; bitmap: ImageBitmap | null }
  | { type: 'export-plan'; requestId: number; mode: 'copy' | 'transcode'; warnings: string[]; estimatedBytes: number }
  | { type: 'export-progress'; requestId: number; fraction: number; message: string }
  | { type: 'export-done'; requestId: number; bytes: number; warnings: string[] }
  | { type: 'export-error'; requestId: number; code: MediaErrorCode; message: string }
  | { type: 'audio-start'; atUs: number }
  | { type: 'audio-stop' }
  | { type: 'audio-pcm'; trackIndex: number; clipId: string; timelineUs: number; sampleRate: number; channels: number; data: Float32Array; gain: number }
  | { type: 'peaks'; sourceId: string; binsPerSecond: number; peaks: Int8Array | null };
