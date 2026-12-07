import type { App } from '../app';
import { CANVAS_PRESETS, findClip, timelineDurationUs } from '../timeline/model';
import { button, el } from './dom';

export function createToolbar(app: App): HTMLElement {
  const name = el('input', { class: 'project-name', title: 'Project name' });
  name.addEventListener('change', () => app.rename(name.value));

  const undo = button('Undo', () => app.undo(), { title: 'Undo (⌘Z)' });
  const redo = button('Redo', () => app.redo(), { title: 'Redo (⇧⌘Z)' });
  const split = button('Split', () => app.splitAtPlayhead(), { title: 'Split at playhead (S)' });
  const del = button('Delete', () => app.deleteSelected(false), { title: 'Delete selected clip, leave a gap (⌫). Shift+⌫ ripples.' });
  const detach = button('Detach audio', () => app.detachSelectedAudio(), { title: 'Move the clip’s audio to an audio lane (A)', id: 'detach-audio' });
  const save = button('Save', () => void app.save(), { title: 'Save project (⌘S)' });
  const exportBtn = button('Export', () => void exportVideo(app), { title: 'Export MP4' });
  const canvasBtn = button('Canvas', () => toggleCanvasMenu(app, canvasBtn), { title: 'Project canvas size and frame rate', id: 'canvas-button' });
  const projectsBtn = button('Projects ▾', () => void toggleProjectsMenu(app, projectsBtn));
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  const projectInput = document.getElementById('project-input') as HTMLInputElement;
  projectInput.addEventListener('change', async () => {
    const f = projectInput.files?.[0];
    if (f) await app.importProjectJson(await f.text()).catch((e) => app.notify(String(e)));
    projectInput.value = '';
  });
  const open = button('Open', () => ('showOpenFilePicker' in window ? void app.openWithPicker() : fileInput.click()), { title: 'Open MP4 and add to the selected track (⌘O)' });

  const bar = el('div', { class: 'toolbar' }, [
    open,
    projectsBtn,
    save,
    canvasBtn,
    el('span', { class: 'spacer' }),
    name,
    el('span', { class: 'spacer' }),
    undo,
    redo,
    split,
    del,
    detach,
    exportBtn,
  ]);

  app.subscribe((s) => {
    if (document.activeElement !== name) name.value = s.projectName;
    undo.disabled = !app.canUndo;
    redo.disabled = !app.canRedo;
    const empty = timelineDurationUs(s.timeline) === 0;
    split.disabled = empty;
    del.disabled = !s.selectedClipId;
    const sel = s.selectedClipId ? findClip(s.timeline, s.selectedClipId) : null;
    detach.disabled = !(sel && sel.track.kind === 'video' && sel.clip.attachedAudio && s.sources.get(sel.clip.sourceId)?.ref.audio);
    exportBtn.disabled = empty;
    save.textContent = s.dirty ? 'Save •' : 'Save';
    canvasBtn.textContent = `${s.timeline.canvas.width}×${s.timeline.canvas.height} @ ${s.timeline.canvas.fps} ▾`;
  });
  return bar;
}

function closeMenus(): void {
  document.querySelectorAll('.menu').forEach((m) => m.remove());
}

function openMenu(anchor: HTMLElement, menu: HTMLElement): void {
  closeMenus();
  menu.setAttribute('role', 'menu');
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 4}px`;
  document.body.append(menu);
  const items = () => [...menu.querySelectorAll('button')];
  for (const b of items()) b.setAttribute('role', 'menuitem');
  const dismiss = () => {
    menu.remove();
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', keys, true);
    anchor.focus();
  };
  const outside = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) dismiss();
  };
  // Items act on click, so dismissal must wait until after the click has dispatched.
  menu.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).closest('button')) setTimeout(dismiss);
  });
  const keys = (ev: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (n: number) => list[(n + list.length) % list.length]?.focus();
    if (ev.key === 'ArrowDown') focus(i + 1);
    else if (ev.key === 'ArrowUp') focus(i - 1);
    else if (ev.key === 'Home') focus(0);
    else if (ev.key === 'End') focus(list.length - 1);
    else if (ev.key === 'Escape') dismiss();
    else if (ev.key === 'Tab') dismiss();
    else return;
    ev.preventDefault();
    ev.stopPropagation();
  };
  document.addEventListener('keydown', keys, true);
  setTimeout(() => document.addEventListener('mousedown', outside, true));
  (items().find((b) => b.textContent?.includes('✓')) ?? items()[0])?.focus();
}

function toggleCanvasMenu(app: App, anchor: HTMLElement): void {
  if (document.querySelector('.menu')) {
    closeMenus();
    return;
  }
  const c = app.state.timeline.canvas;
  const menu = el('div', { class: 'menu', id: 'canvas-menu' });
  menu.append(el('div', { class: 'muted', text: 'Canvas size' }));
  for (const p of CANVAS_PRESETS) {
    const b = el('button', { text: `${p.label}${p.width === c.width && p.height === c.height ? ' ✓' : ''}` });
    b.addEventListener('click', () => app.setCanvasSettings({ ...c, width: p.width, height: p.height }));
    menu.append(b);
  }
  const custom = el('button', { text: 'Custom…' });
  custom.addEventListener('click', () => {
    const v = prompt('Canvas size (width×height)', `${c.width}x${c.height}`);
    const m = v && /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(v);
    if (!m) return;
    const w = Math.max(16, Math.min(7680, Number(m[1]) & ~1));
    const h = Math.max(16, Math.min(4320, Number(m[2]) & ~1));
    app.setCanvasSettings({ ...c, width: w, height: h });
  });
  menu.append(custom, el('div', { class: 'muted', text: 'Frame rate' }));
  for (const fps of [24, 25, 30, 50, 60]) {
    const b = el('button', { text: `${fps} fps${fps === c.fps ? ' ✓' : ''}` });
    b.addEventListener('click', () => app.setCanvasSettings({ ...c, fps }));
    menu.append(b);
  }
  openMenu(anchor, menu);
}

async function toggleProjectsMenu(app: App, anchor: HTMLElement): Promise<void> {
  if (document.querySelector('.menu')) {
    closeMenus();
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
  openMenu(anchor, menu);
}

async function exportVideo(app: App): Promise<void> {
  if (!('showSaveFilePicker' in window)) {
    alert('Export needs the File System Access API (Chrome).');
    return;
  }
  let plan: Awaited<ReturnType<App['media']['planExport']>>;
  try {
    plan = await app.media.planExport(app.state.timeline);
  } catch (e) {
    alert(`Cannot export this timeline:\n\n${(e as Error).message}`);
    return;
  }
  const mib = (plan.estimatedBytes / 1048576).toFixed(1);
  const head = plan.mode === 'copy' ? `Stream copy (exact source bytes, no re-encode), about ${mib} MiB.` : `Re-encode (composited), roughly ${mib} MiB.`;
  const summary = head + (plan.warnings.length ? `\n\n${plan.warnings.join('\n')}` : '');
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
