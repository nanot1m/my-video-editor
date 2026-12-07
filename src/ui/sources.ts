import type { App } from '../app';
import { formatBytes, formatTimecode } from '../util/format';
import { button, el } from './dom';

export const SOURCE_MIME = 'application/x-video-editor-source';

/** Media bin: imported sources, draggable onto the timeline. */
export function createSourcesPanel(app: App): HTMLElement {
  const list = el('div', { class: 'bin-list', id: 'bin' });
  const add = button('+ Import', () => ('showOpenFilePicker' in window ? void app.openWithPicker(null) : (document.getElementById('file-input') as HTMLInputElement).click()), {
    title: 'Import media into the bin without adding it to the timeline',
  });
  const panel = el('div', { class: 'bin' }, [el('div', { class: 'bin-header' }, [el('span', { text: 'Media' }), el('span', { class: 'spacer' }), add]), list]);
  const thumbs = new Map<string, ImageBitmap | null>();
  let render = () => {};
  let lastSources: unknown = null;

  app.subscribe((s) => {
    // Metrics tick every 250 ms; rebuilding the list then would cancel an in-progress drag.
    if (s.sources === lastSources) return;
    lastSources = s.sources;
    render = () => list.replaceChildren(
      ...[...s.sources.values()].map((src) => {
        const canvas = el('canvas', { class: 'bin-thumb', width: '96', height: '54' });
        const bmp = thumbs.get(src.ref.id);
        if (bmp) canvas.getContext('2d')!.drawImage(bmp, 0, 0, 96, 54);
        else if (src.status === 'ready' && !thumbs.has(src.ref.id)) {
          thumbs.set(src.ref.id, null);
          app.media.thumbnail(src.ref.id, Math.min(1_000_000, src.ref.durationUs / 2), 54).then((b) => {
            thumbs.set(src.ref.id, b);
            render();
          });
        }
        const audioNote = !src.ref.audio
          ? src.ref.hasAudio
            ? ' · audio codec unsupported'
            : ' · no audio'
          : src.peaks && !src.peaks.data.some((v) => v > 0)
            ? ' · silent audio'
            : ` · ${src.ref.audio.codec === 'mp3' ? 'MP3' : 'AAC'}`;
        const meta = src.status === 'ready' ? `${src.ref.width}×${src.ref.height} · ${formatTimecode(src.ref.durationUs)} · ${formatBytes(src.ref.size)}${audioNote}` : (src.message ?? src.status);
        const item = el('div', { class: `bin-item ${src.status}`, title: 'Drag onto a track, or double-click to add at the playhead' }, [
          canvas,
          el('div', { class: 'bin-text' }, [el('div', { class: 'bin-name', text: src.ref.name }), el('div', { class: 'bin-meta', text: meta })]),
        ]);
        item.dataset.sourceId = src.ref.id;
        item.draggable = src.status === 'ready';
        item.addEventListener('dragstart', (e) => {
          e.dataTransfer!.setData(SOURCE_MIME, src.ref.id);
          e.dataTransfer!.effectAllowed = 'copy';
        });
        item.addEventListener('dblclick', () => app.addSourceToTrack(src.ref.id, s.selectedTrack, s.playheadUs));
        if (src.status === 'needs-permission') item.append(button('Grant access', () => void app.requestSourcePermission(src.ref.id)));
        else if (src.status === 'missing' || src.status === 'error') {
          item.append(
            button('Relink…', async () => {
              if (!('showOpenFilePicker' in window)) return;
              const [h] = await window.showOpenFilePicker({ types: [{ description: 'MP4', accept: { 'video/mp4': ['.mp4', '.m4v'] } }] });
              if (h) await app.relinkSource(src.ref.id, await h.getFile(), h);
            }),
          );
        }
        const remove = button('×', () => app.removeSource(src.ref.id), { title: 'Remove from bin', class: 'bin-remove' });
        item.append(remove);
        return item;
      }),
    );
    render();
  });
  return panel;
}
