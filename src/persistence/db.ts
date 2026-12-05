import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { SourceRef, Timeline } from '../timeline/model';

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
  return p as PortableProject;
}
