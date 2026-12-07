import type { App } from '../app';
import { findClip, timelineDurationUs } from '../timeline/model';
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
  const gainLabel = el('span', { class: 'gain hidden' }, ['Clip gain ']);
  const gain = el('input', { type: 'range', min: '0', max: '2', step: '0.01', id: 'clip-gain' });
  const gainValue = el('span', { class: 'timecode' });
  gainLabel.append(gain, gainValue);
  gain.addEventListener('pointerdown', () => app.beginGesture());
  gain.addEventListener('input', () => {
    if (app.state.selectedClipId) app.setClipGain(app.state.selectedClipId, Number(gain.value));
  });
  const audioState = el('span', { class: 'notice', id: 'audio-state' });
  const enableAudio = button('🔇 Enable audio', () => app.enableAudio(), { class: 'primary hidden', id: 'enable-audio', title: 'The browser blocked audio until you interact; click to allow' });
  const bar = el('div', { class: 'transport' }, [prev, back, play, fwd, end, tc, dur, state, el('span', { class: 'spacer' }), gainLabel, enableAudio, audioState]);
  app.subscribe((s) => {
    const playing = s.playback === 'playing' || s.playback === 'buffering';
    play.textContent = playing ? '❚❚' : '▶';
    const fps = s.timeline.canvas.fps;
    tc.textContent = formatTimecode(s.playheadUs, fps);
    dur.textContent = `/ ${formatTimecode(timelineDurationUs(s.timeline), fps)}`;
    state.textContent = s.playback;
    const disabled = timelineDurationUs(s.timeline) === 0;
    for (const b of [play, prev, back, fwd, end]) b.disabled = disabled;
    const sel = s.selectedClipId ? findClip(s.timeline, s.selectedClipId) : null;
    const audioSel = sel && (sel.track.kind === 'audio' || sel.clip.attachedAudio) ? sel.clip : null;
    gainLabel.classList.toggle('hidden', !audioSel);
    if (audioSel) {
      if (document.activeElement !== gain) gain.value = String(audioSel.gain);
      gainValue.textContent = audioSel.gain === 0 ? '-∞ dB' : `${(20 * Math.log10(audioSel.gain)).toFixed(1)} dB`;
    }
    const ctxState = app.audio.contextState;
    enableAudio.classList.toggle('hidden', !(playing && ctxState === 'suspended'));
    audioState.textContent =
      s.metrics && s.metrics.audioTracks > 0 && playing
        ? ctxState === 'running'
          ? `audio lead ${(s.metrics.audioLeadUs / 1000).toFixed(0)} ms`
          : `audio ${ctxState}`
        : '';
  });
  return bar;
}
