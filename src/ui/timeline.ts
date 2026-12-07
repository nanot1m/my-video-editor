import type { App } from '../app';
import { clipEndUs, groupMembers, timelineDurationUs, tracksOfKind, type Clip, type Track } from '../timeline/model';
import { snapPoints, snapTime } from '../timeline/ops';
import { formatTimecode } from '../util/format';
import { button, el } from './dom';
import { importDroppedFiles } from './preview';
import { SOURCE_MIME } from './sources';

const RULER_H = 22;
const TRACK_H = 56;
const AUDIO_H = 44;
const TRACK_GAP = 4;
const HEADER_W = 120;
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

interface Lane {
  trackIndex: number;
  track: Track;
  y: number;
  h: number;
}

/**
 * Canvas timeline with one lane per track: video lanes on top (top layer first), audio lanes below.
 * Track headers are HTML so they can hold real controls. Zoom is microseconds per CSS pixel, scroll
 * is the time at the left edge. Alt while dragging edits a clip without its linked partner.
 */
export function createTimeline(app: App): TimelineView {
  const canvas = el('canvas', { id: 'timeline' });
  const headers = el('div', { class: 'track-headers' });
  const inner = el('div', { class: 'timeline-inner' }, [headers, canvas]);
  const wrap = el('div', { class: 'timeline-wrap' }, [inner]);
  const ctx = canvas.getContext('2d')!;
  let usPerPx = 20_000;
  let scrollUs = 0;
  let width = 0;
  let height = 0;
  let drag: Drag | null = null;
  let hover: { clipId: string; edge: 'in' | 'out' } | null = null;
  let dropHint: { track: number; timeUs: number } | null = null;
  const thumbs = new Map<string, ImageBitmap | 'pending' | 'none'>();
  let pendingScrubUs: number | null = null;
  let scrubRaf = 0;
  const scrubTo = (us: number) => {
    pendingScrubUs = Math.max(0, us);
    if (scrubRaf) return;
    scrubRaf = requestAnimationFrame(() => {
      scrubRaf = 0;
      if (pendingScrubUs !== null) app.scrub(pendingScrubUs);
      pendingScrubUs = null;
    });
  };

  const xOf = (us: number) => (us - scrollUs) / usPerPx;
  const usOf = (x: number) => scrollUs + x * usPerPx;

  function lanes(): Lane[] {
    const t = app.state.timeline;
    const video = tracksOfKind(t, 'video').reverse();
    const audio = tracksOfKind(t, 'audio');
    const out: Lane[] = [];
    let y = RULER_H + TRACK_GAP;
    for (const { track, index } of video) {
      out.push({ trackIndex: index, track, y, h: TRACK_H });
      y += TRACK_H + TRACK_GAP;
    }
    y += TRACK_GAP;
    for (const { track, index } of audio) {
      out.push({ trackIndex: index, track, y, h: AUDIO_H });
      y += AUDIO_H + TRACK_GAP;
    }
    return out;
  }

  const laneOf = (trackIndex: number) => lanes().find((l) => l.trackIndex === trackIndex);
  const laneAtY = (y: number) => lanes().find((l) => y >= l.y && y < l.y + l.h) ?? null;

  const ro = new ResizeObserver(() => {
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    width = r.width;
    height = r.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  });
  ro.observe(canvas);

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

  function drawWaveform(c: Clip, x0: number, x1: number, y: number, h: number): void {
    const src = app.state.sources.get(c.sourceId);
    const peaks = src?.peaks;
    if (!peaks) return;
    const mid = y + h / 2;
    const amp = (h / 2 - 3) / 127;
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    const left = Math.max(x0, 0);
    const right = Math.min(x1, width);
    for (let x = Math.floor(left); x < right; x++) {
      const tUs = c.sourceInUs + (usOf(x) - c.timelineStartUs) * c.playbackRate;
      const tEnd = tUs + usPerPx * c.playbackRate;
      const b0 = Math.max(0, Math.floor((tUs / 1_000_000) * peaks.binsPerSecond));
      const b1 = Math.min(peaks.data.length - 1, Math.max(b0, Math.floor((tEnd / 1_000_000) * peaks.binsPerSecond)));
      let p = 0;
      for (let b = b0; b <= b1; b++) p = Math.max(p, peaks.data[b] ?? 0);
      const half = Math.max(0.5, p * amp * c.gain);
      ctx.fillRect(x, mid - half, 1, half * 2);
    }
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

    const selectedGroup = s.selectedClipId ? new Set(groupMembers(tl, s.selectedClipId).map((c) => c.id)) : new Set<string>();
    for (const lane of lanes()) {
      const { track, y, h } = lane;
      const isAudio = track.kind === 'audio';
      ctx.fillStyle = lane.trackIndex === s.selectedTrack ? '#1b2029' : '#171a21';
      ctx.fillRect(0, y, width, h);
      for (const c of track.clips) {
        const x0 = xOf(c.timelineStartUs);
        const x1 = xOf(clipEndUs(c));
        if (x1 < 0 || x0 > width) continue;
        const selected = c.id === s.selectedClipId;
        const linked = !selected && selectedGroup.has(c.id);
        ctx.globalAlpha = track.visible && !(isAudio && track.muted) ? 1 : 0.4;
        ctx.fillStyle = isAudio ? (selected ? '#3f9a6e' : '#2d7452') : selected ? '#4d8fe0' : '#2f6fb0';
        ctx.fillRect(x0, y, Math.max(1, x1 - x0), h);
        ctx.strokeStyle = selected ? '#fff' : linked ? 'rgba(255,255,255,0.6)' : isAudio ? '#1b4a33' : '#1a3b61';
        ctx.lineWidth = selected || linked ? 2 : 1;
        ctx.strokeRect(x0 + 0.5, y + 0.5, Math.max(1, x1 - x0) - 1, h - 1);
        ctx.lineWidth = 1;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 + 1, y + 1, Math.max(0, x1 - x0 - 2), h - 2);
        ctx.clip();
        if (isAudio) {
          drawWaveform(c, x0, x1, y, h);
          const src = s.sources.get(c.sourceId);
          ctx.fillStyle = 'rgba(255,255,255,0.9)';
          ctx.font = '11px system-ui, sans-serif';
          ctx.fillText(`${src?.ref.name ?? c.sourceId}${c.gain !== 1 ? `  ·  ${(20 * Math.log10(c.gain)).toFixed(1)} dB` : ''}`, x0 + 6, y + 4);
        } else {
          requestThumb(c);
          const th = thumbs.get(thumbKey(c));
          let textX = x0 + 6;
          if (th && th !== 'pending' && th !== 'none') {
            ctx.drawImage(th, x0 + 4, y + 4);
            textX = x0 + 4 + th.width + 6;
          }
          const src = s.sources.get(c.sourceId);
          if (c.attachedAudio && src?.ref.audio) {
            // Attached audio: waveform strip along the bottom of the video clip.
            ctx.save();
            ctx.globalAlpha = 0.9;
            drawWaveform(c, x0, x1, y + h - 14, 12);
            ctx.restore();
          }
          ctx.fillStyle = '#fff';
          ctx.font = '12px system-ui, sans-serif';
          ctx.fillText(`${src?.ref.name ?? c.sourceId}${c.attachedAudio ? '  ♪' : ''}`, textX, y + 8);
          ctx.fillStyle = 'rgba(255,255,255,0.75)';
          ctx.font = '10px ui-monospace, Menlo, monospace';
          ctx.fillText(`${formatTimecode(c.sourceInUs)} → ${formatTimecode(c.sourceOutUs)}`, textX, y + 26);
          if (src && src.status !== 'ready') {
            ctx.fillStyle = '#e06c75';
            ctx.fillText(src.status, textX, y + 40);
          }
        }
        ctx.restore();
        ctx.globalAlpha = 1;
        const edge = hover?.clipId === c.id ? hover.edge : drag?.kind === 'trim' && drag.clipId === c.id ? drag.edge : null;
        if (edge) {
          ctx.fillStyle = '#ffd166';
          ctx.fillRect(edge === 'in' ? x0 : x1 - 3, y, 3, h);
        }
      }
    }

    if (dropHint) {
      const lane = laneOf(dropHint.track);
      if (lane) {
        ctx.fillStyle = 'rgba(91,156,246,0.25)';
        ctx.fillRect(0, lane.y, width, lane.h);
        const x = Math.round(xOf(dropHint.timeUs)) + 0.5;
        ctx.strokeStyle = '#5b9cf6';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, lane.y);
        ctx.lineTo(x, lane.y + lane.h);
        ctx.stroke();
        ctx.lineWidth = 1;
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
    ctx.fillText(`${(1_000_000 / usPerPx).toFixed(0)} px/s · drag clips to move, edges to trim, ruler to scrub · A detaches audio · ⌘/ctrl+wheel zoom`, 8, height - 14);
  }

  let headerKey = '';
  function renderHeaders(): void {
    const s = app.state;
    const key = JSON.stringify([s.selectedTrack, s.timeline.tracks.map((t) => [t.id, t.name, t.kind, t.visible, t.muted, t.volume])]);
    if (key === headerKey) return;
    headerKey = key;
    headers.replaceChildren();
    const ruler = el('div', { class: 'track-header ruler' }, [
      button('+V', () => app.addTrack('video'), { title: 'Add video track (T)' }),
      button('+A', () => app.addTrack('audio'), { title: 'Add audio track' }),
    ]);
    ruler.style.height = `${RULER_H}px`;
    headers.append(ruler);
    for (const lane of lanes()) {
      const t = lane.track;
      const h = el('div', { class: `track-header ${t.kind}${lane.trackIndex === s.selectedTrack ? ' selected' : ''}` });
      h.style.top = `${lane.y}px`;
      h.style.height = `${lane.h}px`;
      h.addEventListener('pointerdown', (e) => {
        if ((e.target as HTMLElement).tagName === 'BUTTON' || (e.target as HTMLElement).tagName === 'INPUT') return;
        app.selectTrack(lane.trackIndex);
      });
      const name = el('span', { class: 'track-name', text: t.name });
      const row = el('div', { class: 'track-row' }, [name]);
      if (t.kind === 'video') row.append(button(t.visible ? '👁' : '—', () => app.toggleTrackVisible(lane.trackIndex), { title: 'Toggle visibility', class: 'icon' }));
      row.append(button(t.muted ? '🔇' : '🔊', () => app.toggleTrackMuted(lane.trackIndex), { title: 'Mute audio', class: 'icon' }));
      const kindTracks = tracksOfKind(s.timeline, t.kind);
      if (kindTracks.length > 1 && kindTracks[kindTracks.length - 1]!.index === lane.trackIndex) {
        row.append(button('✕', () => app.removeTrack(lane.trackIndex), { title: 'Remove track', class: 'icon' }));
      }
      h.append(row);
      const vol = el('input', { type: 'range', min: '0', max: '2', step: '0.01', value: String(t.volume), title: `Volume ${(t.volume * 100).toFixed(0)}%` });
      vol.addEventListener('pointerdown', () => app.beginGesture());
      vol.addEventListener('input', () => app.setTrackVolume(lane.trackIndex, Number(vol.value)));
      h.append(vol);
      headers.append(h);
    }
    // The inner grid grows with the lanes; the wrapper caps it and scrolls.
    const total = lanes().reduce((m, l) => Math.max(m, l.y + l.h), RULER_H) + TRACK_GAP + 20;
    inner.style.height = `${Math.max(180, total)}px`;
  }

  function hitClip(x: number, y: number): { clip: Clip; edge: 'in' | 'out' | null; lane: Lane } | null {
    const lane = laneAtY(y);
    if (!lane) return null;
    for (const c of lane.track.clips) {
      const x0 = xOf(c.timelineStartUs);
      const x1 = xOf(clipEndUs(c));
      if (x < x0 - EDGE_PX || x > x1 + EDGE_PX) continue;
      if (Math.abs(x - x0) <= EDGE_PX) return { clip: c, edge: 'in', lane };
      if (Math.abs(x - x1) <= EDGE_PX) return { clip: c, edge: 'out', lane };
      if (x >= x0 && x <= x1) return { clip: c, edge: null, lane };
    }
    return null;
  }

  function snapped(timeUs: number, excludeClipId: string | null): number {
    return snapTime(timeUs, snapPoints(app.state.timeline, excludeClipId, app.state.playheadUs), SNAP_PX * usPerPx);
  }

  canvas.addEventListener('pointerdown', (e) => {
    const x = e.offsetX;
    const y = e.offsetY;
    canvas.setPointerCapture(e.pointerId);
    if (e.button === 1) {
      drag = { kind: 'pan', startX: x, startScroll: scrollUs };
      return;
    }
    app.linked = !e.altKey;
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
    const lane = laneAtY(y);
    if (lane) app.selectTrack(lane.trackIndex);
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
      canvas.style.cursor = next ? 'ew-resize' : hit ? 'grab' : y < RULER_H ? 'text' : 'default';
      return;
    }
    app.linked = !e.altKey;
    if (drag.kind === 'scrub') scrubTo(usOf(x));
    else if (drag.kind === 'trim') app.trimPreview(drag.clipId, drag.edge, snapped(usOf(x), drag.clipId));
    else if (drag.kind === 'move') {
      if (!drag.moved) {
        drag.moved = true;
        app.beginGesture();
        canvas.style.cursor = 'grabbing';
      }
      const lane = laneAtY(y);
      const track = lane ? lane.trackIndex : app.state.selectedTrack;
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
    app.linked = true;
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

  canvas.addEventListener('dragover', (e) => {
    e.preventDefault();
    const lane = laneAtY(e.offsetY);
    dropHint = { track: lane ? lane.trackIndex : app.state.selectedTrack, timeUs: Math.max(0, snapped(usOf(e.offsetX), null)) };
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
    if (s.playback === 'playing' && (px > width * 0.95 || px < 0)) scrollUs = Math.max(0, s.playheadUs - width * 0.1 * usPerPx);
    renderHeaders();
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

export { HEADER_W };
