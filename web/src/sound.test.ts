import { expect, test, vi } from 'vitest';
import { DEFAULT_SOUND, playEventSound } from './sound';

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
