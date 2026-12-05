import type { App } from '../app';
import { button, el } from './dom';

export function createToolbar(app: App): HTMLElement {
  const name = el('input', { class: 'project-name', title: 'Project name' });
  name.addEventListener('change', () => app.rename(name.value));

  const undo = button('Undo', () => app.undo(), { title: 'Undo (⌘Z)' });
  const redo = button('Redo', () => app.redo(), { title: 'Redo (⇧⌘Z)' });
  const split = button('Split', () => app.splitAtPlayhead(), { title: 'Split at playhead (S)' });
  const del = button('Delete', () => app.deleteSelected(), { title: 'Delete selected clip (⌫)' });
  const save = button('Save', () => void app.save(), { title: 'Save project (⌘S)' });
  const exportBtn = button('Export', () => void exportVideo(app), { title: 'Export stream-copy MP4' });

  const projectsBtn = button('Projects ▾', () => void toggleProjectsMenu(app, projectsBtn));
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  const projectInput = document.getElementById('project-input') as HTMLInputElement;
  projectInput.addEventListener('change', async () => {
    const f = projectInput.files?.[0];
    if (f) await app.importProjectJson(await f.text()).catch((e) => app.notify(String(e)));
    projectInput.value = '';
  });

  const open = button('Open', () => {
    if ('showOpenFilePicker' in window) void app.openWithPicker();
    else fileInput.click();
  }, { title: 'Open MP4 (⌘O)' });

  const bar = el('div', { class: 'toolbar' }, [
    open,
    projectsBtn,
    save,
    el('span', { class: 'spacer' }),
    name,
    el('span', { class: 'spacer' }),
    undo,
    redo,
    split,
    del,
    exportBtn,
  ]);

  app.subscribe((s) => {
    if (document.activeElement !== name) name.value = s.projectName;
    undo.disabled = !app.canUndo;
    redo.disabled = !app.canRedo;
    split.disabled = s.timeline.clips.length === 0;
    del.disabled = !s.selectedClipId;
    exportBtn.disabled = s.timeline.clips.length === 0;
    save.textContent = s.dirty ? 'Save •' : 'Save';
  });
  return bar;
}

async function toggleProjectsMenu(app: App, anchor: HTMLElement): Promise<void> {
  const existing = document.querySelector('.menu');
  if (existing) {
    existing.remove();
    return;
  }
  const projects = await app.listProjects();
  const menu = el('div', { class: 'menu' });
  menu.append(
    el('button', { text: 'New project' }),
    el('button', { text: 'Export project JSON…' }),
    el('button', { text: 'Import project JSON…' }),
    el('button', { text: 'Clear OPFS index cache' }),
    el('div', { class: 'muted', text: projects.length ? 'Recent projects' : 'No saved projects' }),
  );
  const [newBtn, exportBtn, importBtn, clearBtn] = menu.querySelectorAll('button');
  newBtn!.addEventListener('click', () => app.newProject());
  exportBtn!.addEventListener('click', () => {
    const blob = new Blob([app.exportProjectJson()], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `${app.state.projectName}.videoproj.json` });
    a.click();
    URL.revokeObjectURL(a.href);
  });
  importBtn!.addEventListener('click', () => (document.getElementById('project-input') as HTMLInputElement).click());
  clearBtn!.addEventListener('click', () => {
    app.media.clearCache();
    app.notify('Index cache cleared');
  });
  for (const p of projects) {
    const b = el('button', { text: `${p.name} — ${new Date(p.updatedAt).toLocaleString()}` });
    b.addEventListener('click', () => void app.openProject(p.id));
    menu.append(b);
  }
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 4}px`;
  document.body.append(menu);
  const close = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node) || (ev.target as HTMLElement).tagName === 'BUTTON') {
      menu.remove();
      document.removeEventListener('mousedown', close, true);
    }
  };
  setTimeout(() => document.addEventListener('mousedown', close, true));
}

async function exportVideo(app: App): Promise<void> {
  if (!('showSaveFilePicker' in window)) {
    alert('Export needs the File System Access API (Chrome).');
    return;
  }
  let plan: { warnings: string[]; estimatedBytes: number };
  try {
    plan = await app.media.planExport(app.state.timeline);
  } catch (e) {
    alert(`Cannot export this timeline with stream copy:\n\n${(e as Error).message}`);
    return;
  }
  const mib = (plan.estimatedBytes / 1048576).toFixed(1);
  const summary = `Stream-copy export, about ${mib} MiB.` + (plan.warnings.length ? `\n\n${plan.warnings.join('\n')}` : '');
  if (!confirm(`${summary}\n\nContinue?`)) return;
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: `${app.state.projectName}.mp4`,
      types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }],
    });
    app.notify('Exporting… the file stays empty until the export completes.');
    const r = await app.media.export(handle, app.state.timeline, (f, m) => app.notify(`Exporting ${(f * 100).toFixed(0)}% (${m})`));
    app.notify(`Exported ${(r.bytes / 1048576).toFixed(1)} MiB to ${handle.name}`);
  } catch (e) {
    if ((e as DOMException).name === 'AbortError') return;
    console.error(e);
    alert(`Export failed:\n\n${(e as Error).message}`);
    app.notify(`Export failed: ${(e as Error).message}`);
  }
}
