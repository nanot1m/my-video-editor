import type { SourceSignature } from './IndexCache';

const ROOT = 'vidcache';
const DIR = 'peaks-v1';

async function dir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const base = await root.getDirectoryHandle(ROOT, { create });
    return await base.getDirectoryHandle(DIR, { create });
  } catch {
    return null;
  }
}

function key(sig: SourceSignature, bps: number): string {
  return `${sig.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)}-${sig.size}-${bps}.pk`;
}

export async function loadPeaks(sig: SourceSignature, bps: number): Promise<Int8Array | null> {
  const d = await dir(false);
  if (!d) return null;
  try {
    const f = await (await d.getFileHandle(key(sig, bps))).getFile();
    return new Int8Array(await f.arrayBuffer());
  } catch {
    return null;
  }
}

export async function storePeaks(sig: SourceSignature, bps: number, peaks: Int8Array): Promise<void> {
  const d = await dir(true);
  if (!d) return;
  const handle = await d.getFileHandle(key(sig, bps), { create: true });
  const access = await handle.createSyncAccessHandle();
  try {
    access.truncate(0);
    access.write(peaks, { at: 0 });
    access.flush();
  } finally {
    access.close();
  }
}
