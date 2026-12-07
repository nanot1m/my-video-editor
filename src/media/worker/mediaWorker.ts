/// <reference lib="webworker" />
import { MediaError } from '../../util/errors';
import { FileMediaReader } from '../reader/FileMediaReader';
import { parseMp4, type ParsedMp4 } from '../mp4/Mp4Parser';
import { PlaybackEngine, type OpenSource } from '../playback/PlaybackEngine';
import { VideoDecoderSession, decoderConfigFrom } from '../codec/VideoDecoderSession';
import { loadCachedIndex, storeIndex, clearIndexCache, type SourceSignature } from '../../cache/IndexCache';
import { exportTimeline, planExport } from '../export/index';
import { decodePeaks } from '../playback/Peaks';
import { loadPeaks, storePeaks } from '../../cache/PeaksCache';
import type { MainToWorker, SourceInfo, WorkerToMain } from './protocol';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

function post(msg: WorkerToMain, transfer: Transferable[] = []): void {
  ctx.postMessage(msg, transfer);
}

const engine = new PlaybackEngine({
  onStatus: (state, timeUs) => post({ type: 'status', state, timeUs }),
  onTime: (timeUs) => post({ type: 'time', timeUs }),
  onError: (err) => post({ type: 'error', code: err.code, message: err.message }),
  onAudioStart: (atUs) => post({ type: 'audio-start', atUs }),
  onAudioStop: () => post({ type: 'audio-stop' }),
  onAudioPcm: (c, buf) => post({ type: 'audio-pcm', ...c }, [buf]),
});

let metricsTimer: ReturnType<typeof setInterval> | null = null;
function startMetrics(): void {
  if (metricsTimer) return;
  metricsTimer = setInterval(() => post({ type: 'metrics', metrics: engine.metrics() }), 250);
}

async function open(id: string, file: File): Promise<void> {
  const t0 = performance.now();
  const reader = new FileMediaReader(file, { chunkSize: 1024 * 1024, cacheBytes: 96 * 1024 * 1024 });
  const sig: SourceSignature = { name: file.name, size: file.size, lastModified: file.lastModified };
  let parsed: ParsedMp4 | null = null;
  let fromCache = false;
  try {
    parsed = await loadCachedIndex(sig);
    // An index built by a build that couldn't decode this file's audio is stale: re-parse so the track appears.
    if (parsed && parsed.hasAudio && !parsed.audio) parsed = null;
    fromCache = parsed !== null;
  } catch {
    parsed = null;
  }
  if (!parsed) {
    parsed = await parseMp4(reader);
    storeIndex(sig, parsed).catch(() => {});
  }
  const config = decoderConfigFrom(parsed.codec);
  if (!(await VideoDecoderSession.isSupported(config))) {
    throw new MediaError('unsupported-codec', `Decoder does not support ${parsed.codec.codec}`);
  }
  const src: OpenSource = { id, reader, parsed, size: file.size };
  engine.addSource(src);
  const info: SourceInfo = {
    id,
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    durationUs: parsed.durationUs,
    width: parsed.codec.codedWidth,
    height: parsed.codec.codedHeight,
    codec: parsed.codec.codec,
    nbSamples: parsed.nbSamples,
    keyframeCount: parsed.index.keyframeCount,
    ...(parsed.audio
      ? { audio: { codec: parsed.audio.codec.codec, sampleRate: parsed.audio.codec.sampleRate, channels: parsed.audio.codec.channels, durationUs: parsed.audio.durationUs } }
      : {}),
    moovAtStart: parsed.moovAtStart,
    bytesReadForMetadata: parsed.bytesReadForMetadata,
    hasAudio: parsed.hasAudio,
    indexFromCache: fromCache,
    parseMs: performance.now() - t0,
  };
  const kf = parsed.index.data.keyframes;
  const keyframePtsUs = new Float64Array(kf.length);
  for (let i = 0; i < kf.length; i++) keyframePtsUs[i] = parsed.index.ptsUs(kf[i]!);
  post({ type: 'opened', info, keyframePtsUs }, [keyframePtsUs.buffer]);
}

const PEAK_BINS_PER_SECOND = 50;

