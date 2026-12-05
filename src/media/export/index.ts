import type { Timeline } from '../../timeline/model';
import type { OpenSource } from '../playback/PlaybackEngine';
import { copyEligible, exportCopy, planCopy, type ExportPlan, type ExportResult } from './Remux';
import { exportTranscode, planTranscode } from './Transcode';

export type { ExportPlan, ExportResult, ExportMode } from './Remux';

export async function planExport(timeline: Timeline, getSource: (id: string) => OpenSource | undefined): Promise<ExportPlan> {
  if (copyEligible(timeline).ok) {
    try {
      return planCopy(timeline, getSource).plan;
    } catch {
      // Fall through to re-encoding when the copy path can't honour the cuts.
    }
  }
  return planTranscode(timeline, getSource);
}

export async function exportTimeline(
  handle: FileSystemFileHandle,
  timeline: Timeline,
  getSource: (id: string) => OpenSource | undefined,
  progress: (fraction: number, message: string) => void,
): Promise<ExportResult> {
  const plan = await planExport(timeline, getSource);
  return plan.mode === 'copy' ? exportCopy(handle, timeline, getSource, progress) : exportTranscode(handle, timeline, getSource, progress);
}
