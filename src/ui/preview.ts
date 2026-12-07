import type { App } from '../app';
import { activeClipsAt } from '../timeline/mapping';
import { timelineDurationUs, type Clip, type Transform } from '../timeline/model';
import { button, el } from './dom';
import { SOURCE_MIME } from './sources';

type Handle = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'e' | 'w';
const HANDLES: Handle[] = ['nw', 'ne', 'sw', 'se', 'n', 's', 'e', 'w'];
const HANDLE_PX = 8;

interface Drag {
  clipId: string;
  mode: 'move' | Handle;
  startX: number;
  startY: number;
  start: Transform;
  aspect: number;
}

/**
 * Preview: the worker draws video into the OffscreenCanvas; a transparent overlay canvas on top draws
 * selection handles and takes pointer input to move/scale the selected clip in project pixels.
 */
export function createPreview(app: App): HTMLElement {
  const canvas = el('canvas');
  const overlay = el('canvas', { class: 'overlay', id: 'overlay' });
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  const empty = el('div', { class: 'empty' }, [
    el('div', { text: 'Drop an MP4 here, or' }),
    button('Open a file', () => ('showOpenFilePicker' in window ? void app.openWithPicker() : fileInput.click())),
    el('div', { text: 'Files are read in place and never uploaded or copied.' }),
  ]);
  const wrap = el('div', { class: 'preview' }, [canvas, overlay, empty]);
  const octx = overlay.getContext('2d')!;
  let cssW = 0;
  let cssH = 0;
  let drag: Drag | null = null;

  app.media.attachCanvas(canvas);
  const ro = new ResizeObserver((entries) => {
    const r = entries[0]!.contentRect;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cssW = r.width;
    cssH = r.height;
    app.media.resize(Math.max(1, Math.round(r.width * dpr)), Math.max(1, Math.round(r.height * dpr)));
    overlay.width = Math.round(r.width * dpr);
    overlay.height = Math.round(r.height * dpr);
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawOverlay();
  });
  ro.observe(wrap);

  /** Mapping between project pixels and CSS pixels on the overlay (same letterbox math as the compositor). */
  function frame() {
    const c = app.state.timeline.canvas;
    const scale = Math.min(cssW / c.width, cssH / c.height);
    return { scale, ox: (cssW - c.width * scale) / 2, oy: (cssH - c.height * scale) / 2 };
  }

  function toProject(x: number, y: number) {
    const f = frame();
    return { x: (x - f.ox) / f.scale, y: (y - f.oy) / f.scale };
  }

  function selected(): Clip | null {
    const id = app.state.selectedClipId;
    if (!id) return null;
    for (const t of app.state.timeline.tracks) {
      const c = t.clips.find((cl) => cl.id === id);
      if (c) return c;
    }
    return null;
  }

  function handleRects(t: Transform): Array<{ h: Handle; x: number; y: number }> {
    const f = frame();
    const x0 = f.ox + t.x * f.scale;
    const y0 = f.oy + t.y * f.scale;
    const x1 = x0 + t.width * f.scale;
    const y1 = y0 + t.height * f.scale;
    const mx = (x0 + x1) / 2;
    const my = (y0 + y1) / 2;
    const pos: Record<Handle, [number, number]> = { nw: [x0, y0], ne: [x1, y0], sw: [x0, y1], se: [x1, y1], n: [mx, y0], s: [mx, y1], e: [x1, my], w: [x0, my] };
    return HANDLES.map((h) => ({ h, x: pos[h][0], y: pos[h][1] }));
  }

  function drawOverlay(): void {
    octx.clearRect(0, 0, cssW, cssH);
    const s = app.state;
    const f = frame();
    const active = activeClipsAt(s.timeline, hitTimeUs());
    for (const a of active) {
      const t = a.clip.transform;
      const sel = a.clip.id === s.selectedClipId;
      if (!sel) continue;
      octx.strokeStyle = '#5b9cf6';
      octx.lineWidth = 2;
      octx.strokeRect(f.ox + t.x * f.scale, f.oy + t.y * f.scale, t.width * f.scale, t.height * f.scale);
      octx.fillStyle = '#fff';
      octx.strokeStyle = '#1a3b61';
      octx.lineWidth = 1;
      for (const r of handleRects(t)) {
        octx.fillRect(r.x - HANDLE_PX / 2, r.y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
        octx.strokeRect(r.x - HANDLE_PX / 2 + 0.5, r.y - HANDLE_PX / 2 + 0.5, HANDLE_PX - 1, HANDLE_PX - 1);
      }
      octx.fillStyle = 'rgba(0,0,0,0.6)';
      octx.font = '11px ui-monospace, Menlo, monospace';
      const label = `${Math.round(t.x)},${Math.round(t.y)}  ${Math.round(t.width)}×${Math.round(t.height)}`;
      octx.fillRect(f.ox + t.x * f.scale, f.oy + t.y * f.scale - 16, octx.measureText(label).width + 8, 14);
      octx.fillStyle = '#fff';
      octx.fillText(label, f.ox + t.x * f.scale + 4, f.oy + t.y * f.scale - 5);
    }
  }

  function hitHandle(x: number, y: number, t: Transform): Handle | null {
    for (const r of handleRects(t)) if (Math.abs(x - r.x) <= HANDLE_PX && Math.abs(y - r.y) <= HANDLE_PX) return r.h;
    return null;
  }

  /** At the timeline's end the last frame is still shown, so hit-test just inside it. */
  function hitTimeUs(): number {
    const dur = timelineDurationUs(app.state.timeline);
    return Math.min(app.state.playheadUs, Math.max(0, dur - 1));
  }

  function hitClip(x: number, y: number): Clip | null {
    const p = toProject(x, y);
    const active = activeClipsAt(app.state.timeline, hitTimeUs());
    for (let i = active.length - 1; i >= 0; i--) {
      const t = active[i]!.clip.transform;
      if (p.x >= t.x && p.x <= t.x + t.width && p.y >= t.y && p.y <= t.y + t.height) return active[i]!.clip;
    }
    return null;
  }

  overlay.addEventListener('pointerdown', (e) => {
    const x = e.offsetX;
    const y = e.offsetY;
    const sel = selected();
    const handle = sel ? hitHandle(x, y, sel.transform) : null;
    if (sel && handle) {
      drag = { clipId: sel.id, mode: handle, startX: x, startY: y, start: { ...sel.transform }, aspect: sel.transform.width / sel.transform.height };
    } else {
      const hit = hitClip(x, y);
      app.selectClip(hit?.id ?? null);
      if (!hit) return;
      drag = { clipId: hit.id, mode: 'move', startX: x, startY: y, start: { ...hit.transform }, aspect: hit.transform.width / hit.transform.height };
    }
    overlay.setPointerCapture(e.pointerId);
    app.beginGesture();
  });

  overlay.addEventListener('pointermove', (e) => {
    const x = e.offsetX;
    const y = e.offsetY;
    if (!drag) {
      const sel = selected();
      const h = sel ? hitHandle(x, y, sel.transform) : null;
      overlay.style.cursor = h ? `${h}-resize` : hitClip(x, y) ? 'move' : 'default';
      return;
    }
    const f = frame();
    const dx = (x - drag.startX) / f.scale;
    const dy = (y - drag.startY) / f.scale;
    const s = drag.start;
    let t: Transform;
    if (drag.mode === 'move') {
      t = { ...s, x: Math.round(s.x + dx), y: Math.round(s.y + dy) };
    } else {
      let { x: nx, y: ny, width: w, height: h } = s;
      const m = drag.mode;
      if (m.includes('e')) w = s.width + dx;
      if (m.includes('s')) h = s.height + dy;
      if (m.includes('w')) {
        w = s.width - dx;
        nx = s.x + dx;
      }
      if (m.includes('n')) {
        h = s.height - dy;
        ny = s.y + dy;
      }
      const corner = m.length === 2;
      if (corner !== e.shiftKey) {
        // Corners keep aspect (Shift frees them); edges are free (Shift locks them).
        if (m === 'n' || m === 's' || Math.abs(dx) < Math.abs(dy) * drag.aspect) w = h * drag.aspect;
        else h = w / drag.aspect;
        if (m.includes('w')) nx = s.x + s.width - w;
        if (m.includes('n')) ny = s.y + s.height - h;
      }
      w = Math.max(16, w);
      h = Math.max(16, h);
      t = { ...s, x: Math.round(nx), y: Math.round(ny), width: Math.round(w), height: Math.round(h) };
    }
    app.transformPreview(drag.clipId, t);
  });

  const endDrag = () => {
    drag = null;
  };
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);
  overlay.addEventListener('dblclick', () => {
    if (timelineDurationUs(app.state.timeline) && !selected()) app.togglePlay();
  });

  wrap.addEventListener('dragover', (e) => {
    e.preventDefault();
    wrap.classList.add('dragover');
  });
  wrap.addEventListener('dragleave', () => wrap.classList.remove('dragover'));
  wrap.addEventListener('drop', async (e) => {
    e.preventDefault();
    wrap.classList.remove('dragover');
    const sourceId = e.dataTransfer?.getData(SOURCE_MIME);
    if (sourceId) {
      app.addSourceToTrack(sourceId, app.state.selectedTrack, app.state.playheadUs);
      return;
    }
    await importDroppedFiles(app, e.dataTransfer, 'auto');
  });
  fileInput.addEventListener('change', async () => {
    for (const f of fileInput.files ?? []) await app.importFile(f);
    fileInput.value = '';
  });

  app.subscribe((s) => {
    empty.classList.toggle('hidden', timelineDurationUs(s.timeline) > 0 || s.sources.size > 0);
    drawOverlay();
  });
  return wrap;
}

export async function importDroppedFiles(app: App, dt: DataTransfer | null, place: { track: number; atUs?: number } | 'auto'): Promise<void> {
  const items = [...(dt?.items ?? [])];
  let at = place === 'auto' ? undefined : place.atUs;
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const handle = 'getAsFileSystemHandle' in item ? await (item as DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle | null> }).getAsFileSystemHandle() : null;
    const file = item.getAsFile();
    if (!file) continue;
    if (!/\.(mp4|m4v)$/i.test(file.name) && file.type !== 'video/mp4') {
      app.notify(`Skipped ${file.name}: only MP4 is supported`);
      continue;
    }
    const target = place === 'auto' ? 'auto' : { track: place.track, ...(at === undefined ? {} : { atUs: at }) };
    const id = await app.importFile(file, handle?.kind === 'file' ? (handle as FileSystemFileHandle) : undefined, target);
    if (id && at !== undefined) at += app.state.sources.get(id)?.ref.durationUs ?? 0;
  }
}
