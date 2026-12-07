import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { emptyTimeline, fitTransform, newId, newTrack, type Clip, type SourceRef, type Timeline, type Track } from '../timeline/model';

export interface ProjectRecord {
  id: string;
  name: string;
  timeline: Timeline;
  sources: SourceRef[];
  playheadUs: number;
  updatedAt: number;
}

interface Schema extends DBSchema {
  projects: { key: string; value: ProjectRecord; indexes: { updatedAt: number } };
  handles: { key: string; value: { sourceId: string; handle: FileSystemFileHandle } };
  meta: { key: string; value: { key: string; value: string } };
}

const DB_NAME = 'video-editor';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase<Schema>> | null = null;

function db(): Promise<IDBPDatabase<Schema>> {
  if (!dbPromise) {
    dbPromise = openDB<Schema>(DB_NAME, DB_VERSION, {
      upgrade(d) {
        const p = d.createObjectStore('projects', { keyPath: 'id' });
        p.createIndex('updatedAt', 'updatedAt');
        d.createObjectStore('handles', { keyPath: 'sourceId' });
        d.createObjectStore('meta', { keyPath: 'key' });
      },
    });
  }
  return dbPromise;
}

export async function saveProject(p: ProjectRecord): Promise<void> {
  await (await db()).put('projects', p);
}

export async function loadProject(id: string): Promise<ProjectRecord | undefined> {
  return (await db()).get('projects', id);
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const all = await (await db()).getAllFromIndex('projects', 'updatedAt');
  return all.reverse();
}

export async function deleteProject(id: string): Promise<void> {
  await (await db()).delete('projects', id);
}

/** Handles are structured-cloneable in Chrome; storing them lets a reopened project re-request access. */
export async function saveHandle(sourceId: string, handle: FileSystemFileHandle): Promise<void> {
  try {
    await (await db()).put('handles', { sourceId, handle });
  } catch {
    // Some handle kinds (e.g. from drag-and-drop in older builds) are not cloneable.
  }
}

export async function loadHandle(sourceId: string): Promise<FileSystemFileHandle | undefined> {
  return (await (await db()).get('handles', sourceId))?.handle;
}

export async function setMeta(key: string, value: string): Promise<void> {
  await (await db()).put('meta', { key, value });
}

export async function getMeta(key: string): Promise<string | undefined> {
  return (await (await db()).get('meta', key))?.value;
}

/** Accepts the single-track `{ clips }` layout from early saves and fills in missing transforms. */
export function normalizeTimeline(raw: unknown, sources: SourceRef[]): Timeline {
  const r = raw as Partial<Timeline> & { clips?: Array<Partial<Clip>> };
  const first = sources[0];
  const base = emptyTimeline(first && first.width > 0 ? { width: first.width, height: first.height, fps: 30 } : undefined);
  const canvas = r.canvas && r.canvas.width > 0 && r.canvas.height > 0 ? { width: r.canvas.width, height: r.canvas.height, fps: r.canvas.fps ?? 30 } : base.canvas;
  const fix = (c: Partial<Clip>): Clip => {
    const src = sources.find((s) => s.id === c.sourceId);
    return {
      id: c.id ?? newId(),
      sourceId: c.sourceId ?? '',
      timelineStartUs: c.timelineStartUs ?? 0,
      sourceInUs: c.sourceInUs ?? 0,
      sourceOutUs: c.sourceOutUs ?? 0,
      playbackRate: c.playbackRate ?? 1,
      transform: c.transform ?? fitTransform(src?.width ?? canvas.width, src?.height ?? canvas.height, canvas),
      gain: c.gain ?? 1,
      ...(c.groupId ? { groupId: c.groupId } : {}),
      ...(c.attachedAudio !== undefined ? { attachedAudio: c.attachedAudio } : {}),
    };
  };
  let tracks: Track[];
  if (Array.isArray(r.tracks) && r.tracks.length > 0) {
    tracks = r.tracks.map((t: Partial<Track>, i) => ({
      id: t.id ?? newId(),
      name: t.name ?? `V${i + 1}`,
      kind: t.kind ?? 'video',
      visible: t.visible ?? true,
      muted: t.muted ?? false,
      volume: t.volume ?? 1,
      clips: (t.clips ?? []).map(fix),
    }));
  } else {
    const clips = Array.isArray(r.clips) ? r.clips.map(fix) : [];
    tracks = [{ ...base.tracks[0]!, clips }];
  }
  if (!tracks.some((t) => t.kind === 'audio')) tracks.push(newTrack('A1', 'audio'));
  return { canvas, tracks };
}

export interface PortableProject {
  format: 'video-editor-project';
  version: 1;
  name: string;
  timeline: Timeline;
  sources: SourceRef[];
}

export function toPortable(p: ProjectRecord): PortableProject {
  return { format: 'video-editor-project', version: 1, name: p.name, timeline: p.timeline, sources: p.sources };
}

export function fromPortable(json: unknown): PortableProject {
  const p = json as Partial<PortableProject>;
  if (!p || p.format !== 'video-editor-project' || p.version !== 1 || !p.timeline || !Array.isArray(p.sources)) {
    throw new Error('Not a valid project file');
  }
  return { ...(p as PortableProject), timeline: normalizeTimeline(p.timeline, p.sources) };
}
