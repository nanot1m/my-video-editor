import { MediaClient, type OpenedSource } from './media/MediaClient';
import { AudioOutput } from './media/AudioOutput';
import type { Metrics, PlaybackState } from './media/worker/protocol';
import { History } from './timeline/history';
import {
  emptyTimeline,
  findClip,
  newId,
  timelineDurationUs,
  type CanvasSettings,
  type SourceRef,
  type Timeline,
  type Transform,
} from './timeline/model';
import {
  attachMissingAudio,
  addSourceClips,
  detachAudio,
  setClipAudio,
  addTrack,
  deleteClip,
  deleteRange,
  moveClip,
  removeTrack,
  rippleDeleteClip,
  setCanvas,
  setClipGain,
  setTrackMuted,
  setTrackVisible,
  setTrackVolume,
  setTransform,
  splitAt,
  trimClip,
  type TrimEdge,
} from './timeline/ops';
import type { TrackKind } from './timeline/model';
import {
  fromPortable,
  getMeta,
  listProjects,
  loadHandle,
  loadProject,
  normalizeTimeline,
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
  /** Waveform peaks (0..127 per bin) once computed. */
  peaks?: { binsPerSecond: number; data: Int8Array };
}

export interface AppState {
  projectId: string;
  projectName: string;
  timeline: Timeline;
  sources: Map<string, LoadedSource>;
  playheadUs: number;
  playback: PlaybackState;
  selectedClipId: string | null;
  selectedTrack: number;
  metrics: Metrics | null;
  dirty: boolean;
  notice: string | null;
  updateReady: boolean;
}

type Listener = (s: AppState) => void;

export class App {
  readonly media = new MediaClient();
  readonly audio = new AudioOutput((mediaUs, sentAt) => this.media.postAudioClock(mediaUs, sentAt));
  private history = new History<Timeline>(emptyTimeline());
  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  applyUpdate: (() => void) | null = null;
  state: AppState = {
    projectId: newId(),
    projectName: 'Untitled',
    timeline: emptyTimeline(),
    sources: new Map(),
    playheadUs: 0,
    playback: 'idle',
    selectedClipId: null,
    selectedTrack: 0,
    metrics: null,
    dirty: false,
    notice: null,
    updateReady: false,
  };

  constructor() {
    this.media.on('status', (state, timeUs) => this.update({ playback: state, playheadUs: timeUs }));
    this.media.on('time', (timeUs) => this.update({ playheadUs: timeUs }));
    this.media.on('metrics', (metrics) => this.update({ metrics }));
    this.media.on('error', (code, message) => this.notify(`${code}: ${message}`));
    this.media.on('audioStart', (atUs) => this.audio.start(atUs));
    this.audio.onStateChange = () => this.update({});
    this.media.on('audioStop', () => this.audio.stop());
    this.media.on('audioPcm', (track, timelineUs, rate, channels, data, gain) => this.audio.schedule(track, timelineUs, rate, channels, data, gain));
    this.media.on('peaks', (sourceId, binsPerSecond, peaks) => {
      const src = this.state.sources.get(sourceId);
      if (!src || !peaks) return;
      const sources = new Map(this.state.sources);
      sources.set(sourceId, { ...src, peaks: { binsPerSecond, data: peaks } });
      this.update({ sources });
    });
    this.media.setTimeline(this.state.timeline);
    this.audio.setTimeline(this.state.timeline);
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

  /** Opens a file as a source. With `place`, also adds a clip; otherwise it only lands in the bin. */
  async importFile(file: File, handle?: FileSystemFileHandle, place: { track: number; atUs?: number } | 'auto' | null = 'auto'): Promise<string | null> {
    const id = newId();
    const ref: SourceRef = { id, name: file.name, size: file.size, lastModified: file.lastModified, durationUs: 0, width: 0, height: 0, codec: '' };
    const sources = new Map(this.state.sources);
    const entry: LoadedSource = { ref, status: 'loading', file };
    if (handle) entry.handle = handle;
    sources.set(id, entry);
    this.update({ sources, notice: `Indexing ${file.name}…` });
    try {
      const opened = await this.media.open(id, file);
      this.applyOpened(id, opened);
      if (handle) void saveHandle(id, handle);
      if (opened.info.audio) this.media.requestPeaks(id);
      if (place) {
        const track = place === 'auto' ? this.state.selectedTrack : place.track;
        this.addSourceToTrack(id, track, place === 'auto' ? undefined : place.atUs);
      }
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

  /** Adds a clip for an already-open source. An empty project adopts the first source's size as its canvas. */
  addSourceToTrack(sourceId: string, track: number, atUs?: number): void {
    const src = this.state.sources.get(sourceId);
    if (!src || src.status !== 'ready') return;
    let t = this.state.timeline;
    if (timelineDurationUs(t) === 0 && src.ref.width > 0) {
      t = setCanvas(t, { width: src.ref.width, height: src.ref.height, fps: t.canvas.fps });
    }
    let trackIndex = Math.max(0, Math.min(t.tracks.length - 1, track));
    // Dropping a video source on an audio lane adds just its audio; a source without audio needs a video lane.
    if (t.tracks[trackIndex]!.kind === 'audio' && !src.ref.audio) {
      trackIndex = t.tracks.findIndex((tr) => tr.kind === 'video');
      if (trackIndex < 0) return;
    }
    const next = addSourceClips(t, trackIndex, src.ref, atUs);
    if (next === t) {
      this.notify('No room on that track at this position');
      return;
    }
    this.commit(next);
    const added = next.tracks[trackIndex]!.clips.find((c) => !t.tracks[trackIndex]?.clips.some((o) => o.id === c.id));
    this.update({ selectedClipId: added?.id ?? null, selectedTrack: trackIndex });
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
    if (opened.info.audio) ref.audio = opened.info.audio;
    else delete ref.audio;
    ref.hasAudio = opened.info.hasAudio;
    sources.set(id, { ...prev, ref, status: 'ready', keyframePtsUs: opened.keyframePtsUs });
    this.update({ sources });
    if (ref.audio) {
      const attached = attachMissingAudio(this.state.timeline, ref);
      if (attached !== this.state.timeline) this.commit(attached);
    }
  }

  async openWithPicker(place: 'auto' | null = 'auto'): Promise<void> {
    if (!('showOpenFilePicker' in window)) {
      this.notify('File System Access API is unavailable; use drag-and-drop or the file input.');
      return;
    }
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4', '.m4v'] } }],
      });
      for (const h of handles) await this.importFile(await h.getFile(), h, place);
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
      if (opened.info.audio) this.media.requestPeaks(sourceId);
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
      this.setSourceStatus(sourceId, 'missing', (e as Error).message);
    }
  }

