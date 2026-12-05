import type { App } from '../app';
import { clipEndUs, timelineDurationUs, type Clip } from '../timeline/model';
import { formatTimecode } from '../util/format';
import { el } from './dom';

const RULER_H = 22;
const CLIP_Y = 34;
const CLIP_H = 72;
const EDGE_PX = 7;

type Drag =
  | { kind: 'scrub' }
  | { kind: 'trim'; clipId: string; edge: 'in' | 'out' }
  | { kind: 'pan'; startX: number; startScroll: number };

/**
 * Canvas timeline: ruler, clips with a thumbnail of their in-point, playhead. Zoom is in
 * microseconds per CSS pixel; scroll is the timeline time at the left edge.
 */
export interface TimelineView extends HTMLElement {
  zoomBy(factor: number): void;
  fit(): void;
}

export function createTimeline(app: App): TimelineView {
  const canvas = el('canvas', { id: 'timeline' });
  const wrap = el('div', { class: 'timeline-wrap' }, [canvas]);
  const ctx = canvas.getContext('2d')!;
  let usPerPx = 20_000;
  let scrollUs = 0;
  let width = 0;
  let height = 0;
  let drag: Drag | null = null;
  let hoverEdge: { clipId: string; edge: 'in' | 'out' } | null = null;
  const thumbs = new Map<string, ImageBitmap | 'pending' | 'none'>();

  const xOf = (us: number) => (us - scrollUs) / usPerPx;
  const usOf = (x: number) => scrollUs + x * usPerPx;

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
    if (dur > 0 && width > 0) {
      usPerPx = (dur * 1.05) / width;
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
    app.media.thumbnail(c.sourceId, c.sourceInUs, CLIP_H - 8).then((bmp) => {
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
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#14171d';
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = '#1a1d24';
    ctx.fillRect(0, 0, width, RULER_H);
    const step = niceStep();
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'top';
    const first = Math.floor(scrollUs / step) * step;
    for (let t = first; xOf(t) < width; t += step) {
      const x = Math.round(xOf(t)) + 0.5;
      ctx.strokeStyle = '#3a4150';
      ctx.beginPath();
      ctx.moveTo(x, RULER_H - 6);
      ctx.lineTo(x, RULER_H);
      ctx.stroke();
      ctx.fillStyle = '#8a91a3';
      ctx.fillText(formatTimecode(t).replace(/^00:/, ''), x + 3, 4);
      ctx.strokeStyle = '#1f2430';
      ctx.beginPath();
      ctx.moveTo(x, RULER_H);
      ctx.lineTo(x, height);
      ctx.stroke();
    }

    for (const c of s.timeline.clips) {
      const x0 = xOf(c.timelineStartUs);
      const x1 = xOf(clipEndUs(c));
      if (x1 < 0 || x0 > width) continue;
      const selected = c.id === s.selectedClipId;
      ctx.fillStyle = selected ? '#4d8fe0' : '#2f6fb0';
      ctx.fillRect(x0, CLIP_Y, Math.max(1, x1 - x0), CLIP_H);
      ctx.strokeStyle = selected ? '#fff' : '#1a3b61';
      ctx.lineWidth = selected ? 2 : 1;
      ctx.strokeRect(x0 + 0.5, CLIP_Y + 0.5, Math.max(1, x1 - x0) - 1, CLIP_H - 1);
      ctx.lineWidth = 1;
      requestThumb(c);
      const th = thumbs.get(thumbKey(c));
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0 + 1, CLIP_Y + 1, Math.max(0, x1 - x0 - 2), CLIP_H - 2);
      ctx.clip();
      let textX = x0 + 6;
      if (th && th !== 'pending' && th !== 'none') {
        ctx.drawImage(th, x0 + 4, CLIP_Y + 4);
        textX = x0 + 4 + th.width + 6;
      }
      const src = s.sources.get(c.sourceId);
      ctx.fillStyle = '#fff';
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText(src?.ref.name ?? c.sourceId, textX, CLIP_Y + 8);
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.font = '10px ui-monospace, Menlo, monospace';
      ctx.fillText(`${formatTimecode(c.sourceInUs)} → ${formatTimecode(c.sourceOutUs)}`, textX, CLIP_Y + 26);
      if (src && src.status !== 'ready') {
        ctx.fillStyle = '#e06c75';
        ctx.fillText(src.status, textX, CLIP_Y + 44);
      }
      ctx.restore();
      if (hoverEdge?.clipId === c.id || (drag?.kind === 'trim' && drag.clipId === c.id)) {
        const edge = hoverEdge?.clipId === c.id ? hoverEdge.edge : (drag as { edge: 'in' | 'out' }).edge;
        ctx.fillStyle = '#ffd166';
        ctx.fillRect(edge === 'in' ? x0 : x1 - 3, CLIP_Y, 3, CLIP_H);
      }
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

    ctx.fillStyle = '#8a91a3';
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.fillText(`${(1_000_000 / usPerPx).toFixed(0)} px/s  ·  wheel: scroll, ⌘/ctrl+wheel: zoom, drag ruler: scrub, drag clip edge: trim`, 8, height - 14);
  }

  function hitClip(x: number, y: number): { clip: Clip; edge: 'in' | 'out' | null } | null {
    if (y < CLIP_Y || y > CLIP_Y + CLIP_H) return null;
    for (const c of app.state.timeline.clips) {
      const x0 = xOf(c.timelineStartUs);
      const x1 = xOf(clipEndUs(c));
      if (x < x0 - EDGE_PX || x > x1 + EDGE_PX) continue;
      if (Math.abs(x - x0) <= EDGE_PX) return { clip: c, edge: 'in' };
      if (Math.abs(x - x1) <= EDGE_PX) return { clip: c, edge: 'out' };
      if (x >= x0 && x <= x1) return { clip: c, edge: null };
    }
    return null;
  }

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    const x = e.offsetX;
    const y = e.offsetY;
    if (e.button === 1 || e.altKey) {
      drag = { kind: 'pan', startX: x, startScroll: scrollUs };
      return;
    }
    const hit = hitClip(x, y);
    if (hit?.edge) {
      app.beginTrim();
      drag = { kind: 'trim', clipId: hit.clip.id, edge: hit.edge };
      return;
    }
    if (hit) app.selectClip(hit.clip.id);
    else if (y > RULER_H) app.selectClip(null);
    drag = { kind: 'scrub' };
    app.media.pause();
    app.seek(Math.max(0, usOf(x)));
  });

  canvas.addEventListener('pointermove', (e) => {
    const x = e.offsetX;
    const y = e.offsetY;
    if (!drag) {
      const hit = hitClip(x, y);
      const next = hit?.edge ? { clipId: hit.clip.id, edge: hit.edge } : null;
      if (next?.clipId !== hoverEdge?.clipId || next?.edge !== hoverEdge?.edge) {
        hoverEdge = next;
        canvas.style.cursor = next ? 'ew-resize' : y < RULER_H ? 'text' : 'default';
        draw();
      }
      return;
    }
    if (drag.kind === 'scrub') app.seek(Math.max(0, usOf(x)));
    else if (drag.kind === 'trim') app.trimPreview(drag.clipId, drag.edge, usOf(x));
    else {
      scrollUs = Math.max(0, drag.startScroll - (x - drag.startX) * usPerPx);
      draw();
    }
  });

  const endDrag = () => {
    drag = null;
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const anchorUs = usOf(e.offsetX);
      const factor = Math.exp(e.deltaY * 0.01);
      usPerPx = Math.max(200, Math.min(10_000_000, usPerPx * factor));
      scrollUs = Math.max(0, anchorUs - e.offsetX * usPerPx);
    } else {
      scrollUs = Math.max(0, scrollUs + (e.deltaX || e.deltaY) * usPerPx);
    }
    draw();
  }, { passive: false });

  canvas.addEventListener('dblclick', () => {
    fitAll();
    draw();
  });

  let lastDur = -1;
  app.subscribe((s) => {
    const dur = timelineDurationUs(s.timeline);
    if (dur !== lastDur && (lastDur <= 0 || s.timeline.clips.length === 1)) {
      lastDur = dur;
      fitAll();
    }
    lastDur = dur;
    const px = xOf(s.playheadUs);
    if (s.playback === 'playing' && (px > width * 0.95 || px < 0)) scrollUs = Math.max(0, s.playheadUs - width * 0.1 * usPerPx);
    draw();
  });

  return Object.assign(wrap, {
    zoomBy(factor: number) {
      const center = usOf(width / 2);
      usPerPx = Math.max(200, Math.min(10_000_000, usPerPx * factor));
      scrollUs = Math.max(0, center - (width / 2) * usPerPx);
      draw();
    },
    fit() {
      fitAll();
      draw();
    },
  });
}
