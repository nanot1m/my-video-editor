import type { App } from '../app';
import { clipEndUs, timelineDurationUs, type Clip } from '../timeline/model';
import { snapPoints, snapTime } from '../timeline/ops';
import { formatTimecode } from '../util/format';
import { el } from './dom';
import { importDroppedFiles } from './preview';
import { SOURCE_MIME } from './sources';

const RULER_H = 22;
const TRACK_H = 56;
const TRACK_GAP = 4;
const HEADER_W = 90;
const EDGE_PX = 7;
const SNAP_PX = 8;

type Drag =
  | { kind: 'scrub' }
  | { kind: 'trim'; clipId: string; edge: 'in' | 'out' }
  | { kind: 'move'; clipId: string; grabOffsetUs: number; moved: boolean }
  | { kind: 'pan'; startX: number; startScroll: number };

export interface TimelineView extends HTMLElement {
  zoomBy(factor: number): void;
  fit(): void;
}

/**
 * Canvas timeline with one lane per track (top lane = top layer). Zoom is microseconds per CSS pixel,
 * scroll is the time at the left edge. Drags: ruler/empty lane scrubs, clip body moves (across lanes),
 * clip edge trims, Alt/middle button pans. Drops accept bin sources and MP4 files.
 */
export function createTimeline(app: App): TimelineView {
  const canvas = el('canvas', { id: 'timeline' });
  const wrap = el('div', { class: 'timeline-wrap' }, [canvas]);
  const ctx = canvas.getContext('2d')!;
  let usPerPx = 20_000;
  let scrollUs = 0;
  let width = 0;
  let height = 0;
  let drag: Drag | null = null;
  let hover: { clipId: string; edge: 'in' | 'out' } | null = null;
  let pendingScrubUs: number | null = null;
  let scrubRaf = 0;
  // One coarse seek per animation frame no matter how fast the pointer moves.
  const scrubTo = (us: number) => {
    pendingScrubUs = Math.max(0, us);
    if (scrubRaf) return;
    scrubRaf = requestAnimationFrame(() => {
      scrubRaf = 0;
      if (pendingScrubUs !== null) app.scrub(pendingScrubUs);
      pendingScrubUs = null;
    });
  };
  let dropHint: { track: number; timeUs: number } | null = null;
  const thumbs = new Map<string, ImageBitmap | 'pending' | 'none'>();

  const xOf = (us: number) => HEADER_W + (us - scrollUs) / usPerPx;
  const usOf = (x: number) => scrollUs + (x - HEADER_W) * usPerPx;
  const laneCount = () => app.state.timeline.tracks.length;
  /** Lane 0 is drawn at the bottom so the top layer sits on top. */
  const laneY = (trackIndex: number) => RULER_H + TRACK_GAP + (laneCount() - 1 - trackIndex) * (TRACK_H + TRACK_GAP);
  const trackAtY = (y: number): number => {
    for (let i = 0; i < laneCount(); i++) {
      const y0 = laneY(i);
      if (y >= y0 && y < y0 + TRACK_H) return i;
    }
    return -1;
  };

  const ro = new ResizeObserver(() => {
    const r = wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    width = r.width;
    height = r.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  });
  ro.observe(wrap);

  function fitAll(): void {
    const dur = timelineDurationUs(app.state.timeline);
    if (dur > 0 && width > HEADER_W) {
      usPerPx = (dur * 1.05) / (width - HEADER_W);
      scrollUs = 0;
    }
  }

  function thumbKey(c: Clip): string {
    return `${c.sourceId}:${Math.round(c.sourceInUs / 100_000)}`;
  }

  function requestThumb(c: Clip): void {
    const key = thumbKey(c);
    if (thumbs.has(key)) return;
    const src = app.state.sources.get(c.sourceId);
    if (!src || src.status !== 'ready') return;
    thumbs.set(key, 'pending');
    app.media.thumbnail(c.sourceId, c.sourceInUs, TRACK_H - 8).then((bmp) => {
      thumbs.set(key, bmp ?? 'none');
      draw();
    });
  }

  function niceStep(): number {
    const target = 90 * usPerPx;
    const steps = [33_333, 100_000, 250_000, 500_000, 1e6, 2e6, 5e6, 10e6, 30e6, 60e6, 300e6, 600e6, 1800e6, 3600e6];
    return steps.find((s) => s >= target) ?? 3600e6;
  }

  function draw(): void {
    const s = app.state;
    const tl = s.timeline;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#14171d';
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = '#1a1d24';
    ctx.fillRect(0, 0, width, RULER_H);
    const step = niceStep();
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'top';
    const first = Math.max(0, Math.floor(scrollUs / step) * step);
    ctx.save();
    ctx.beginPath();
    ctx.rect(HEADER_W, 0, width - HEADER_W, height);
    ctx.clip();
    for (let t = first; xOf(t) < width; t += step) {
      const x = Math.round(xOf(t)) + 0.5;
      ctx.strokeStyle = '#3a4150';
      ctx.beginPath();
      ctx.moveTo(x, RULER_H - 6);
      ctx.lineTo(x, RULER_H);
      ctx.stroke();
      ctx.fillStyle = '#8a91a3';
      ctx.fillText(formatTimecode(t, tl.canvas.fps).replace(/^00:/, ''), x + 3, 4);
      ctx.strokeStyle = '#1f2430';
      ctx.beginPath();
      ctx.moveTo(x, RULER_H);
      ctx.lineTo(x, height);
      ctx.stroke();
    }

    tl.tracks.forEach((track, ti) => {
      const y = laneY(ti);
      ctx.fillStyle = ti === s.selectedTrack ? '#1b2029' : '#171a21';
      ctx.fillRect(HEADER_W, y, width - HEADER_W, TRACK_H);
      for (const c of track.clips) {
        const x0 = xOf(c.timelineStartUs);
        const x1 = xOf(clipEndUs(c));
        if (x1 < HEADER_W || x0 > width) continue;
        const selected = c.id === s.selectedClipId;
        ctx.globalAlpha = track.visible ? 1 : 0.4;
        ctx.fillStyle = selected ? '#4d8fe0' : '#2f6fb0';
        ctx.fillRect(x0, y, Math.max(1, x1 - x0), TRACK_H);
        ctx.strokeStyle = selected ? '#fff' : '#1a3b61';
        ctx.lineWidth = selected ? 2 : 1;
        ctx.strokeRect(x0 + 0.5, y + 0.5, Math.max(1, x1 - x0) - 1, TRACK_H - 1);
        ctx.lineWidth = 1;
        requestThumb(c);
        const th = thumbs.get(thumbKey(c));
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 + 1, y + 1, Math.max(0, x1 - x0 - 2), TRACK_H - 2);
        ctx.clip();
        let textX = x0 + 6;
        if (th && th !== 'pending' && th !== 'none') {
          ctx.drawImage(th, x0 + 4, y + 4);
          textX = x0 + 4 + th.width + 6;
        }
        const src = s.sources.get(c.sourceId);
        ctx.fillStyle = '#fff';
        ctx.font = '12px system-ui, sans-serif';
        ctx.fillText(src?.ref.name ?? c.sourceId, textX, y + 8);
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.font = '10px ui-monospace, Menlo, monospace';
        ctx.fillText(`${formatTimecode(c.sourceInUs)} → ${formatTimecode(c.sourceOutUs)}`, textX, y + 26);
        if (src && src.status !== 'ready') {
          ctx.fillStyle = '#e06c75';
          ctx.fillText(src.status, textX, y + 40);
        }
        ctx.restore();
        ctx.globalAlpha = 1;
        const edge = hover?.clipId === c.id ? hover.edge : drag?.kind === 'trim' && drag.clipId === c.id ? drag.edge : null;
        if (edge) {
          ctx.fillStyle = '#ffd166';
          ctx.fillRect(edge === 'in' ? x0 : x1 - 3, y, 3, TRACK_H);
        }
      }
    });

    if (dropHint) {
      const y = laneY(dropHint.track);
      ctx.fillStyle = 'rgba(91,156,246,0.25)';
      ctx.fillRect(HEADER_W, y, width - HEADER_W, TRACK_H);
      const x = Math.round(xOf(dropHint.timeUs)) + 0.5;
      ctx.strokeStyle = '#5b9cf6';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + TRACK_H);
      ctx.stroke();
      ctx.lineWidth = 1;
    }

    const px = Math.round(xOf(s.playheadUs)) + 0.5;
    ctx.strokeStyle = '#ff5c5c';
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.stroke();
    ctx.fillStyle = '#ff5c5c';
    ctx.beginPath();
    ctx.moveTo(px - 6, 0);
    ctx.lineTo(px + 6, 0);
    ctx.lineTo(px, 8);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    ctx.fillStyle = '#1a1d24';
    ctx.fillRect(0, 0, HEADER_W, height);
    tl.tracks.forEach((track, ti) => {
      const y = laneY(ti);
      ctx.fillStyle = ti === s.selectedTrack ? '#262b36' : '#1f232c';
      ctx.fillRect(0, y, HEADER_W - 1, TRACK_H);
      ctx.fillStyle = track.visible ? '#e6e8ee' : '#8a91a3';
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText(track.name, 8, y + 8);
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = '#8a91a3';
      ctx.fillText(track.visible ? '👁 visible' : '👁 hidden', 8, y + 28);
      ctx.fillText(ti === tl.tracks.length - 1 && tl.tracks.length > 1 ? '✕ remove' : '', 8, y + 42);
    });
    ctx.fillStyle = '#8a91a3';
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillText(tl.tracks.length < 4 ? '+ track (T)' : '', 8, 6);
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.fillText(`${(1_000_000 / usPerPx).toFixed(0)} px/s · drag clips to move, edges to trim, ruler to scrub · ⌘/ctrl+wheel zoom`, HEADER_W + 8, height - 14);
  }

  function hitClip(x: number, y: number): { clip: Clip; edge: 'in' | 'out' | null } | null {
    const ti = trackAtY(y);
    if (ti < 0 || x < HEADER_W) return null;
    for (const c of app.state.timeline.tracks[ti]!.clips) {
      const x0 = xOf(c.timelineStartUs);
      const x1 = xOf(clipEndUs(c));
      if (x < x0 - EDGE_PX || x > x1 + EDGE_PX) continue;
      if (Math.abs(x - x0) <= EDGE_PX) return { clip: c, edge: 'in' };
      if (Math.abs(x - x1) <= EDGE_PX) return { clip: c, edge: 'out' };
      if (x >= x0 && x <= x1) return { clip: c, edge: null };
    }
    return null;
  }

  function snapped(timeUs: number, excludeClipId: string | null): number {
    return snapTime(timeUs, snapPoints(app.state.timeline, excludeClipId, app.state.playheadUs), SNAP_PX * usPerPx);
  }

  canvas.addEventListener('pointerdown', (e) => {
    const x = e.offsetX;
    const y = e.offsetY;
    if (x < HEADER_W) {
      if (y < RULER_H) {
        app.addTrack();
        return;
      }
      const ti = trackAtY(y);
      if (ti >= 0) {
        const local = y - laneY(ti);
        if (local >= 26 && local < 40) app.toggleTrackVisible(ti);
        else if (local >= 40 && ti === laneCount() - 1 && laneCount() > 1) app.removeTrack(ti);
        else app.selectTrack(ti);
      }
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    if (e.button === 1 || e.altKey) {
      drag = { kind: 'pan', startX: x, startScroll: scrollUs };
      return;
    }
    const hit = hitClip(x, y);
    if (hit?.edge) {
      app.selectClip(hit.clip.id);
      app.beginGesture();
      drag = { kind: 'trim', clipId: hit.clip.id, edge: hit.edge };
      return;
    }
    if (hit) {
      app.selectClip(hit.clip.id);
      drag = { kind: 'move', clipId: hit.clip.id, grabOffsetUs: usOf(x) - hit.clip.timelineStartUs, moved: false };
      return;
    }
    const ti = trackAtY(y);
    if (ti >= 0) app.selectTrack(ti);
    if (y > RULER_H) app.selectClip(null);
    drag = { kind: 'scrub' };
    app.media.pause();
    scrubTo(usOf(x));
  });

  canvas.addEventListener('pointermove', (e) => {
    const x = e.offsetX;
    const y = e.offsetY;
    if (!drag) {
      const hit = hitClip(x, y);
      const next = hit?.edge ? { clipId: hit.clip.id, edge: hit.edge } : null;
      if (next?.clipId !== hover?.clipId || next?.edge !== hover?.edge) {
        hover = next;
        draw();
      }
      canvas.style.cursor = next ? 'ew-resize' : hit ? 'grab' : x < HEADER_W ? 'pointer' : y < RULER_H ? 'text' : 'default';
      return;
    }
    if (drag.kind === 'scrub') scrubTo(usOf(x));
    else if (drag.kind === 'trim') app.trimPreview(drag.clipId, drag.edge, snapped(usOf(x), drag.clipId));
    else if (drag.kind === 'move') {
      if (!drag.moved) {
        drag.moved = true;
        app.beginGesture();
        canvas.style.cursor = 'grabbing';
      }
      const ti = trackAtY(y);
      const track = ti >= 0 ? ti : app.state.selectedTrack;
      const start = Math.max(0, snapped(usOf(x) - drag.grabOffsetUs, drag.clipId));
      app.movePreview(drag.clipId, track, start);
    } else {
      scrollUs = Math.max(0, drag.startScroll - (x - drag.startX) * usPerPx);
      draw();
    }
  });

  const endDrag = () => {
    if (drag?.kind === 'scrub') {
      if (scrubRaf) cancelAnimationFrame(scrubRaf);
      scrubRaf = 0;
      app.seek(pendingScrubUs ?? app.state.playheadUs);
      pendingScrubUs = null;
    }
    drag = null;
    canvas.style.cursor = 'default';
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const anchorUs = usOf(e.offsetX);
      const factor = Math.exp(e.deltaY * 0.01);
      usPerPx = Math.max(200, Math.min(10_000_000, usPerPx * factor));
      scrollUs = Math.max(0, anchorUs - (e.offsetX - HEADER_W) * usPerPx);
    } else {
      scrollUs = Math.max(0, scrollUs + (e.deltaX || e.deltaY) * usPerPx);
    }
    draw();
  }, { passive: false });

  canvas.addEventListener('dblclick', (e) => {
    if (e.offsetX < HEADER_W) return;
    fitAll();
    draw();
  });

  canvas.addEventListener('dragover', (e) => {
    e.preventDefault();
    const ti = trackAtY(e.offsetY);
    dropHint = { track: ti >= 0 ? ti : app.state.selectedTrack, timeUs: Math.max(0, snapped(usOf(e.offsetX), null)) };
    e.dataTransfer!.dropEffect = 'copy';
    draw();
  });
  canvas.addEventListener('dragleave', () => {
    dropHint = null;
    draw();
  });
  canvas.addEventListener('drop', async (e) => {
    e.preventDefault();
    const hint = dropHint ?? { track: app.state.selectedTrack, timeUs: Math.max(0, usOf(e.offsetX)) };
    dropHint = null;
    const sourceId = e.dataTransfer?.getData(SOURCE_MIME);
    if (sourceId) app.addSourceToTrack(sourceId, hint.track, hint.timeUs);
    else await importDroppedFiles(app, e.dataTransfer, { track: hint.track, atUs: hint.timeUs });
    draw();
  });

  let lastDur = -1;
  app.subscribe((s) => {
    const dur = timelineDurationUs(s.timeline);
    if (dur !== lastDur && lastDur <= 0) fitAll();
    lastDur = dur;
    const px = xOf(s.playheadUs);
    if (s.playback === 'playing' && (px > width * 0.95 || px < HEADER_W)) scrollUs = Math.max(0, s.playheadUs - (width - HEADER_W) * 0.1 * usPerPx);
    draw();
  });

  return Object.assign(wrap, {
    zoomBy(factor: number) {
      const center = usOf((width + HEADER_W) / 2);
      usPerPx = Math.max(200, Math.min(10_000_000, usPerPx * factor));
      scrollUs = Math.max(0, center - ((width - HEADER_W) / 2) * usPerPx);
      draw();
    },
    fit() {
      fitAll();
      draw();
    },
  });
}
