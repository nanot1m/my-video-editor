import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { fromPortable, listProjects, loadProject, saveProject, toPortable } from '../../src/persistence/db';

describe('project persistence', () => {
  it('saves, lists and round-trips portable JSON', async () => {
    const rec = {
      id: 'p1',
      name: 'Test',
      timeline: { clips: [{ id: 'c', sourceId: 's', timelineStartUs: 0, sourceInUs: 0, sourceOutUs: 1000, playbackRate: 1 }] },
      sources: [{ id: 's', name: 'a.mp4', size: 1, lastModified: 2, durationUs: 1000, width: 1, height: 1, codec: 'avc1' }],
      playheadUs: 0,
      updatedAt: 1,
    };
    await saveProject(rec);
    expect((await loadProject('p1'))?.name).toBe('Test');
    expect((await listProjects()).length).toBe(1);
    const portable = JSON.parse(JSON.stringify(toPortable(rec)));
    expect(fromPortable(portable).timeline.clips.length).toBe(1);
    expect(() => fromPortable({})).toThrow();
  });
});