/** Waveform peaks: max |sample| per bin as 0..127, cached in OPFS. Decodes the whole audio track once. */
async function computePeaks(sourceId: string): Promise<void> {
  const src = engine.getSource(sourceId);
  const audio = src?.parsed.audio;
  if (!src || !audio) {
    post({ type: 'peaks', sourceId, binsPerSecond: PEAK_BINS_PER_SECOND, peaks: null });
    return;
  }
  const sig = { name: src.id, size: src.size, lastModified: 0 };
  const cached = await loadPeaks(sig, PEAK_BINS_PER_SECOND).catch(() => null);
  if (cached) {
    post({ type: 'peaks', sourceId, binsPerSecond: PEAK_BINS_PER_SECOND, peaks: cached }, [cached.buffer]);
    return;
  }
  const peaks = await decodePeaks(src, PEAK_BINS_PER_SECOND);
  storePeaks(sig, PEAK_BINS_PER_SECOND, peaks).catch(() => {});
  post({ type: 'peaks', sourceId, binsPerSecond: PEAK_BINS_PER_SECOND, peaks }, [peaks.buffer]);
}

async function thumbnail(requestId: number, sourceId: string, timeUs: number, height: number): Promise<void> {
  const src = engine.getSource(sourceId);
  if (!src) {
    post({ type: 'thumbnail', requestId, bitmap: null });
    return;
  }
  const frame = await engine.decodeStill(src, timeUs);
  if (!frame) {
    post({ type: 'thumbnail', requestId, bitmap: null });
    return;
  }
  try {
    const w = Math.max(1, Math.round((frame.displayWidth / frame.displayHeight) * height));
    const bitmap = await createImageBitmap(frame, { resizeWidth: w, resizeHeight: height });
    post({ type: 'thumbnail', requestId, bitmap }, [bitmap]);
  } finally {
    frame.close();
  }
}

ctx.onmessage = (ev: MessageEvent<MainToWorker>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'open':
      open(msg.id, msg.file).catch((e: unknown) => {
        const err = e instanceof MediaError ? e : new MediaError('invalid-mp4', e instanceof Error ? e.message : String(e), e);
        post({ type: 'open-error', id: msg.id, code: err.code, message: err.message });
      });
      break;
    case 'close':
      engine.removeSource(msg.id);
      break;
    case 'canvas':
      engine.setCanvas(msg.canvas);
      startMetrics();
      break;
    case 'resize':
      engine.resize(msg.width, msg.height);
      break;
    case 'timeline':
      engine.setTimeline(msg.timeline);
      break;
    case 'seek':
      engine.seek(msg.timeUs, msg.coarse === true);
      break;
    case 'play':
      engine.play();
      break;
    case 'pause':
      engine.pause();
      break;
    case 'step':
      engine.step(msg.frames);
      break;
    case 'thumbnail':
      thumbnail(msg.requestId, msg.sourceId, msg.timeUs, msg.height).catch(() =>
        post({ type: 'thumbnail', requestId: msg.requestId, bitmap: null }),
      );
      break;
    case 'export-plan':
      planExport(msg.timeline, (id) => engine.getSource(id)).then(
        (plan) => post({ type: 'export-plan', requestId: msg.requestId, mode: plan.mode, warnings: plan.warnings, estimatedBytes: plan.estimatedBytes }),
        (e: unknown) => {
          const err = e instanceof MediaError ? e : new MediaError('export-unsupported', e instanceof Error ? e.message : String(e), e);
          post({ type: 'export-error', requestId: msg.requestId, code: err.code, message: err.message });
        },
      );
      break;
    case 'export':
      exportTimeline(
        msg.handle,
        msg.timeline,
        (id) => engine.getSource(id),
        (fraction, message) => post({ type: 'export-progress', requestId: msg.requestId, fraction, message }),
      ).then(
        (r) => post({ type: 'export-done', requestId: msg.requestId, bytes: r.bytes, warnings: r.warnings }),
        (e: unknown) => {
          const err = e instanceof MediaError ? e : new MediaError('export-unsupported', e instanceof Error ? e.message : String(e), e);
          post({ type: 'export-error', requestId: msg.requestId, code: err.code, message: err.message });
        },
      );
      break;
    case 'clear-cache':
      clearIndexCache().catch(() => {});
      break;
    case 'audio-clock':
      engine.anchorClock(msg.mediaUs, msg.sentAt);
      break;
    case 'peaks':
      computePeaks(msg.sourceId).catch(() => post({ type: 'peaks', sourceId: msg.sourceId, binsPerSecond: PEAK_BINS_PER_SECOND, peaks: null }));
      break;
  }
};
