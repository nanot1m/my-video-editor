import type { AudioCodecConfig, ParsedAudio, ParsedMp4, VideoCodecConfig } from '../media/mp4/Mp4Parser';
import { SampleIndex, type SampleIndexData } from '../media/mp4/SampleIndex';
import { MediaError } from '../util/errors';

export interface SourceSignature {
  name: string;
  size: number;
  lastModified: number;
}

export const CACHE_VERSION = 3;
const ROOT = 'vidcache';
const MAX_ENTRIES = 64;

interface Header {
  version: number;
  sig: SourceSignature;
  trackId: number;
  timescale: number;
  movieTimescale: number;
  durationUs: number;
  nbSamples: number;
  moovAtStart: boolean;
  hasAudio: boolean;
  codec: Omit<VideoCodecConfig, 'description'> & { descriptionLength: number };
  ptsShift: number;
  sections: Section[];
  audio?: {
    trackId: number;
    timescale: number;
    durationUs: number;
    ptsShift: number;
    codec: Omit<AudioCodecConfig, 'description'>;
    sections: Section[];
  };
}

interface Section {
  name: keyof SampleIndexData | 'description';
  kind: 'f64' | 'u32' | 'u8';
  length: number;
}

function indexSections(d: SampleIndexData, description: Uint8Array): { sections: Section[]; payloads: Uint8Array[] } {
  const u8 = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  return {
    sections: [
      { name: 'description', kind: 'u8', length: description.length },
      { name: 'offsets', kind: 'f64', length: d.offsets.length },
      { name: 'sizes', kind: 'u32', length: d.sizes.length },
      { name: 'dts', kind: 'f64', length: d.dts.length },
      { name: 'cts', kind: 'f64', length: d.cts.length },
      { name: 'durations', kind: 'u32', length: d.durations.length },
      { name: 'keyframes', kind: 'u32', length: d.keyframes.length },
      { name: 'ptsOrder', kind: 'u32', length: d.ptsOrder.length },
    ],
    payloads: [description, u8(d.offsets), u8(d.sizes), u8(d.dts), u8(d.cts), u8(d.durations), u8(d.keyframes), u8(d.ptsOrder)],
  };
}

function readSections(buf: ArrayBuffer, pos: number, sections: Section[]): { arrays: Record<string, Float64Array | Uint32Array | Uint8Array>; pos: number } {
  const arrays: Record<string, Float64Array | Uint32Array | Uint8Array> = {};
  for (const sec of sections) {
    pos = align8(pos);
    const bytes = sec.length * (sec.kind === 'u8' ? 1 : sec.kind === 'u32' ? 4 : 8);
    if (pos + bytes > buf.byteLength) throw new MediaError('cache-corrupt', 'Truncated index');
    const copy = buf.slice(pos, pos + bytes);
    arrays[sec.name] = sec.kind === 'f64' ? new Float64Array(copy) : sec.kind === 'u32' ? new Uint32Array(copy) : new Uint8Array(copy);
    pos += bytes;
  }
  return { arrays, pos };
}

function toIndexData(arrays: Record<string, Float64Array | Uint32Array | Uint8Array>, timescale: number, ptsShift: number): SampleIndexData {
  return {
    timescale,
    ptsShift,
    offsets: arrays.offsets as Float64Array,
    sizes: arrays.sizes as Uint32Array,
    dts: arrays.dts as Float64Array,
    cts: arrays.cts as Float64Array,
    durations: arrays.durations as Uint32Array,
    keyframes: arrays.keyframes as Uint32Array,
    ptsOrder: arrays.ptsOrder as Uint32Array,
  };
}

export function cacheKey(sig: SourceSignature): string {
  // Name is included so renamed copies get their own entry; size+mtime catch edits.
  const safe = sig.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return `${safe}-${sig.size}-${sig.lastModified}.idx`;
}

async function indexDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const base = await root.getDirectoryHandle(ROOT, { create });
    return await base.getDirectoryHandle(`v${CACHE_VERSION}`, { create });
  } catch {
    return null;
  }
}

