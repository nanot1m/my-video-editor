import type { App } from '../app';
import { formatBytes } from '../util/format';
import { button, el } from './dom';

export function createStatusBar(app: App, toggleDiagnostics: () => void): HTMLElement {
  const fps = el('span', { class: 'metric' });
  const buffer = el('span', { class: 'metric' });
  const mem = el('span', { class: 'metric' });
  const queue = el('span', { class: 'metric' });
  const notice = el('span', { class: 'notice', id: 'notice' });
  const sources = el('span', { class: 'sources', id: 'sources' });
  const diag = button('Diagnostics', toggleDiagnostics, { title: 'Toggle diagnostics panel (D)' });
  const update = button('Update available: reload', () => app.applyUpdate?.(), { class: 'primary hidden' });
  const bar = el('div', { class: 'statusbar' }, [fps, buffer, mem, queue, notice, sources, update, diag]);

  app.subscribe((s) => {
    const m = s.metrics;
    fps.innerHTML = `FPS <b>${m?.fps ?? 0}</b> (dropped ${m?.droppedFrames ?? 0})`;
    buffer.innerHTML = `Buffer <b>${m?.decodedQueueSize ?? 0}</b> frames`;
    mem.innerHTML = `Memory <b>${formatBytes((m?.jsBufferBytesEstimate ?? 0) + (m?.decodedQueueBytesEstimate ?? 0))}</b>`;
    queue.innerHTML = `Decode queue <b>${m?.decodeQueueSize ?? 0}</b>`;
    update.classList.toggle('hidden', !s.updateReady);
    notice.textContent = s.notice ?? '';
    notice.title = s.notice ?? '';
    sources.replaceChildren(
      ...[...s.sources.values()].map((src) => {
        const chip = el('span', { class: `source-chip ${src.status}`, title: src.message ?? src.ref.name }, [src.ref.name]);
        if (src.status === 'needs-permission') chip.append(button('Grant access', () => void app.requestSourcePermission(src.ref.id)));
        else if (src.status === 'missing' || src.status === 'error') {
          chip.append(
            button('Relink…', async () => {
              if (!('showOpenFilePicker' in window)) return;
              const [h] = await window.showOpenFilePicker({ types: [{ description: 'MP4', accept: { 'video/mp4': ['.mp4', '.m4v'] } }] });
              if (h) await app.relinkSource(src.ref.id, await h.getFile(), h);
            }),
          );
        } else if (src.status === 'loading') chip.append('…');
        return chip;
      }),
    );
  });
  return bar;
}
