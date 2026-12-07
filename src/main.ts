import { registerSW } from 'virtual:pwa-register';
import { App } from './app';
import { createDiagnostics } from './ui/diagnostics';
import { createPreview } from './ui/preview';
import { createSourcesPanel } from './ui/sources';
import { createStatusBar } from './ui/statusbar';
import { createTimeline } from './ui/timeline';
import { createToolbar } from './ui/toolbar';
import { createTransport } from './ui/transport';
import { timelineDurationUs } from './timeline/model';

const app = new App();
const root = document.getElementById('app')!;
const diagnostics = createDiagnostics(app);
const toggleDiag = () => diagnostics.classList.toggle('hidden');
const preview = createPreview(app);
preview.append(diagnostics);
const timeline = createTimeline(app);
const middle = document.createElement('div');
middle.className = 'middle';
middle.append(createSourcesPanel(app), preview);
root.append(createToolbar(app), middle, createTransport(app), timeline, createStatusBar(app, toggleDiag));

document.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
  if (document.querySelector('.menu')) return;
  const mod = e.metaKey || e.ctrlKey;
  const s = app.state;
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    e.shiftKey ? app.redo() : app.undo();
  } else if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault();
    void app.save();
  } else if (mod && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    void app.openWithPicker();
  } else if (e.key === ' ') {
    e.preventDefault();
    app.togglePlay();
  } else if (e.key === 's' || e.key === 'S') {
    app.splitAtPlayhead();
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    app.deleteSelected(e.shiftKey);
  } else if (e.key === 'a' || e.key === 'A') {
    app.detachSelectedAudio();
  } else if (e.key === 't') {
    app.addTrack('video');
  } else if (e.key === 'T') {
    app.addTrack('audio');
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    e.shiftKey ? app.seek(s.playheadUs - 1_000_000) : app.step(-1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    e.shiftKey ? app.seek(s.playheadUs + 1_000_000) : app.step(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    app.selectTrack(s.selectedTrack + 1);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    app.selectTrack(s.selectedTrack - 1);
  } else if (e.key === 'Home') {
    app.seek(0);
  } else if (e.key === 'End') {
    app.seek(timelineDurationUs(s.timeline));
  } else if (e.key === 'd' || e.key === 'D') {
    toggleDiag();
  } else if (e.key === '=' || e.key === '+') {
    timeline.zoomBy(0.7);
  } else if (e.key === '-') {
    timeline.zoomBy(1 / 0.7);
  } else if (e.key === 'f' || e.key === 'F') {
    timeline.fit();
  } else if (e.key === 'Escape') {
    app.selectClip(null);
  }
});

window.addEventListener('beforeunload', (e) => {
  if (app.state.dirty) e.preventDefault();
});

const lq = (window as Window & { launchQueue?: { setConsumer(cb: (p: { files: FileSystemFileHandle[] }) => void): void } }).launchQueue;
lq?.setConsumer(async (params) => {
  for (const h of params.files) await app.importFile(await h.getFile(), h);
});

// Never reload under the user; they apply updates from the status bar.
const updateSW = registerSW({
  immediate: true,
  onNeedRefresh: () => app.offerUpdate(() => void updateSW(true)),
});

void app.loadLastProject().catch(() => {});

// Automation hook for browser tests.
(window as Window & { __app?: App }).__app = app;
