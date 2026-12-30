/**
 * Procedural sound effects using only the Web Audio API. There are no audio files.
 *
 * Browsers block audio until the user interacts, so call `soundFX.unlock()` from a tap or key
 * handler. Every play method is a silent no-op until then, while muted, or if Web Audio is
 * missing, so callers never need to check.
 *
 * Sound is cosmetic and never feeds the simulation, so Math.random is fine here.
 */

const DEFAULT_VOLUME = 0.8;
const NOISE_SECONDS = 2;
/** Filtering removes most of the raw signal, so boost it into the limiter to suit phone speakers. */
const MAKEUP_GAIN = 4.5;

const createBrowserContext = () => {
  const AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  return AudioContextClass ? new AudioContextClass({ latencyHint: 'interactive' }) : null;
};

const createNoiseBuffer = (context) => {
  const length = Math.floor(context.sampleRate * NOISE_SECONDS);
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
  return buffer;
};

const CROWD_LEVELS = {
  ripple: { gain: 0.1, swell: 0.15, length: 1.1, claps: 14, whistles: 0 },
  four: { gain: 0.24, swell: 0.25, length: 2.4, claps: 45, whistles: 1 },
  six: { gain: 0.36, swell: 0.2, length: 3.4, claps: 70, whistles: 3 },
  wicket: { gain: 0.34, swell: 0.12, length: 2.8, claps: 40, whistles: 2 },
};