  removeSource(sourceId: string): void {
    const inUse = this.state.timeline.tracks.some((t) => t.clips.some((c) => c.sourceId === sourceId));
    if (inUse) {
      this.notify('Source is used by a clip; delete those clips first.');
      return;
    }
    const sources = new Map(this.state.sources);
    sources.delete(sourceId);
    this.media.close(sourceId);
    this.update({ sources, dirty: true });
    this.scheduleSave();
  }

  private commit(t: Timeline): void {
    if (t === this.state.timeline) return;
    this.history.push(t);
    this.applyTimeline(t);
  }

  private applyTimeline(t: Timeline): void {
    const dur = timelineDurationUs(t);
    const selected = this.state.selectedClipId && findClip(t, this.state.selectedClipId) ? this.state.selectedClipId : null;
    this.update({
      timeline: t,
      dirty: true,
      selectedClipId: selected,
      selectedTrack: Math.min(this.state.selectedTrack, t.tracks.length - 1),
      playheadUs: Math.min(this.state.playheadUs, dur),
    });
    this.media.setTimeline(t);
    this.audio.setTimeline(t);
    this.scheduleSave();
  }

  /** Alt held during an edit affects only the clip under the pointer, not its linked partner. */
  linked = true;

  splitAtPlayhead(): void {
    const sel = this.state.selectedClipId;
    const f = sel ? findClip(this.state.timeline, sel) : null;
    const under = f ? this.state.playheadUs > f.clip.timelineStartUs && this.state.playheadUs < f.clip.timelineStartUs + (f.clip.sourceOutUs - f.clip.sourceInUs) / f.clip.playbackRate : false;
    const t = splitAt(this.state.timeline, this.state.playheadUs, under ? sel! : undefined, this.linked);
    if (t === this.state.timeline) return;
    this.commit(t);
  }

  deleteSelected(ripple = false): void {
    if (!this.state.selectedClipId) return;
    const op = ripple ? rippleDeleteClip : deleteClip;
    this.commit(op(this.state.timeline, this.state.selectedClipId, this.linked));
  }

  /** Moves the selected video clip's audio to an audio lane as an independent clip. */
  detachSelectedAudio(): void {
    const id = this.state.selectedClipId;
    const f = id ? findClip(this.state.timeline, id) : null;
    const src = f && this.state.sources.get(f.clip.sourceId);
    if (!f || !src) return;
    const next = detachAudio(this.state.timeline, f.clip.id, src.ref);
    if (next === this.state.timeline) {
      this.notify('Nothing to detach: the clip has no attached audio or no audio lane has room.');
      return;
    }
    this.commit(next);
  }

  toggleClipAudio(clipId: string): void {
    const f = findClip(this.state.timeline, clipId);
    if (!f) return;
    this.commit(setClipAudio(this.state.timeline, clipId, !f.clip.attachedAudio));
  }

  toggleTrackMuted(index: number): void {
    const track = this.state.timeline.tracks[index];
    if (track) this.commit(setTrackMuted(this.state.timeline, index, !track.muted));
  }

  setTrackVolume(index: number, volume: number): void {
    this.preview(setTrackVolume(this.state.timeline, index, volume));
  }

  setClipGain(clipId: string, gain: number): void {
    this.preview(setClipGain(this.state.timeline, clipId, gain));
  }

