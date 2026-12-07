import { createFile, DataStream, Endianness, MP4BoxBuffer, type ISOFile, type Movie, type Track } from 'mp4box';
import { MediaError, throwIfAborted } from '../../util/errors';
import type { MediaReader } from '../reader/MediaReader';
import { SampleIndex } from './SampleIndex';

export interface VideoCodecConfig {
  /** WebCodecs codec string, e.g. "avc1.64001f". */
  codec: string;
  codedWidth: number;
  codedHeight: number;
  /** avcC / hvcC payload without the box header, for VideoDecoderConfig.description. */
  description: Uint8Array | undefined;
  /** Whether samples carry in-band parameter sets (avc3/hev1); then description may be omitted. */
  inBandParameterSets: boolean;
  /** nclx colour description, preserved for remux export. */
  colr?: { primaries: number; transfer: number; matrix: number; fullRange: boolean };
  pasp?: { hSpacing: number; vSpacing: number };
}

export interface AudioCodecConfig {
  /** WebCodecs codec string, e.g. "mp4a.40.2". */
  codec: string;
  sampleRate: number;
  channels: number;
  /** AudioSpecificConfig from the esds DecoderSpecificInfo. */
  description: Uint8Array | undefined;
}

export interface ParsedAudio {
  trackId: number;
  timescale: number;
  durationUs: number;
  codec: AudioCodecConfig;
  index: SampleIndex;
}

export interface ParsedMp4 {
  trackId: number;
  timescale: number;
  movieTimescale: number;
  durationUs: number;
  nbSamples: number;
  codec: VideoCodecConfig;
  index: SampleIndex;
  moovAtStart: boolean;
  bytesReadForMetadata: number;
  hasAudio: boolean;
  /** First AAC track, when present and supported. */
  audio?: ParsedAudio;
}

export interface ParseOptions {
  /** Size of each metadata read. Larger means fewer round trips for a big moov. */
  chunkSize?: number;
  maxMetadataBytes?: number;
}

/**
 * Parses MP4 structure by streaming only the bytes MP4Box asks for. MP4Box reports the next
 * position it needs after each append; when it hits an mdat it skips to its end, so a trailing
 * moov costs two small reads rather than a scan of the payload.
 */
export async function parseMp4(reader: MediaReader, opts: ParseOptions = {}, signal?: AbortSignal): Promise<ParsedMp4> {
  const chunkSize = opts.chunkSize ?? 1024 * 1024;
  const maxMetadataBytes = opts.maxMetadataBytes ?? 512 * 1024 * 1024;
  const fileSize = await reader.size();
  const file = createFile(false);

  let info: Movie | undefined;
  let error: string | undefined;
  file.onReady = (m) => (info = m);
  file.onError = (mod, msg) => (error = `${mod}: ${msg}`);

  let pos = 0;
  let bytesRead = 0;
  let iterations = 0;
  while (!info) {
    throwIfAborted(signal);
    if (error) throw new MediaError('invalid-mp4', error);
    if (pos >= fileSize) throw new MediaError('invalid-mp4', 'Reached end of file without finding a moov box');
    if (bytesRead > maxMetadataBytes) throw new MediaError('invalid-mp4', 'Metadata exceeds size limit');
    if (++iterations > 100_000) throw new MediaError('invalid-mp4', 'Parser did not converge');

    const len = Math.min(chunkSize, fileSize - pos);
    const bytes = await reader.read(pos, len, signal);
    bytesRead += bytes.byteLength;
    // MP4Box needs an ArrayBuffer that starts exactly at fileStart.
    const ab = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : bytes.slice().buffer;
    const next = file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(ab, pos), pos + len >= fileSize);
    if (info) break;
    if (next === undefined || next <= pos) {
      // No forward progress reported: continue sequentially.
      pos += len;
    } else {
      pos = next;
    }
  }

  const movie = info as Movie;
  if (error) throw new MediaError('invalid-mp4', error);
  const track = movie.videoTracks[0];
  if (!track) throw new MediaError('no-video-track', 'No video track found');
  if (movie.isFragmented) throw new MediaError('unsupported-codec', 'Fragmented MP4 is not supported yet');

  const codec = extractCodecConfig(file, track);
  if (!codec.codec.startsWith('avc1') && !codec.codec.startsWith('avc3')) {
    throw new MediaError('unsupported-codec', `Unsupported video codec ${codec.codec}; only H.264 is supported`);
  }

  const trak = file.getTrackById(track.id);
  const samples = trak.samples;
  if (!samples || samples.length === 0) throw new MediaError('invalid-mp4', 'Video track has no samples');

  const ptsShift = editListShift(track, movie.timescale);
  const index = SampleIndex.build(track.timescale, ptsShift, samples);
  const audio = extractAudio(file, movie);

  // Release MP4Box state; the index is what we keep.
  trak.samples = [];
  releaseIsoFile(file);

  const result: ParsedMp4 = {
    trackId: track.id,
    timescale: track.timescale,
    movieTimescale: movie.timescale,
    durationUs: index.durationUs,
    nbSamples: index.length,
    codec,
    index,
    moovAtStart: movie.isProgressive,
    bytesReadForMetadata: bytesRead,
    hasAudio: movie.audioTracks.length > 0,
  };
  if (audio) result.audio = audio;
  return result;
}

