# Local Video Editor

Browser-only, local-first, non-destructive MP4 editor. Files are read in place through the File System Access API and decoded with WebCodecs; nothing is uploaded or copied. Designed for 1–10 GB H.264 files. Up to four video tracks composite onto a project canvas; clips can be positioned and scaled directly on the preview.

## Run

```sh
npm install
npm run fixtures            # ffmpeg-generated test media (add --long / --huge for 323 MB / 9 GB files)
npm run dev                 # http://localhost:5173 (Chrome)
npm test                    # unit tests (Vitest, Node)
npm run test:e2e            # browser tests (Playwright driving installed Chrome)
npm run build && npm run preview
```

Fixture generation looks for `ffmpeg` in Homebrew paths or `$FFMPEG`.

Deployment: pushing to `master` runs `.github/workflows/deploy.yml`, which builds with `BASE_PATH=/<repo>/` and publishes `dist/` to GitHub Pages. Enable Pages with source "GitHub Actions" in the repository settings.

## Architecture

```
main thread                          media worker
──────────────────────────────       ─────────────────────────────────────────────
ui/*           DOM + canvas          FileMediaReader   File.slice, LRU, coalescing, abort
app.ts         state, history        Mp4Parser         MP4Box, moov-only reads → SampleIndex
timeline/*     tracks/EDL ops (pure) PlaybackEngine    conductor: clock, generation, compositing
persistence/   IndexedDB (idb)       TrackPlayer ×N    per-track decoder + bounded frame queue
MediaClient    typed postMessage ──▶ Compositor        layers → OffscreenCanvas with transforms
                                     IndexCache        OPFS (sync access handles)
                                     Remux / Transcode stream-copy or VideoEncoder → Mp4Writer
```

