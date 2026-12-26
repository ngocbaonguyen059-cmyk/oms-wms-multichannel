const PATTERNS = {
  success: [
    { frequency: 880, duration: 0.08, delay: 0, type: 'sine', gain: 0.14 },
    { frequency: 1320, duration: 0.11, delay: 0.09, type: 'sine', gain: 0.16 }
  ],
  warning: [
    { frequency: 587, duration: 0.12, delay: 0, type: 'triangle', gain: 0.14 }
  ],
  error: [
    { frequency: 240, duration: 0.13, delay: 0, type: 'sawtooth', gain: 0.12 },
    { frequency: 165, duration: 0.18, delay: 0.14, type: 'sawtooth', gain: 0.14 }
  ]
};

/**
 * Create a lightweight Web Audio feedback player for warehouse scan events.
 * Fails silently when AudioContext is unavailable or blocked by browser policy.
 */
export function createScanAudio({ createContext } = {}) {
  let context = null;
  let muted = false;

  function ensureContext() {
    if (muted) return null;
    if (context) return context;
    const Factory = createContext || (() => {
      const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
      return Ctor ? new Ctor() : null;
    });
    try {
      context = Factory();
    } catch {
      context = null;
    }
    return context;
  }

  function play(kind) {
    const steps = PATTERNS[kind];
    if (!steps || muted) return false;
    const ctx = ensureContext();
    if (!ctx || typeof ctx.createOscillator !== 'function' || typeof ctx.createGain !== 'function') return false;
    try {
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume().catch(() => {});
      const baseTime = Number(ctx.currentTime) || 0;
      for (const step of steps) {
        const osc = ctx.createOscillator();
        const gainNode = ctx.createGain();
        const start = baseTime + step.delay;
        const stop = start + step.duration;
        osc.type = step.type;
        osc.frequency.setValueAtTime(step.frequency, start);
        gainNode.gain.setValueAtTime(0.0001, start);
        gainNode.gain.exponentialRampToValueAtTime(step.gain, start + 0.01);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, stop);
        osc.connect(gainNode);
        gainNode.connect(ctx.destination);
        osc.start(start);
        osc.stop(stop);
      }
      return true;
    } catch {
      return false;
    }
  }

  return {
    play,
    get muted() { return muted; },
    setMuted(next) { muted = Boolean(next); },
    patterns: PATTERNS
  };
}