export function serializeIndex(sig: SourceSignature, parsed: ParsedMp4): ArrayBuffer {
  const d = parsed.index.data;
  const desc = parsed.codec.description ?? new Uint8Array(0);
  const { description: _omit, ...codecRest } = parsed.codec;
  const video = indexSections(d, desc);
  const audio = parsed.audio ? indexSections(parsed.audio.index.data, parsed.audio.codec.description ?? new Uint8Array(0)) : null;
  const header: Header = {
    version: CACHE_VERSION,
    sig,
    trackId: parsed.trackId,
    timescale: parsed.timescale,
    movieTimescale: parsed.movieTimescale,
    durationUs: parsed.durationUs,
    nbSamples: parsed.nbSamples,
    moovAtStart: parsed.moovAtStart,
    hasAudio: parsed.hasAudio,
    codec: { ...codecRest, descriptionLength: desc.length },
    ptsShift: d.ptsShift,
    sections: video.sections,
  };
  if (parsed.audio && audio) {
    const { description: _a, ...audioCodec } = parsed.audio.codec;
    header.audio = {
      trackId: parsed.audio.trackId,
      timescale: parsed.audio.timescale,
      durationUs: parsed.audio.durationUs,
      ptsShift: parsed.audio.index.data.ptsShift,
      codec: audioCodec,
      sections: audio.sections,
    };
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const payloads: Uint8Array[] = [...video.payloads, ...(audio?.payloads ?? [])];
  let total = 8 + headerBytes.length;
  for (const p of payloads) total = align8(total) + p.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x56494458, false); // 'VIDX'
  view.setUint32(4, headerBytes.length, false);
  out.set(headerBytes, 8);
  let pos = 8 + headerBytes.length;
  for (const p of payloads) {
    pos = align8(pos);
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out.buffer;
}

export function deserializeIndex(buf: ArrayBuffer, expected: SourceSignature): ParsedMp4 {
  const view = new DataView(buf);
  if (buf.byteLength < 8 || view.getUint32(0, false) !== 0x56494458) throw new MediaError('cache-corrupt', 'Bad index magic');
  const hlen = view.getUint32(4, false);
  if (8 + hlen > buf.byteLength) throw new MediaError('cache-corrupt', 'Truncated index header');
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hlen))) as Header;
  if (header.version !== CACHE_VERSION) throw new MediaError('cache-corrupt', 'Index version mismatch');
  const s = header.sig;
  if (s.size !== expected.size || s.lastModified !== expected.lastModified || s.name !== expected.name) {
    throw new MediaError('cache-corrupt', 'Index does not match source file');
  }
  const video = readSections(buf, 8 + hlen, header.sections);
  const arrays = video.arrays;
  const data = toIndexData(arrays, header.timescale, header.ptsShift);
  if (data.sizes.length !== header.nbSamples) throw new MediaError('cache-corrupt', 'Sample count mismatch');
  const { descriptionLength, ...codecRest } = header.codec;
  const description = descriptionLength > 0 ? (arrays.description as Uint8Array) : undefined;
  let audio: ParsedAudio | undefined;
  if (header.audio) {
    const a = readSections(buf, video.pos, header.audio.sections).arrays;
    const adesc = a.description as Uint8Array;
    audio = {
      trackId: header.audio.trackId,
      timescale: header.audio.timescale,
      durationUs: header.audio.durationUs,
      codec: { ...header.audio.codec, description: adesc.length > 0 ? adesc : undefined },
      index: new SampleIndex(toIndexData(a, header.audio.timescale, header.audio.ptsShift)),
    };
  }
  const result: ParsedMp4 = {
    trackId: header.trackId,
    timescale: header.timescale,
    movieTimescale: header.movieTimescale,
    durationUs: header.durationUs,
    nbSamples: header.nbSamples,
    codec: { ...codecRest, description },
    index: new SampleIndex(data),
    moovAtStart: header.moovAtStart,
    bytesReadForMetadata: 0,
    hasAudio: header.hasAudio,
  };
  if (audio) result.audio = audio;
  return result;
}

export async function loadCachedIndex(sig: SourceSignature): Promise<ParsedMp4 | null> {
  const dir = await indexDir(false);
  if (!dir) return null;
  let handle: FileSystemFileHandle;
  try {
    handle = await dir.getFileHandle(cacheKey(sig));
  } catch {
    return null;
  }
  try {
    const file = await handle.getFile();
    return deserializeIndex(await file.arrayBuffer(), sig);
  } catch {
    await dir.removeEntry(cacheKey(sig)).catch(() => {});
    return null;
  }
}

export async function storeIndex(sig: SourceSignature, parsed: ParsedMp4): Promise<void> {
  const dir = await indexDir(true);
  if (!dir) return;
  const buf = serializeIndex(sig, parsed);
  const handle = await dir.getFileHandle(cacheKey(sig), { create: true });
  // Sync access handles are worker-only; this module is used from the media worker.
  const access = await handle.createSyncAccessHandle();
  try {
    access.truncate(0);
    access.write(new Uint8Array(buf), { at: 0 });
    access.flush();
  } finally {
    access.close();
  }
  await pruneIndexCache(dir);
}

async function pruneIndexCache(dir: FileSystemDirectoryHandle): Promise<void> {
  const entries: Array<{ name: string; mtime: number }> = [];
  for await (const [name, h] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
    if (h.kind !== 'file') continue;
    const f = await (h as FileSystemFileHandle).getFile();
    entries.push({ name, mtime: f.lastModified });
  }
  if (entries.length <= MAX_ENTRIES) return;
  entries.sort((a, b) => a.mtime - b.mtime);
  for (const e of entries.slice(0, entries.length - MAX_ENTRIES)) await dir.removeEntry(e.name).catch(() => {});
}

export async function clearIndexCache(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(ROOT, { recursive: true }).catch(() => {});
}

export async function indexCacheStats(): Promise<{ entries: number; bytes: number }> {
  const dir = await indexDir(false);
  if (!dir) return { entries: 0, bytes: 0 };
  let entries = 0;
  let bytes = 0;
  for await (const [, h] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
    if (h.kind !== 'file') continue;
    entries++;
    bytes += (await (h as FileSystemFileHandle).getFile()).size;
  }
  return { entries, bytes };
}

function align8(n: number): number {
  return (n + 7) & ~7;
}
