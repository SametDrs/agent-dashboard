import { expect, test, vi } from 'vitest';
import { DEFAULT_SOUND, beep, playEventSound, unlockAudio } from './sound';

test('skips beeps with the master switch off or the event disabled', () => {
  const beep = vi.fn();
  playEventSound('done', { ...DEFAULT_SOUND, snd: false }, true, beep);
  playEventSound('done', { ...DEFAULT_SOUND, ev: { ...DEFAULT_SOUND.ev, done: false } }, true, beep);
  expect(beep).not.toHaveBeenCalled();
});

test('honors the running filter and forwards the event and volume', () => {
  const beep = vi.fn();
  const settings = { ...DEFAULT_SOUND, onlyWhenRunning: true, vol: 23 };
  playEventSound('err', settings, false, beep);
  expect(beep).not.toHaveBeenCalled();
  playEventSound('err', settings, true, beep);
  expect(beep).toHaveBeenCalledOnce();
  expect(beep).toHaveBeenCalledWith('err', 23);
});

test('schedules the first beep after the audio context resumes', async () => {
  let finishResume!: () => void;
  const resumed = new Promise<void>(resolve => { finishResume = resolve; });
  const start = vi.fn();
  const context = {
    state: 'suspended', currentTime: 0, destination: {}, resume: vi.fn(() => resumed),
    createOscillator: () => ({ frequency: {}, connect: () => ({ connect: vi.fn() }), start, stop: vi.fn() }),
    createGain: () => ({ gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() } }),
  };
  class AudioContextMock { constructor() { return context; } }
  vi.stubGlobal('window', { AudioContext: AudioContextMock });
  try {
    unlockAudio();
    const playing = beep('done', 50);
    expect(start).not.toHaveBeenCalled();
    context.state = 'running';
    context.currentTime = 10;
    finishResume();
    await playing;
    expect(start.mock.calls).toEqual([[10], [10.12]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('approval sound honors mute and volume and is not tied to event toggles', async () => {
  const { playApprovalSound } = await import('./sound');
  const play = vi.fn();
  playApprovalSound({ ...DEFAULT_SOUND, snd: false }, play);
  expect(play).not.toHaveBeenCalled();
  playApprovalSound({ ...DEFAULT_SOUND, vol: 30, ev: { done: false, err: false, stuck: false, limit: false } }, play);
  expect(play).toHaveBeenCalledOnce();
  expect(play.mock.calls[0][1]).toBe(30);
});