export const createSoundFX = ({ createContext = createBrowserContext } = {}) => {
  let context = null;
  let master = null;
  let noise = null;
  let muted = false;
  let volume = DEFAULT_VOLUME;
  let logger = null;

  const applyVolume = () => {
    master?.gain.setTargetAtTime(muted ? 0 : volume * MAKEUP_GAIN, context.currentTime, 0.015);
  };

  const ensureContext = () => {
    if (context) return true;
    context = createContext();
    if (!context) return false;
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -10;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.002;
    limiter.connect(context.destination);
    master = context.createGain();
    master.gain.value = muted ? 0 : volume * MAKEUP_GAIN;
    master.connect(limiter);
    noise = createNoiseBuffer(context);
    return true;
  };

  const resume = () => {
    if (context && context.state !== 'running' && context.state !== 'closed') {
      context.resume().catch(() => {});
    }
  };

  const envelope = (start, { gain, attack = 0.001, decay }) => {
    const node = context.createGain();
    node.gain.setValueAtTime(0.0001, start);
    node.gain.exponentialRampToValueAtTime(gain, start + attack);
    node.gain.exponentialRampToValueAtTime(0.0001, start + attack + decay);
    node.connect(master);
    return node;
  };

  const noiseBurst = ({ delay = 0, type = 'bandpass', frequency, q = 1, ...shape }) => {
    const start = context.currentTime + delay;
    const source = context.createBufferSource();
    source.buffer = noise;
    source.loop = true;
    const filter = context.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = frequency;
    filter.Q.value = q;
    source.connect(filter).connect(envelope(start, shape));
    source.start(start, Math.random() * NOISE_SECONDS);
    source.stop(start + (shape.attack ?? 0.001) + shape.decay + 0.02);
  };

  const tone = ({ delay = 0, type = 'sine', from, to = from, glide, ...shape }) => {
    const start = context.currentTime + delay;
    const oscillator = context.createOscillator();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(from, start);
    oscillator.frequency.exponentialRampToValueAtTime(to, start + (glide ?? shape.decay));
    oscillator.connect(envelope(start, shape));
    oscillator.start(start);
    oscillator.stop(start + (shape.attack ?? 0.001) + shape.decay + 0.02);
  };

  /** Skips playback unless audio is running, so sounds never queue up and fire late. */
  const play = (name, build) => {
    const audible = !muted && context?.state === 'running';
    logger?.({ event: 'sound', name, audible });
    if (audible) build();
  };

  return {
    /** Creates or resumes audio. Call from a user gesture. */
    unlock() {
      if (ensureContext()) resume();
    },

    setMuted(value) {
      muted = Boolean(value);
      applyVolume();
    },

    /** @param {number} value 0 to 1 */
    setVolume(value) {
      volume = Math.min(1, Math.max(0, Number.isFinite(value) ? value : DEFAULT_VOLUME));
      applyVolume();
    },

    /** Pauses the audio hardware, e.g. while the app is in the background. */
    suspend() {
      if (context?.state === 'running') context.suspend().catch(() => {});
    },

    /** Restarts audio after suspend(). Does nothing if audio was never unlocked. */
    resume,

    /** Receives every requested sound, e.g. setLogger(console.debug). Pass null to disable. */
    setLogger(listener) {
      logger = typeof listener === 'function' ? listener : null;
    },

    playTick() {
      play('tick', () => tone({ from: 880, to: 660, gain: 0.16, decay: 0.04 }));
    },

    playBounce() {
      play('bounce', () => {
        tone({ from: 170, to: 70, gain: 0.5, decay: 0.08 });
        noiseBurst({ type: 'lowpass', frequency: 700, gain: 0.4, decay: 0.05 });
      });
    },

    /**
     * Bat on ball: a full crack when middled, a thin click when mistimed.
     * @param {'early'|'good'|'perfect'|'late'} timing Contract timing grade.
     */
    playBatCrack(timing = 'good') {
      play(`bat:${timing}`, () => {
        if (timing === 'early' || timing === 'late') {
          noiseBurst({ frequency: 3400, q: 2, gain: 0.7, decay: 0.035 });
          tone({ type: 'triangle', from: 620, to: 380, gain: 0.4, decay: 0.05 });
          return;
        }
        const power = timing === 'perfect' ? 1 : 0.7;
        noiseBurst({ frequency: 1900, q: 0.8, gain: 0.95 * power, decay: 0.045 });
        tone({ type: 'triangle', from: 980, to: 300, gain: 0.6 * power, decay: 0.07 });
        tone({ from: 210, to: 95, gain: 0.55 * power, decay: 0.12 });
        noiseBurst({ delay: 0.09, frequency: 1200, q: 0.6, gain: 0.05 * power, decay: 0.25 });
      });
    },

    playStumpRattle() {
      play('stumps', () => {
        noiseBurst({ frequency: 1500, q: 0.7, gain: 0.7, decay: 0.05 });
        [
          [0, 540, 0.5],
          [0.045, 790, 0.38],
          [0.1, 650, 0.3],
          [0.17, 880, 0.2],
          [0.27, 720, 0.12],
          [0.36, 930, 0.07],
        ].forEach(([delay, from, gain]) => {
          tone({ delay, type: 'triangle', from, to: from * 0.82, gain, decay: 0.07 });
          noiseBurst({ delay, frequency: from * 3, q: 3, gain: gain * 0.5, decay: 0.025 });
        });
      });
    },

    /** @param {'ripple'|'four'|'six'|'wicket'} level */
    playCrowd(level = 'ripple') {
      const crowd = CROWD_LEVELS[level] ?? CROWD_LEVELS.ripple;
      play(`crowd:${level}`, () => {
        [
          [480, 0.8, 1],
          [950, 1.1, 0.8],
          [1900, 1.4, 0.35],
        ].forEach(([frequency, q, share]) => {
          noiseBurst({
            frequency,
            q,
            gain: crowd.gain * share,
            attack: crowd.swell,
            decay: crowd.length,
          });
        });
        for (let i = 0; i < crowd.claps; i += 1) {
          noiseBurst({
            delay: Math.random() * crowd.length * 0.8,
            frequency: 1100 + Math.random() * 1400,
            q: 1.5,
            gain: crowd.gain * (0.12 + Math.random() * 0.2),
            decay: 0.02 + Math.random() * 0.02,
          });
        }
        for (let i = 0; i < crowd.whistles; i += 1) {
          const from = 1900 + Math.random() * 500;
          tone({
            delay: 0.3 + Math.random() * crowd.length * 0.5,
            from,
            to: from * 1.3,
            glide: 0.15,
            gain: 0.03,
            attack: 0.03,
            decay: 0.35,
          });
        }
      });
    },
  };
};

/** Shared instance used by the game. */
export const soundFX = createSoundFX();
