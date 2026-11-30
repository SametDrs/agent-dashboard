import type { EventKind } from '@shared/types';

export const TONES = {
  done: [[660, 0], [880, .12]],
  err: [[330, 0], [220, .16]],
  stuck: [[520, 0], [520, .2]],
  limit: [[740, 0], [740, .12], [740, .24]],
} as const;

/** Not an EventKind: approvals have no toggle of their own, only the master switch and volume. */
export const APPROVAL_TONE = [[587, 0], [784, .1], [587, .2]] as const;

export interface SoundSettings {
  snd: boolean;
  vol: number;
  ev: Record<EventKind, boolean>;
  onlyWhenRunning: boolean;
}

export const DEFAULT_SOUND: SoundSettings = {
  snd: true, vol: 50, ev: { done: true, err: true, stuck: true, limit: true }, onlyWhenRunning: false,
};

const eventKinds = Object.keys(TONES) as EventKind[];

export function loadSoundSettings(): SoundSettings {
  try {
    const saved: Partial<SoundSettings> | null = JSON.parse(localStorage.getItem('ad-cfg') ?? 'null');
    const settings = { ...DEFAULT_SOUND, ev: { ...DEFAULT_SOUND.ev } };
    if (typeof saved?.snd === 'boolean') settings.snd = saved.snd;
    if (typeof saved?.vol === 'number' && Number.isFinite(saved.vol)) settings.vol = Math.min(100, Math.max(0, saved.vol));
    if (typeof saved?.onlyWhenRunning === 'boolean') settings.onlyWhenRunning = saved.onlyWhenRunning;
    for (const kind of eventKinds) {
      const enabled = saved?.ev?.[kind];
      if (typeof enabled === 'boolean') settings.ev[kind] = enabled;
    }
    return settings;
  } catch {
    return DEFAULT_SOUND;
  }
}

export function saveSoundSettings(settings: SoundSettings) {
  try { localStorage.setItem('ad-cfg', JSON.stringify(settings)); } catch { /* Settings still apply in memory. */ }
}

let audio: AudioContext | undefined;

// Called from user gestures. Incoming WebSocket events never create an audio context.
export function unlockAudio() {
  try {
    const Audio = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Audio) return;
    audio ??= new Audio();
    if (audio.state === 'suspended') void audio.resume().catch(() => {});
  } catch { /* Leave the dashboard usable when audio is unavailable. */ }
}

export function beep(kind: EventKind, volume: number) {
  return playTone(TONES[kind], volume);
}

export async function playTone(tone: readonly (readonly [number, number])[], volume: number) {
  const context = audio;
  if (!context || volume === 0) return;
  try {
    if (context.state === 'suspended') await context.resume();
    const start = context.currentTime;
    for (const [frequency, offset] of tone) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const time = start + offset;
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0, time);
      gain.gain.linearRampToValueAtTime(volume / 100 * .25, time + .01);
      gain.gain.exponentialRampToValueAtTime(.0001, time + .14);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(time);
      oscillator.stop(time + .15);
    }
  } catch { /* Playback can fail if the browser suspends or closes audio. */ }
}

export function playApprovalSound(settings: SoundSettings, play: typeof playTone = playTone) {
  if (settings.snd) play(APPROVAL_TONE, settings.vol);
}

export function playEventSound(kind: EventKind, settings: SoundSettings, running: boolean, play = beep) {
  if (settings.snd && settings.ev[kind] && (!settings.onlyWhenRunning || running)) play(kind, settings.vol);
}
