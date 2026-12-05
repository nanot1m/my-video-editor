import type { App } from '../app';
import { button, el } from './dom';

export function createPreview(app: App): HTMLElement {
  const canvas = el('canvas');
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  const empty = el('div', { class: 'empty' }, [
    el('div', { text: 'Drop an MP4 here, or' }),
    button('Open a file', () => ('showOpenFilePicker' in window ? void app.openWithPicker() : fileInput.click())),
    el('div', { text: 'Files are read in place and never uploaded or copied.' }),
  ]);
  const wrap = el('div', { class: 'preview' }, [canvas, empty]);

  app.media.attachCanvas(canvas);
  const ro = new ResizeObserver((entries) => {
    const r = entries[0]!.contentRect;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    app.media.resize(Math.max(1, Math.round(r.width * dpr)), Math.max(1, Math.round(r.height * dpr)));
  });
  ro.observe(wrap);

  wrap.addEventListener('dragover', (e) => {
    e.preventDefault();
    wrap.classList.add('dragover');
  });
  wrap.addEventListener('dragleave', () => wrap.classList.remove('dragover'));
  wrap.addEventListener('drop', async (e) => {
    e.preventDefault();
    wrap.classList.remove('dragover');
    const items = [...(e.dataTransfer?.items ?? [])];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const handle = 'getAsFileSystemHandle' in item ? await (item as DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle | null> }).getAsFileSystemHandle() : null;
      const file = item.getAsFile();
      if (!file) continue;
      if (!/\.(mp4|m4v)$/i.test(file.name) && file.type !== 'video/mp4') {
        app.notify(`Skipped ${file.name}: only MP4 is supported`);
        continue;
      }
      await app.importFile(file, handle?.kind === 'file' ? (handle as FileSystemFileHandle) : undefined);
    }
  });
  fileInput.addEventListener('change', async () => {
    for (const f of fileInput.files ?? []) await app.importFile(f);
    fileInput.value = '';
  });
  wrap.addEventListener('click', (e) => {
    if (e.target === canvas && app.state.timeline.clips.length) app.togglePlay();
  });

  app.subscribe((s) => empty.classList.toggle('hidden', s.timeline.clips.length > 0 || s.sources.size > 0));
  return wrap;
}
