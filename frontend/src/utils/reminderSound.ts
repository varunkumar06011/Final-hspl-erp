/**
 * The ringing sound of a reminder. Generated with the Web Audio API (no audio file, no
 * paid service). Browsers only allow sound after the person has touched the page once, so
 * `armReminderSound()` (called at start-up) listens for the first tap/click and unlocks it;
 * until then `ring()` reports `false` and the pop-up falls back to its visual alert.
 */
const SOUND_KEY = 'reminderSoundEnabled';

export function isReminderSoundOn(): boolean {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setReminderSoundOn(on: boolean): void {
  try {
    localStorage.setItem(SOUND_KEY, on ? 'true' : 'false');
  } catch {
    /* storage unavailable (iOS private mode): the choice just is not remembered */
  }
}

let ctx: AudioContext | null = null;
let armed = false;

function context(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
  } catch {
    ctx = null;
  }
  return ctx;
}

/** Unlock audio on the first user gesture. Safe to call many times. */
export function armReminderSound(): void {
  if (armed || typeof window === 'undefined') return;
  armed = true;
  const unlock = () => {
    const c = context();
    if (c && c.state === 'suspended') void c.resume().catch(() => undefined);
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);
}

/** True when the browser currently lets us play sound (the person has touched the page). */
export function soundReady(): boolean {
  return context()?.state === 'running';
}

/** One phone-like double ring (about 1.2 s). Resolves to false when the browser blocks sound. */
export async function ring(force = false): Promise<boolean> {
  if (!force && !isReminderSoundOn()) return false;
  const c = context();
  if (!c) return false;
  if (c.state === 'suspended') {
    try {
      await c.resume();
    } catch {
      return false;
    }
  }
  if (c.state !== 'running') return false;
  const start = c.currentTime + 0.02;
  const gain = c.createGain();
  gain.gain.value = 0;
  gain.connect(c.destination);
  // Two bursts of two tones (880 Hz + 660 Hz), like a desk phone.
  for (const offset of [0, 0.6]) {
    for (const [i, freq] of [880, 660].entries()) {
      const osc = c.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq;
      osc.connect(gain);
      const t0 = start + offset + i * 0.14;
      osc.start(t0);
      osc.stop(t0 + 0.14);
    }
    gain.gain.setValueAtTime(0, start + offset);
    gain.gain.linearRampToValueAtTime(0.5, start + offset + 0.03);
    gain.gain.setValueAtTime(0.5, start + offset + 0.26);
    gain.gain.linearRampToValueAtTime(0, start + offset + 0.3);
  }
  return true;
}

/** Ring repeatedly until `stop()` (or `maxMs`). Also vibrates phones that support it. */
export function ringUntilStopped(maxMs = 30_000): () => void {
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    void ring();
    try {
      if (navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.([300, 150, 300]);
    } catch {
      /* not supported */
    }
  };
  tick();
  const timer = setInterval(tick, 2500);
  const limit = setTimeout(() => stop(), maxMs);
  function stop() {
    stopped = true;
    clearInterval(timer);
    clearTimeout(limit);
  }
  return stop;
}
