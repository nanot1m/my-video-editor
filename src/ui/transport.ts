import type { App } from '../app';
import { timelineDurationUs } from '../timeline/model';
import { formatTimecode } from '../util/format';
import { button, el } from './dom';

export function createTransport(app: App): HTMLElement {
  const play = button('▶', () => app.togglePlay(), { title: 'Play/Pause (Space)', id: 'play' });
  const prev = button('⏮', () => app.seek(0), { title: 'Go to start (Home)' });
  const back = button('◀︎', () => app.step(-1), { title: 'Previous frame (←)' });
  const fwd = button('▶︎', () => app.step(1), { title: 'Next frame (→)' });
  const end = button('⏭', () => app.seek(timelineDurationUs(app.state.timeline)), { title: 'Go to end (End)' });
  const tc = el('span', { class: 'timecode', id: 'timecode', text: '00:00:00.00' });
  const dur = el('span', { class: 'timecode', text: '/ 00:00:00.00' });
  const state = el('span', { class: 'notice', id: 'playback-state' });
  const bar = el('div', { class: 'transport' }, [prev, back, play, fwd, end, tc, dur, state]);
  app.subscribe((s) => {
    const playing = s.playback === 'playing' || s.playback === 'buffering';
    play.textContent = playing ? '❚❚' : '▶';
    const fps = s.timeline.canvas.fps;
    tc.textContent = formatTimecode(s.playheadUs, fps);
    dur.textContent = `/ ${formatTimecode(timelineDurationUs(s.timeline), fps)}`;
    state.textContent = s.playback;
    const disabled = timelineDurationUs(s.timeline) === 0;
    for (const b of [play, prev, back, fwd, end]) b.disabled = disabled;
  });
  return bar;
}
