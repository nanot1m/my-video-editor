import { MediaClient, type OpenedSource } from './media/MediaClient';
import type { Metrics, PlaybackState } from './media/worker/protocol';
import { History } from './timeline/history';
import { newId, timelineDurationUs, type SourceRef, type Timeline } from './timeline/model';
import { appendClip, deleteClip, deleteRange, splitAt, trimClip, type TrimEdge } from './timeline/ops';
import { clipIndexAt } from './timeline/mapping';
import {
  fromPortable,
  getMeta,
  listProjects,
  loadHandle,
  loadProject,
  saveHandle,
  saveProject,
  setMeta,
  toPortable,
  type ProjectRecord,
} from './persistence/db';
import { MediaError } from './util/errors';

export type SourceStatus = 'ready' | 'loading' | 'needs-permission' | 'missing' | 'changed' | 'error';

export interface LoadedSource {
  ref: SourceRef;
  status: SourceStatus;
  handle?: FileSystemFileHandle;
  file?: File;
  keyframePtsUs?: Float64Array;
  message?: string;
}

export interface AppState {
  projectId: string;
  projectName: string;
  timeline: Timeline;
  sources: Map<string, LoadedSource>;
  playheadUs: number;
  playback: PlaybackState;
  selectedClipId: string | null;
  metrics: Metrics | null;
  dirty: boolean;
  notice: string | null;
  updateReady: boolean;
}

type Listener = (s: AppState) => void;

export class App {
  readonly media = new MediaClient();
  private history = new History<Timeline>({ clips: [] });
  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  state: AppState = {
    projectId: newId(),
    projectName: 'Untitled',
    timeline: { clips: [] },
    sources: new Map(),
    playheadUs: 0,
    playback: 'idle',
    selectedClipId: null,
    metrics: null,
    dirty: false,
    notice: null,
    updateReady: false,
  };
  applyUpdate: (() => void) | null = null;

  constructor() {
    this.media.on('status', (state, timeUs) => this.update({ playback: state, playheadUs: timeUs }));
    this.media.on('time', (timeUs) => this.update({ playheadUs: timeUs }));
    this.media.on('metrics', (metrics) => this.update({ metrics }));
    this.media.on('error', (code, message) => this.notify(`${code}: ${message}`));
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    l(this.state);
    return () => this.listeners.delete(l);
  }

