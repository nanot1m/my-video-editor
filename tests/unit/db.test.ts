import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { fromPortable, listProjects, loadProject, normalizeTimeline, saveProject, toPortable } from '../../src/persistence/db';

describe('project persistence', () => {
  it('saves, lists and round-trips portable JSON', async () => {
    const rec = {
      id: 'p1',
      name: 'Test',
      timeline: {
        canvas: { width: 1920, height: 1080, fps: 30 },
        tracks: [{ id: 't', name: 'V1', kind: 'video' as const, visible: true, muted: false, volume: 1, clips: [{ id: 'c', sourceId: 's', timelineStartUs: 0, sourceInUs: 0, sourceOutUs: 1000, playbackRate: 1, transform: { x: 0, y: 0, width: 1920, height: 1080, opacity: 1 }, gain: 1 }] }],
      },
      sources: [{ id: 's', name: 'a.mp4', size: 1, lastModified: 2, durationUs: 1000, width: 1, height: 1, codec: 'avc1' }],
      playheadUs: 0,
      updatedAt: 1,
    };
    await saveProject(rec);
    expect((await loadProject('p1'))?.name).toBe('Test');
    expect((await listProjects()).length).toBe(1);
    const portable = JSON.parse(JSON.stringify(toPortable(rec)));
    expect(fromPortable(portable).timeline.tracks[0]!.clips.length).toBe(1);
    expect(() => fromPortable({})).toThrow();
  });

  it('migrates the legacy single-track layout', () => {
    const legacy = { clips: [{ id: 'c', sourceId: 's', timelineStartUs: 0, sourceInUs: 0, sourceOutUs: 1000, playbackRate: 1 }] };
    const t = normalizeTimeline(legacy, [{ id: 's', name: 'a', size: 1, lastModified: 1, durationUs: 1000, width: 1280, height: 720, codec: 'avc1' }]);
    expect(t.canvas).toEqual({ width: 1280, height: 720, fps: 30 });
    expect(t.tracks.map((x) => x.kind)).toEqual(['video', 'audio']);
    expect(t.tracks[0]!.clips[0]!.transform).toEqual({ x: 0, y: 0, width: 1280, height: 720, opacity: 1 });
    expect(t.tracks[0]!.clips[0]!.gain).toBe(1);
  });
});