  deleteRange(startUs: number, endUs: number): void {
    this.commit(deleteRange(this.state.timeline, startUs, endUs));
  }

  addTrack(kind: TrackKind = 'video'): void {
    const t = addTrack(this.state.timeline, kind);
    if (t === this.state.timeline) {
      this.notify(`Maximum of 4 ${kind} tracks`);
      return;
    }
    const prev = this.state.timeline;
    this.commit(t);
    const added = t.tracks.findIndex((tr) => !prev.tracks.some((o) => o.id === tr.id));
    this.update({ selectedTrack: added >= 0 ? added : this.state.selectedTrack });
  }

  removeTrack(index: number): void {
    const track = this.state.timeline.tracks[index];
    if (!track) return;
    if (track.clips.length && !confirm(`Remove track ${track.name} and its ${track.clips.length} clip(s)?`)) return;
    const next = removeTrack(this.state.timeline, index);
    if (next === this.state.timeline) this.notify('The last track of a kind cannot be removed');
    this.commit(next);
  }

  toggleTrackVisible(index: number): void {
    const track = this.state.timeline.tracks[index];
    if (track) this.commit(setTrackVisible(this.state.timeline, index, !track.visible));
  }

  selectTrack(index: number): void {
    this.update({ selectedTrack: Math.max(0, Math.min(this.state.timeline.tracks.length - 1, index)) });
  }

  setCanvasSettings(c: CanvasSettings): void {
    this.commit(setCanvas(this.state.timeline, c));
  }

  /** Begins a continuous edit (trim, move, transform): one undo step for the whole drag. */
  beginGesture(): void {
    this.history.push(this.state.timeline);
  }

  /** Live update during a gesture without creating an undo step. */
  private preview(t: Timeline): void {
    if (t === this.state.timeline) return;
    this.history.replace(t);
    this.applyTimeline(t);
  }

  trimPreview(clipId: string, edge: TrimEdge, newTimelineUs: number): void {
    const f = findClip(this.state.timeline, clipId);
    const src = f && this.state.sources.get(f.clip.sourceId);
    if (!f || !src) return;
    const limit = f.track.kind === 'audio' ? (src.ref.audio?.durationUs ?? src.ref.durationUs) : src.ref.durationUs;
    this.preview(trimClip(this.state.timeline, clipId, edge, newTimelineUs, limit, this.linked));
  }

  movePreview(clipId: string, toTrack: number, newStartUs: number): void {
    this.preview(moveClip(this.state.timeline, clipId, toTrack, newStartUs, this.linked));
  }

  transformPreview(clipId: string, transform: Transform): void {
    this.preview(setTransform(this.state.timeline, clipId, transform));
  }

  setClipTransform(clipId: string, transform: Transform): void {
    this.commit(setTransform(this.state.timeline, clipId, transform));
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
    const f = id ? findClip(this.state.timeline, id) : null;
    this.update({ selectedClipId: f ? id : null, selectedTrack: f ? f.trackIndex : this.state.selectedTrack });
  }

  private refineTimer: ReturnType<typeof setTimeout> | null = null;

  seek(timeUs: number): void {
    if (this.refineTimer) clearTimeout(this.refineTimer);
    this.refineTimer = null;
    const t = Math.max(0, Math.min(timelineDurationUs(this.state.timeline), timeUs));
    this.update({ playheadUs: t });
    this.media.seek(t);
  }

  /** Keyframe-only seek for drags; the exact frame follows once the pointer rests for a moment. */
  scrub(timeUs: number): void {
    const t = Math.max(0, Math.min(timelineDurationUs(this.state.timeline), timeUs));
    this.update({ playheadUs: t });
    this.media.seek(t, true);
    if (this.refineTimer) clearTimeout(this.refineTimer);
    this.refineTimer = setTimeout(() => {
      this.refineTimer = null;
      this.media.seek(this.state.playheadUs);
    }, 80);
  }

  togglePlay(): void {
    if (this.state.playback === 'playing' || this.state.playback === 'buffering') this.media.pause();
    else {
      void this.audio.unlock();
      this.media.play();
    }
  }

  /** User-gesture handler for the "enable audio" affordance. */
  enableAudio(): void {
    void this.audio.unlock().then(() => this.update({}));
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
    const timeline = normalizeTimeline(rec.timeline, rec.sources);
    const sources = new Map<string, LoadedSource>();
    for (const ref of rec.sources) sources.set(ref.id, { ref, status: 'needs-permission' });
    this.history.reset(timeline);
    this.update({
      projectId: rec.id,
      projectName: rec.name,
      timeline,
      sources,
      playheadUs: rec.playheadUs,
      selectedClipId: null,
      selectedTrack: 0,
      dirty: false,
    });
    this.media.setTimeline(timeline);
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
    const timeline = emptyTimeline();
    this.history.reset(timeline);
    this.update({
      projectId: newId(),
      projectName: 'Untitled',
      timeline,
      sources: new Map(),
      playheadUs: 0,
      selectedClipId: null,
      selectedTrack: 0,
      dirty: false,
    });
    this.media.setTimeline(timeline);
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
}