/** MP4 codec strings WebCodecs can decode: AAC (mp4a.40.x) and MPEG audio layer 3 (mp4a.6b / mp4a.69). */
export function webCodecsAudioCodec(mp4Codec: string): string | null {
  if (mp4Codec.startsWith('mp4a.40')) return mp4Codec;
  if (mp4Codec === 'mp4a.6b' || mp4Codec === 'mp4a.69') return 'mp3';
  return null;
}

/** Picks the first decodable audio track, preferring AAC. Others are reported via hasAudio only. */
function extractAudio(file: ISOFile, movie: Movie): ParsedAudio | undefined {
  const track = movie.audioTracks.find((t) => t.codec.startsWith('mp4a.40')) ?? movie.audioTracks.find((t) => webCodecsAudioCodec(t.codec));
  if (!track) return undefined;
  const codecString = webCodecsAudioCodec(track.codec)!;
  const trak = file.getTrackById(track.id);
  const samples = trak.samples;
  if (!samples || samples.length === 0) return undefined;
  const entry = trak.mdia.minf.stbl.stsd.entries[0] as unknown as {
    channel_count?: number;
    samplerate?: number;
    esds?: { esd?: { descs?: Array<{ tag: number; descs?: Array<{ tag: number; data?: Uint8Array }> }> } };
  };
  const dcd = entry?.esds?.esd?.descs?.find((d) => d.tag === 4);
  const dsi = dcd?.descs?.find((d) => d.tag === 5);
  const description = codecString === 'mp3' ? undefined : dsi?.data ? new Uint8Array(dsi.data) : undefined;
  const ptsShift = editListShift(track, movie.timescale);
  const index = SampleIndex.build(track.timescale, ptsShift, samples);
  trak.samples = [];
  return {
    trackId: track.id,
    timescale: track.timescale,
    durationUs: index.durationUs,
    codec: {
      codec: codecString,
      sampleRate: track.audio?.sample_rate ?? entry.samplerate ?? 48000,
      channels: track.audio?.channel_count ?? entry.channel_count ?? 2,
      description,
    },
    index,
  };
}

/** The first edit list entry's media_time is the amount of leading presentation time hidden by the container. */
function editListShift(track: Track, movieTimescale: number): number {
  const edits = track.edits;
  if (!edits || edits.length === 0) return 0;
  // An initial empty edit (media_time -1) delays the track; we ignore it and use the first real entry.
  const first = edits.find((e) => e.media_time >= 0);
  if (!first) return 0;
  void movieTimescale;
  return first.media_time;
}

export function extractCodecConfig(file: ISOFile, track: Track): VideoCodecConfig {
  const trak = file.getTrackById(track.id);
  const entry = trak.mdia.minf.stbl.stsd.entries[0];
  if (!entry) throw new MediaError('invalid-mp4', 'Missing sample description');
  const visual = entry as unknown as {
    type: string;
    width?: number;
    height?: number;
    avcC?: { write(s: DataStream): void; size: number };
    hvcC?: { write(s: DataStream): void; size: number };
    colr?: { colour_type: string; colour_primaries: number; transfer_characteristics: number; matrix_coefficients: number; full_range_flag: number };
    pasp?: { hSpacing: number; vSpacing: number };
  };
  const box = visual.avcC ?? visual.hvcC;
  let description: Uint8Array | undefined;
  if (box) {
    const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
    box.write(stream);
    // Skip the 8-byte box header (size + fourcc).
    description = new Uint8Array(stream.buffer.slice(8, stream.getPosition()));
  }
  const type = visual.type;
  const config: VideoCodecConfig = {
    codec: track.codec,
    codedWidth: visual.width ?? track.video?.width ?? track.track_width,
    codedHeight: visual.height ?? track.video?.height ?? track.track_height,
    description,
    inBandParameterSets: type === 'avc3' || type === 'avc4' || type === 'hev1',
  };
  const colr = visual.colr;
  if (colr && (colr.colour_type === 'nclx' || colr.colour_type === 'nclc')) {
    config.colr = {
      primaries: colr.colour_primaries,
      transfer: colr.transfer_characteristics,
      matrix: colr.matrix_coefficients,
      fullRange: colr.full_range_flag === 1,
    };
  }
  if (visual.pasp) config.pasp = { hSpacing: visual.pasp.hSpacing, vSpacing: visual.pasp.vSpacing };
  return config;
}

function releaseIsoFile(file: ISOFile): void {
  const f = file as unknown as { stream?: { buffers?: unknown[] }; boxes?: unknown[]; mdats?: unknown[] };
  if (f.stream?.buffers) f.stream.buffers.length = 0;
  if (f.boxes) f.boxes.length = 0;
  if (f.mdats) f.mdats.length = 0;
}
