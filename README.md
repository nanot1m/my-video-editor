# Local Video Editor

Browser-only, local-first, non-destructive MP4 editor. Files are read in place through the File System Access API and decoded with WebCodecs; nothing is uploaded or copied. Designed for 1–10 GB H.264 files.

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
timeline/*     EDL ops (pure)        PlaybackEngine    seek/play state machine, bounded queues
persistence/   IndexedDB (idb)       VideoDecoderSession  WebCodecs
MediaClient    typed postMessage ──▶ Canvas2DRenderer  OffscreenCanvas
                                     IndexCache        OPFS (sync access handles)
                                     Remux             stream-copy MP4 muxer
```

- **Reader** (`src/media/reader`): chunk-aligned (1 MiB) reads over `Blob.slice`, in-flight dedupe, adjacent-chunk coalescing up to 8 MiB, byte-bounded LRU (96 MiB), concurrency limit of 4. Blob reads can't be cancelled, so aborts release the caller and let the read land in cache.
- **Index** (`src/media/mp4`): MP4Box parses only the bytes it asks for; a trailing `moov` costs one head read and one tail read. Samples are stored in typed arrays (~36 bytes/sample), with a pts-sorted order array and keyframe table. Edit-list `media_time` is applied so pts starts at 0.
- **Engine** (`src/media/playback/PlaybackEngine.ts`): one state machine for seek and playback. A seek decodes from the preceding keyframe and discards pre-roll; paused, the queue head is the exact frame. `play()` starts a monotonic clock over the same queue. Every seek bumps a generation counter; stale async work exits. Demand = decoded frames + decoder input queue < 8. Presentation runs on `requestAnimationFrame` in the worker; late frames are dropped, a stall >120 ms pauses the clock (buffering) and re-anchors on resume.
- **Timeline** (`src/timeline`): contiguous clip list; split/trim/delete/range-delete ripple. Undo/redo is snapshot based. Mapping is shared with the worker so clip sequencing happens off the main thread.
- **Export** (`src/media/export`): stream copy. In-points snap forward to the next keyframe, out-points extend to the end of the last GOP's dependency chain; every adjustment is returned as a warning. Output is written incrementally (ftyp, 64-bit mdat, then moov) via `FileSystemWritableFileStream`.

## Verified behaviour (Chrome 158, Apple Silicon, software decode in headless)

| Fixture | Result |
| --- | --- |
| 9.1 GB, 1080p, 1 h, 108 000 frames | opened in ~120 ms reading 2.1 MiB; seek to 59:59 in ~105 ms round-trip; 31 fps, 0 drops; JS buffers ≈ 34 MB (index 3.9 MB) |
| 323 MB, 720p, 10 min | opened in ~130 ms reading 1 MiB; seeks ~105 ms; 30 fps, 0 drops |
| 1080p real-world sample (High profile, B-frames, AAC) | frame-accurate seek, playback, export decodes cleanly in ffmpeg |
| moov-at-end, baseline, B-frames, VFR | all index without reading the payload; presentation order is monotonic |
| 60 synchronous seeks | only the last completes; decoded queue ≤ 16 |

Test counts: 45 unit (Vitest), 15 browser (Playwright). Exported files are validated by re-parsing, byte-comparing samples with the source, re-importing in the app, and decoding with ffmpeg.

## Keyboard

Space play/pause · S split · ⌫ delete clip · ←/→ frame step · ⇧←/→ ±1 s · Home/End · ⌘Z/⇧⌘Z undo/redo · ⌘S save · ⌘O open · D diagnostics · +/− zoom · F fit · drag ruler to scrub · drag clip edge to trim · ⌘+wheel zoom.

## Limitations

- H.264 in unfragmented MP4 only. HEVC/AV1/fragmented MP4 are rejected with a clear error.
- Video only: audio is neither played nor exported. The clock abstraction is ready for an audio-master implementation.
- Export is stream copy at keyframe boundaries; it is not frame accurate and says so. No transcode fallback yet.
- Files chosen via `<input type=file>` or dropped without `getAsFileSystemHandle` cannot be re-opened automatically; the project remembers them and asks for a relink.
- The decoded-frame memory figure comes from `VideoFrame.allocationSize()`; GPU/browser-internal memory is not reported because no API exposes it.
- Open-GOP streams (leading B-frames before an IDR) decode but may briefly show pre-roll at clip starts; export warns about them.
- Chrome/Chromium only (File System Access API, OPFS sync handles, WebCodecs in workers).