- **Reader** (`src/media/reader`): chunk-aligned (1 MiB) reads over `Blob.slice`, in-flight dedupe, adjacent-chunk coalescing up to 8 MiB, byte-bounded LRU (96 MiB), concurrency limit of 4. Blob reads can't be cancelled, so aborts release the caller and let the read land in cache.
- **Index** (`src/media/mp4`): MP4Box parses only the bytes it asks for; a trailing `moov` costs one head read and one tail read. Samples are stored in typed arrays (~36 bytes/sample), with a pts-sorted order array and keyframe table. Edit-list `media_time` is applied so pts starts at 0.
- **Engine** (`src/media/playback`): `TrackPlayer` owns one decoder per track, decodes from the preceding keyframe, discards pre-roll, and keeps a bounded queue (decoded frames + decoder inputs < 8) of frames tagged with timeline time. `PlaybackEngine` primes all players at a seek time, then composites once every player has its frame; `play()` runs a shared monotonic clock and composites on `requestAnimationFrame` whenever a player's frame changed. A generation counter cancels stale work across players. A starving track pauses the clock (buffering) and resumes re-anchored.
- **Audio** (`src/media/playback/AudioTrackPlayer.ts`, `src/media/AudioOutput.ts`): the first decodable audio track (AAC preferred, else MP3) is indexed from the same `moov` (codec string and `AudioSpecificConfig` from `esds`). Per track (audio lanes, and video lanes via their attached clips) a worker-side `AudioDecoder` produces PCM chunks tagged with timeline time, kept at most 1.5 s ahead of the clock. The main thread schedules them as gapless `AudioBufferSourceNode`s (clip gain → track gain → master) and posts `AudioContext` time back; the worker's `RemoteClock` follows it, so video presentation is audio-master. Seeks and scrubs are silent; play re-primes audio at the exact frame. Waveform peaks are computed once per source in the worker and cached in OPFS.
- **Interaction**: scrubbing sends one coarse seek per animation frame (decode only the preceding keyframe, ~8 ms at 1080p) and an exact seek when the pointer rests for 80 ms or lifts. Forward exact seeks inside the GOP being decoded continue it (no decoder reset, sub-millisecond). Timeline updates are diffed per track in the worker: transform, opacity and canvas changes re-composite from held frames without decoding; only tracks whose clip timing changed are re-primed.
- **Timeline** (`src/timeline`): up to 4 video and 4 audio tracks, gaps allowed, top video track on top. A video clip carries its source audio (`attachedAudio`) so cuts and moves keep sync for free; "Detach audio" (A) moves it to an audio lane as an independent clip. Every track has mute and volume; every clip with audio has a gain. Clips carry a `transform` in project pixels; the canvas has size and fps. Split, trim (bounded by neighbours), delete (gap) or ripple delete, move across tracks with overlap resolution and snapping, range delete across tracks. Canvas resize rescales placements. Undo/redo is snapshot based; drags are one undo step.
- **Export** (`src/media/export`): the planner picks stream copy when the output is exactly one unscaled source at normal speed with attached, unity-gain audio (frames copied as a second track) (in-points snap to keyframes, out-points extend to the GOP's dependency chain; each adjustment is a warning). Otherwise it re-encodes: each track gets its own `TrackPlayer`, frames are pulled sequentially at the project fps, composited into a project-size canvas and encoded with `VideoEncoder` (H.264, ~0.1 bit/pixel/frame); audio tracks are decoded, resampled and summed in the worker (`AudioMixer`) and encoded to 48 kHz stereo AAC with `AudioEncoder`. Both paths stream into `Mp4Writer` (ftyp, 64-bit mdat, moov at end, one trak per stream).

## Verified behaviour (Chrome 158, Apple Silicon, software decode in headless)

| Fixture | Result |
| --- | --- |
| 9.1 GB, 1080p, 1 h, 108 000 frames | opened in ~120 ms reading 2.1 MiB; seek to 59:59 in ~105 ms round-trip; 31 fps, 0 drops; JS buffers ≈ 34 MB (index 3.9 MB) |
| 323 MB, 720p, 10 min | opened in ~130 ms reading 1 MiB; seeks ~105 ms; 30 fps, 0 drops |
| 1080p real-world sample (High profile, B-frames, AAC) | frame-accurate seek, playback, export decodes cleanly in ffmpeg |
| moov-at-end, baseline, B-frames, VFR | all index without reading the payload; presentation order is monotonic |
| 60 synchronous seeks | only the last completes; decoded queue ≤ 16 |
| 1080p sample, 60 transform updates while paused | 0 frames decoded, 0 decoder resets, ~6 ms per update |
| 1080p sample, seeks | exact 20–30 ms (45–70 frames decoded), coarse 7–10 ms (1 frame), forward step in GOP 0.3 ms |
| Two tracks, picture-in-picture overlay | composites, plays at ≥20 fps in headless software decode, re-encodes to 1280x720 and re-imports |

Test counts: 57 unit (Vitest), 25 browser (Playwright). Exported files are validated by re-parsing, byte-comparing samples with the source, re-importing in the app, and decoding with ffmpeg.

## Keyboard

Space play/pause · S split (selected clip under playhead, else all) · ⌫ delete clip leaving a gap · ⇧⌫ ripple delete · A detach audio · t add video track · T add audio track · ↑/↓ select track · ←/→ frame step · ⇧←/→ ±1 s · Home/End · ⌘Z/⇧⌘Z undo/redo · ⌘S save · ⌘O open · D diagnostics · +/− zoom · F fit.

Mouse: drag the ruler to scrub, drag a clip to move it (across tracks of the same kind, snaps to edges and playhead), drag a clip edge to trim, drag media from the bin or MP4 files onto a track. On the preview, click a clip to select it, drag to move, corner handles scale with aspect locked (Shift frees), edge handles scale freely. Track headers toggle visibility; the top header removes the track.

## Limitations

- H.264 in unfragmented MP4 only. HEVC/AV1/fragmented MP4 are rejected with a clear error.
- Audio decoding covers AAC and MP3 (what WebCodecs offers); AC-3 and others are flagged as unsupported in the bin. Audio is muted while scrubbing. Re-encode export mixes to stereo 48 kHz regardless of source layout.
- Stream-copy export cuts at keyframe boundaries and says so; composited or scaled timelines re-encode (slower, lossy). Re-encode output has no audio and uses fixed bitrate heuristics.
- Files chosen via `<input type=file>` or dropped without `getAsFileSystemHandle` cannot be re-opened automatically; the project remembers them and asks for a relink.
- The decoded-frame memory figure comes from `VideoFrame.allocationSize()`; GPU/browser-internal memory is not reported because no API exposes it.
- Open-GOP streams (leading B-frames before an IDR) decode but may briefly show pre-roll at clip starts; export warns about them.
- Chrome/Chromium only (File System Access API, OPFS sync handles, WebCodecs in workers).
- Four simultaneous decoders at 1080p is the design target; hardware decoder slots vary by machine and software fallback drops frame rate.
