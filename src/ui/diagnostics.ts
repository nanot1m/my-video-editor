import type { App } from '../app';
import { formatBytes } from '../util/format';
import { el } from './dom';

export function createDiagnostics(app: App): HTMLElement {
  const panel = el('div', { class: 'diag hidden', id: 'diagnostics' });
  const table = el('table');
  panel.append(el('h4', { text: 'Diagnostics' }), table);
  const rows = (m: NonNullable<App['state']['metrics']>): Array<[string, string]> => [
    ['State', m.state],
    ['Playback FPS', String(m.fps)],
    ['Presented / dropped', `${m.presentedFrames} / ${m.droppedFrames}`],
    ['Frames decoded', String(m.framesDecoded)],
    ['Pre-roll discarded', String(m.prerollDropped)],
    ['Decoder queue', String(m.decodeQueueSize)],
    ['Decoded frame queue', `${m.decodedQueueSize} (${formatBytes(m.decodedQueueBytesEstimate)})`],
    ['Compressed cache', formatBytes(m.compressedCacheBytes)],
    ['Read throughput', `${formatBytes(m.readThroughputBps)}/s`],
    ['Cache hit rate', `${(m.cacheHitRate * 100).toFixed(1)}% (${m.cacheHits}/${m.cacheHits + m.cacheMisses})`],
    ['Seek latency last / avg', `${m.lastSeekMs.toFixed(1)} / ${m.avgSeekMs.toFixed(1)} ms (${m.seekCount})`],
    ['Coarse seek last', `${m.lastCoarseSeekMs.toFixed(1)} ms`],
    ['Seeks continued in GOP', String(m.seeksContinued)],
    ['Edits without re-seek', String(m.reseeksSkipped)],
    ['Audio tracks / lead', `${m.audioTracks} / ${(m.audioLeadUs / 1000).toFixed(0)} ms`],
    ['Decoder resets', String(m.decoderResets)],
    ['JS buffers (est.)', formatBytes(m.jsBufferBytesEstimate)],
    ['Sample index', formatBytes(m.indexBytes)],
    ['Source file size', formatBytes(m.sourceSize)],
  ];
  app.subscribe((s) => {
    if (!s.metrics || panel.classList.contains('hidden')) return;
    table.replaceChildren(...rows(s.metrics).map(([k, v]) => el('tr', {}, [el('td', { text: k }), el('td', { text: v })])));
  });
  return panel;
}
