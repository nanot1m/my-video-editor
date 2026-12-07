import type { Timeline } from '../timeline/model';
import { MediaError, type MediaErrorCode } from '../util/errors';
import type { MainToWorker, Metrics, PlaybackState, SourceInfo, WorkerToMain } from './worker/protocol';

export interface OpenedSource {
  info: SourceInfo;
  keyframePtsUs: Float64Array;
}

export interface ExportPlanInfo {
  mode: 'copy' | 'transcode';
  warnings: string[];
  estimatedBytes: number;
}

export interface MediaClientEvents {
  status: (state: PlaybackState, timeUs: number) => void;
  time: (timeUs: number) => void;
  metrics: (m: Metrics) => void;
  error: (code: MediaErrorCode, message: string) => void;
  audioStart: (atUs: number) => void;
  audioStop: () => void;
  audioPcm: (trackIndex: number, timelineUs: number, sampleRate: number, channels: number, data: Float32Array, gain: number) => void;
  peaks: (sourceId: string, binsPerSecond: number, peaks: Int8Array | null) => void;
}

/** Main-thread handle to the media worker. All media work happens on the other side. */
export class MediaClient {
  private worker: Worker;
  private opens = new Map<string, PromiseWithResolvers<OpenedSource>>();
  private thumbs = new Map<number, PromiseWithResolvers<ImageBitmap | null>>();
  private exports = new Map<number, { resolve: (r: { bytes: number; warnings: string[] }) => void; reject: (e: unknown) => void; progress: (f: number, m: string) => void }>();
  private plans = new Map<number, PromiseWithResolvers<ExportPlanInfo>>();
  private nextRequest = 1;
  private listeners: { [K in keyof MediaClientEvents]: Set<MediaClientEvents[K]> } = {
    status: new Set(),
    time: new Set(),
    metrics: new Set(),
    error: new Set(),
    audioStart: new Set(),
    audioStop: new Set(),
    audioPcm: new Set(),
    peaks: new Set(),
  };

  constructor() {
    this.worker = new Worker(new URL('./worker/mediaWorker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev: MessageEvent<WorkerToMain>) => this.handle(ev.data);
    this.worker.onerror = (ev) => this.emit('error', 'invalid-state', ev.message);
  }

  on<K extends keyof MediaClientEvents>(event: K, cb: MediaClientEvents[K]): () => void {
    this.listeners[event].add(cb);
    return () => this.listeners[event].delete(cb);
  }

  private emit<K extends keyof MediaClientEvents>(event: K, ...args: Parameters<MediaClientEvents[K]>): void {
    for (const cb of this.listeners[event]) (cb as (...a: Parameters<MediaClientEvents[K]>) => void)(...args);
  }

  private send(msg: MainToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }

  open(id: string, file: File): Promise<OpenedSource> {
    const p = Promise.withResolvers<OpenedSource>();
    this.opens.set(id, p);
    this.send({ type: 'open', id, file });
    return p.promise;
  }

  close(id: string): void {
    this.send({ type: 'close', id });
  }

  attachCanvas(canvas: HTMLCanvasElement): void {
    const offscreen = canvas.transferControlToOffscreen();
    this.send({ type: 'canvas', canvas: offscreen }, [offscreen]);
  }

  resize(width: number, height: number): void {
    this.send({ type: 'resize', width, height });
  }

  setTimeline(timeline: Timeline): void {
    this.send({ type: 'timeline', timeline });
  }

  seek(timeUs: number, coarse = false): void {
    this.send({ type: 'seek', timeUs, coarse });
  }

  play(): void {
    this.send({ type: 'play' });
  }

  pause(): void {
    this.send({ type: 'pause' });
  }

  step(frames: number): void {
    this.send({ type: 'step', frames });
  }

  thumbnail(sourceId: string, timeUs: number, height: number): Promise<ImageBitmap | null> {
    const requestId = this.nextRequest++;
    const p = Promise.withResolvers<ImageBitmap | null>();
    this.thumbs.set(requestId, p);
    this.send({ type: 'thumbnail', requestId, sourceId, timeUs, height });
    return p.promise;
  }

  planExport(timeline: Timeline): Promise<ExportPlanInfo> {
    const requestId = this.nextRequest++;
    const p = Promise.withResolvers<ExportPlanInfo>();
    this.plans.set(requestId, p);
    this.send({ type: 'export-plan', requestId, timeline });
    return p.promise;
  }

  export(handle: FileSystemFileHandle, timeline: Timeline, progress: (f: number, m: string) => void): Promise<{ bytes: number; warnings: string[] }> {
    const requestId = this.nextRequest++;
    return new Promise((resolve, reject) => {
      this.exports.set(requestId, { resolve, reject, progress });
      this.send({ type: 'export', requestId, handle, timeline });
    });
  }

  clearCache(): void {
    this.send({ type: 'clear-cache' });
  }

  postAudioClock(mediaUs: number, sentAt: number): void {
    this.send({ type: 'audio-clock', mediaUs, sentAt });
  }

  requestPeaks(sourceId: string): void {
    this.send({ type: 'peaks', sourceId });
  }

  private handle(msg: WorkerToMain): void {
    switch (msg.type) {
      case 'opened': {
        const p = this.opens.get(msg.info.id);
        this.opens.delete(msg.info.id);
        p?.resolve({ info: msg.info, keyframePtsUs: msg.keyframePtsUs });
        break;
      }
      case 'open-error': {
        const p = this.opens.get(msg.id);
        this.opens.delete(msg.id);
        p?.reject(new MediaError(msg.code, msg.message));
        break;
      }
      case 'status':
        this.emit('status', msg.state, msg.timeUs);
        break;
      case 'time':
        this.emit('time', msg.timeUs);
        break;
      case 'metrics':
        this.emit('metrics', msg.metrics);
        break;
      case 'error':
        this.emit('error', msg.code, msg.message);
        break;
      case 'audio-start':
        this.emit('audioStart', msg.atUs);
        break;
      case 'audio-stop':
        this.emit('audioStop');
        break;
      case 'audio-pcm':
        this.emit('audioPcm', msg.trackIndex, msg.timelineUs, msg.sampleRate, msg.channels, msg.data, msg.gain);
        break;
      case 'peaks':
        this.emit('peaks', msg.sourceId, msg.binsPerSecond, msg.peaks);
        break;
      case 'thumbnail': {
        const p = this.thumbs.get(msg.requestId);
        this.thumbs.delete(msg.requestId);
        p?.resolve(msg.bitmap);
        break;
      }
      case 'export-plan': {
        const p = this.plans.get(msg.requestId);
        this.plans.delete(msg.requestId);
        p?.resolve({ mode: msg.mode, warnings: msg.warnings, estimatedBytes: msg.estimatedBytes });
        break;
      }
      case 'export-progress':
        this.exports.get(msg.requestId)?.progress(msg.fraction, msg.message);
        break;
      case 'export-done': {
        const e = this.exports.get(msg.requestId);
        this.exports.delete(msg.requestId);
        e?.resolve({ bytes: msg.bytes, warnings: msg.warnings });
        break;
      }
      case 'export-error': {
        const err = new MediaError(msg.code, msg.message);
        const e = this.exports.get(msg.requestId);
        this.exports.delete(msg.requestId);
        e?.reject(err);
        const p = this.plans.get(msg.requestId);
        this.plans.delete(msg.requestId);
        p?.reject(err);
        break;
      }
    }
  }
}