  private update(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  notify(notice: string | null): void {
    this.update({ notice });
  }

  offerUpdate(apply: () => void): void {
    this.applyUpdate = apply;
    this.update({ updateReady: true });
  }

  async importFile(file: File, handle?: FileSystemFileHandle): Promise<string | null> {
    const id = newId();
    const ref: SourceRef = {
      id,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      durationUs: 0,
      width: 0,
      height: 0,
      codec: '',
    };
    const sources = new Map(this.state.sources);
    const entry: LoadedSource = { ref, status: 'loading', file };
    if (handle) entry.handle = handle;
    sources.set(id, entry);
    this.update({ sources, notice: `Indexing ${file.name}…` });
    try {
      const opened = await this.media.open(id, file);
      this.applyOpened(id, opened);
      if (handle) void saveHandle(id, handle);
      this.commit(appendClip(this.state.timeline, id, opened.info.durationUs));
      this.notify(
        `${file.name}: ${opened.info.width}x${opened.info.height} ${opened.info.codec}, ${opened.info.nbSamples} frames, ` +
          `indexed in ${opened.info.parseMs.toFixed(0)} ms reading ${(opened.info.bytesReadForMetadata / 1024).toFixed(0)} KiB` +
          (opened.info.indexFromCache ? ' (from cache)' : ''),
      );
      return id;
    } catch (e) {
      const msg = e instanceof MediaError ? `${e.code}: ${e.message}` : String(e);
      const s = new Map(this.state.sources);
      s.set(id, { ref, status: 'error', message: msg });
      this.update({ sources: s, notice: `Failed to open ${file.name}: ${msg}` });
      return null;
    }
  }

  private applyOpened(id: string, opened: OpenedSource): void {
    const sources = new Map(this.state.sources);
    const prev = sources.get(id);
    if (!prev) return;
    const ref: SourceRef = {
      ...prev.ref,
      durationUs: opened.info.durationUs,
      width: opened.info.width,
      height: opened.info.height,
      codec: opened.info.codec,
      size: opened.info.size,
      lastModified: opened.info.lastModified,
    };
    sources.set(id, { ...prev, ref, status: 'ready', keyframePtsUs: opened.keyframePtsUs });
    this.update({ sources });
  }

  async openWithPicker(): Promise<void> {
    if (!('showOpenFilePicker' in window)) {
      this.notify('File System Access API is unavailable; use drag-and-drop or the file input.');
      return;
    }
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4', '.m4v'] } }],
      });
      for (const h of handles) await this.importFile(await h.getFile(), h);
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') this.notify(String(e));
    }
  }

  async relinkSource(sourceId: string, file: File, handle?: FileSystemFileHandle): Promise<void> {
    const prev = this.state.sources.get(sourceId);
    if (!prev) return;
    const sources = new Map(this.state.sources);
    const changed = file.size !== prev.ref.size || file.lastModified !== prev.ref.lastModified;
    const entry: LoadedSource = { ...prev, status: 'loading', file };
    if (handle) entry.handle = handle;
    sources.set(sourceId, entry);
    this.update({ sources });
    try {
      const opened = await this.media.open(sourceId, file);
      this.applyOpened(sourceId, opened);
      if (handle) void saveHandle(sourceId, handle);
      if (changed) this.notify(`${file.name} changed on disk since the project was saved; re-indexed.`);
      this.media.setTimeline(this.state.timeline);
    } catch (e) {
      const s = new Map(this.state.sources);
      s.set(sourceId, { ...prev, status: 'error', message: String(e) });
      this.update({ sources: s });
    }
  }

  async requestSourcePermission(sourceId: string): Promise<void> {
    const src = this.state.sources.get(sourceId);
    if (!src?.handle) return;
    const perm = await src.handle.requestPermission({ mode: 'read' });
    if (perm !== 'granted') {
      this.notify('Permission denied');
      return;
    }
    await this.loadFromHandle(sourceId, src.handle);
  }

  private async loadFromHandle(sourceId: string, handle: FileSystemFileHandle): Promise<void> {
    try {
      const file = await handle.getFile();
      await this.relinkSource(sourceId, file, handle);
    } catch (e) {
      const sources = new Map(this.state.sources);
      const prev = sources.get(sourceId);
      if (prev) sources.set(sourceId, { ...prev, status: 'missing', message: (e as Error).message });
      this.update({ sources });
    }
  }

  private commit(t: Timeline): void {
    if (t === this.state.timeline) return;
    this.history.push(t);
    this.applyTimeline(t);
  }

  private applyTimeline(t: Timeline): void {
    const dur = timelineDurationUs(t);
    const selected = this.state.selectedClipId && t.clips.some((c) => c.id === this.state.selectedClipId) ? this.state.selectedClipId : null;
    this.update({ timeline: t, dirty: true, selectedClipId: selected, playheadUs: Math.min(this.state.playheadUs, dur) });
    this.media.setTimeline(t);
    this.scheduleSave();
  }

  splitAtPlayhead(): void {
    const t = splitAt(this.state.timeline, this.state.playheadUs);
    if (t === this.state.timeline) return;
    this.commit(t);
    const i = clipIndexAt(t, this.state.playheadUs);
    this.update({ selectedClipId: t.clips[i]?.id ?? null });
  }

  deleteSelected(): void {
    if (!this.state.selectedClipId) return;
    this.commit(deleteClip(this.state.timeline, this.state.selectedClipId));
  }

  deleteRange(startUs: number, endUs: number): void {
    this.commit(deleteRange(this.state.timeline, startUs, endUs));
  }

  /** Live trim during a drag: replaces the current state without an undo step. */
  trimPreview(clipId: string, edge: TrimEdge, newTimelineUs: number): void {
    const clip = this.state.timeline.clips.find((c) => c.id === clipId);
    const src = clip && this.state.sources.get(clip.sourceId);
    if (!clip || !src) return;
    const t = trimClip(this.state.timeline, clipId, edge, newTimelineUs, src.ref.durationUs);
    if (t === this.state.timeline) return;
    this.history.replace(t);
    this.applyTimeline(t);
  }

  beginTrim(): void {
    this.history.push(this.state.timeline);
  }

  undo(): void {
    this.applyTimeline(this.history.undo());
  }

  redo(): void {
    this.applyTimeline(this.history.redo());
  }

  get canUndo(): boolean {
    return this.history.canUndo;
  }

  get canRedo(): boolean {
    return this.history.canRedo;
  }

  selectClip(id: string | null): void {
    this.update({ selectedClipId: id });
  }

  seek(timeUs: number): void {
    const t = Math.max(0, Math.min(timelineDurationUs(this.state.timeline), timeUs));
    this.update({ playheadUs: t });
    this.media.seek(t);
  }

  togglePlay(): void {
    if (this.state.playback === 'playing' || this.state.playback === 'buffering') this.media.pause();
    else this.media.play();
  }

  step(frames: number): void {
    this.media.step(frames);
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 800);
  }

  toRecord(): ProjectRecord {
    return {
      id: this.state.projectId,
      name: this.state.projectName,
      timeline: this.state.timeline,
      sources: [...this.state.sources.values()].map((s) => s.ref),
      playheadUs: this.state.playheadUs,
      updatedAt: Date.now(),
    };
  }

  async save(): Promise<void> {
    await saveProject(this.toRecord());
    await setMeta('lastProject', this.state.projectId);
    this.update({ dirty: false });
  }

  async listProjects(): Promise<ProjectRecord[]> {
    return listProjects();
  }

  async loadLastProject(): Promise<boolean> {
    const id = await getMeta('lastProject');
    if (!id) return false;
    const rec = await loadProject(id);
    if (!rec) return false;
    await this.loadRecord(rec);
    return true;
  }

  async openProject(id: string): Promise<void> {
    const rec = await loadProject(id);
    if (rec) await this.loadRecord(rec);
  }

  async loadRecord(rec: ProjectRecord): Promise<void> {
    for (const id of this.state.sources.keys()) this.media.close(id);
    const sources = new Map<string, LoadedSource>();
    for (const ref of rec.sources) sources.set(ref.id, { ref, status: 'needs-permission' });
    this.history.reset(rec.timeline);
    this.update({
      projectId: rec.id,
      projectName: rec.name,
      timeline: rec.timeline,
      sources,
      playheadUs: rec.playheadUs,
      selectedClipId: null,
      dirty: false,
    });
    this.media.setTimeline(rec.timeline);
    await setMeta('lastProject', rec.id);
    for (const ref of rec.sources) {
      const handle = await loadHandle(ref.id);
      if (!handle) {
        this.setSourceStatus(ref.id, 'missing', 'No stored file handle; relink the file.');
        continue;
      }
      const s = new Map(this.state.sources);
      s.set(ref.id, { ...s.get(ref.id)!, handle });
      this.update({ sources: s });
      const perm = await handle.queryPermission({ mode: 'read' });
      if (perm === 'granted') await this.loadFromHandle(ref.id, handle);
      else this.setSourceStatus(ref.id, 'needs-permission', 'Click to grant read access');
    }
    this.media.seek(rec.playheadUs);
  }

  private setSourceStatus(id: string, status: SourceStatus, message?: string): void {
    const sources = new Map(this.state.sources);
    const prev = sources.get(id);
    if (!prev) return;
    const next: LoadedSource = { ...prev, status };
    if (message !== undefined) next.message = message;
    sources.set(id, next);
    this.update({ sources });
  }

  newProject(): void {
    for (const id of this.state.sources.keys()) this.media.close(id);
    this.history.reset({ clips: [] });
    this.update({
      projectId: newId(),
      projectName: 'Untitled',
      timeline: { clips: [] },
      sources: new Map(),
      playheadUs: 0,
      selectedClipId: null,
      dirty: false,
    });
    this.media.setTimeline({ clips: [] });
  }

  rename(name: string): void {
    this.update({ projectName: name, dirty: true });
    this.scheduleSave();
  }

  exportProjectJson(): string {
    return JSON.stringify(toPortable(this.toRecord()), null, 2);
  }

  async importProjectJson(text: string): Promise<void> {
    const p = fromPortable(JSON.parse(text));
    const rec: ProjectRecord = { id: newId(), name: p.name, timeline: p.timeline, sources: p.sources, playheadUs: 0, updatedAt: Date.now() };
    await saveProject(rec);
    await this.loadRecord(rec);
    this.notify('Project imported. Relink each source file to continue.');
  }

  sourcesNeedingAttention(): LoadedSource[] {
    return [...this.state.sources.values()].filter((s) => s.status !== 'ready' && s.status !== 'loading');
  }
}
