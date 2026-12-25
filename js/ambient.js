/** Procedural calm-focus ambient bed for Solstice (Web Audio). */

export const BEAT_PRESETS = {
  calm: 10,
  alert: 14,
};

export const AMBIENT_MODES = ['isochronic', 'binaural'];

const SEASON_TINT = {
  spring: { noiseLp: 1600, droneHz: 240, noiseGain: 0.55, droneGain: 0.22 },
  summer: { noiseLp: 1200, droneHz: 220, noiseGain: 0.60, droneGain: 0.20 },
  autumn: { noiseLp: 850, droneHz: 200, noiseGain: 0.65, droneGain: 0.18 },
  winter: { noiseLp: 600, droneHz: 180, noiseGain: 0.70, droneGain: 0.16 },
};

/** Master ceiling at volume=1. Bed component gains above mix relative levels into this. */
const BASE_PEAK = 0.055;
const ATTACK = 0.45;
const RELEASE = 0.55;
const SEASON_RAMP = 1.4;
const MODE_FADE = 0.35;
const DUCK_DB = 8;
const DUCK_DOWN = 0.04;
const DUCK_HOLD = 0.18;
const DUCK_UP = 0.35;

const ISO_DEPTH = 0.12;
const ISO_CARRIER_HZ = 210;
const ISO_GAIN = 0.10;

const BIN_CARRIER_HZ = 200;
const BIN_GAIN = 0.08;

function clamp01(n) {
  return Math.max(0, Math.min(1, n));
}

function normalizeMode(mode) {
  return mode === 'binaural' ? 'binaural' : 'isochronic';
}

function beatHzFor(preset, fallback = BEAT_PRESETS.calm) {
  if (preset === 'alert') return BEAT_PRESETS.alert;
  if (preset === 'calm') return BEAT_PRESETS.calm;
  if (typeof preset === 'number' && Number.isFinite(preset)) {
    return Math.max(1, Math.min(40, preset));
  }
  return fallback;
}

function brownNoiseBuffer(ctx, seconds = 2) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    last = (last + 0.02 * white) / 1.02;
    data[i] = last * 3.5;
  }
  return buffer;
}

/**
 * @param {{
 *   getContext: () => AudioContext,
 *   getSeason?: () => string,
 *   enabled?: boolean,
 *   volume?: number,
 *   mode?: 'isochronic' | 'binaural',
 *   beatPreset?: 'calm' | 'alert',
 *   beatHz?: number,
 * }} opts
 */
export function createAmbient(opts) {
  const getContext = opts.getContext;
  const getSeason = opts.getSeason || (() => 'winter');
  let enabled = opts.enabled !== false;
  let volume = clamp01(opts.volume ?? 0.28);
  let mode = normalizeMode(opts.mode);
  let beatPreset = opts.beatPreset === 'alert' ? 'alert' : 'calm';
  let beatHz = opts.beatHz ?? beatHzFor(beatPreset);
  let running = false;
  let pausedByVisibility = false;
  let nodes = null;
  let pulse = null;
  let modeSwapToken = 0;

  function tint() {
    return SEASON_TINT[getSeason()] || SEASON_TINT.winter;
  }

  function masterLevel() {
    return BASE_PEAK * volume;
  }

  function stopPulseNodes(pulseNodes, when) {
    if (!pulseNodes) return;
    try {
      for (const osc of pulseNodes.oscs || []) osc.stop(when);
    } catch {
      /* already stopped */
    }
    try {
      pulseNodes.bus.disconnect();
    } catch {
      /* ignore */
    }
  }

  function createIsochronicPulse(ctx, dest, hz) {
    const bus = ctx.createGain();
    bus.gain.value = 1;

    const carrier = ctx.createOscillator();
    carrier.type = 'sine';
    carrier.frequency.value = ISO_CARRIER_HZ;

    const depth = ctx.createGain();
    depth.gain.value = ISO_GAIN;

    const amp = ctx.createGain();
    amp.gain.value = 1 - ISO_DEPTH;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = hz;

    const lfoGain = ctx.createGain();
    lfoGain.gain.value = ISO_DEPTH;

    lfo.connect(lfoGain);
    lfoGain.connect(amp.gain);
    carrier.connect(amp);
    amp.connect(depth);
    depth.connect(bus);
    bus.connect(dest);

    carrier.start();
    lfo.start();

    return {
      kind: 'isochronic',
      bus,
      oscs: [carrier, lfo],
      lfo,
      rightOsc: null,
    };
  }

  function createBinauralPulse(ctx, dest, hz) {
    const bus = ctx.createGain();
    bus.gain.value = 1;

    const left = ctx.createOscillator();
    left.type = 'sine';
    left.frequency.value = BIN_CARRIER_HZ;

    const right = ctx.createOscillator();
    right.type = 'sine';
    right.frequency.value = BIN_CARRIER_HZ + hz;

    const leftGain = ctx.createGain();
    leftGain.gain.value = BIN_GAIN;
    const rightGain = ctx.createGain();
    rightGain.gain.value = BIN_GAIN;

    const leftPan = ctx.createStereoPanner();
    leftPan.pan.value = -1;
    const rightPan = ctx.createStereoPanner();
    rightPan.pan.value = 1;

    left.connect(leftGain);
    right.connect(rightGain);
    leftGain.connect(leftPan);
    rightGain.connect(rightPan);
    leftPan.connect(bus);
    rightPan.connect(bus);
    bus.connect(dest);

    left.start();
    right.start();

    return {
      kind: 'binaural',
      bus,
      oscs: [left, right],
      lfo: null,
      rightOsc: right,
    };
  }

  function attachPulse(kind, hz, gainValue = 1) {
    if (!nodes) return null;
    const { ctx, pulseIn } = nodes;
    const next = kind === 'binaural'
      ? createBinauralPulse(ctx, pulseIn, hz)
      : createIsochronicPulse(ctx, pulseIn, hz);
    next.bus.gain.value = gainValue;
    pulse = next;
    return next;
  }

  function ensureGraph() {
    if (nodes) return nodes;
    const ctx = getContext();
    const season = tint();

    const master = ctx.createGain();
    master.gain.value = 0;

    const duck = ctx.createGain();
    duck.gain.value = 1;

    const bed = ctx.createGain();
    bed.gain.value = 1;

    const pulseIn = ctx.createGain();
    pulseIn.gain.value = 1;

    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = 'lowpass';
    noiseFilter.frequency.value = season.noiseLp;
    noiseFilter.Q.value = 0.5;

    const noiseGain = ctx.createGain();
    noiseGain.gain.value = season.noiseGain;

    const noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = brownNoiseBuffer(ctx);
    noiseSrc.loop = true;

    const drone = ctx.createOscillator();
    drone.type = 'sine';
    drone.frequency.value = season.droneHz;

    const droneFilter = ctx.createBiquadFilter();
    droneFilter.type = 'lowpass';
    droneFilter.frequency.value = Math.max(400, season.droneHz * 3);
    droneFilter.Q.value = 0.7;

    const droneGain = ctx.createGain();
    droneGain.gain.value = season.droneGain;

    noiseSrc.connect(noiseFilter);
    noiseFilter.connect(noiseGain);
    noiseGain.connect(bed);

    drone.connect(droneFilter);
    droneFilter.connect(droneGain);
    droneGain.connect(bed);

    pulseIn.connect(bed);
    bed.connect(duck);
    duck.connect(master);
    master.connect(ctx.destination);

    noiseSrc.start();
    drone.start();

    nodes = {
      ctx,
      master,
      duck,
      bed,
      pulseIn,
      noiseFilter,
      noiseGain,
      noiseSrc,
      drone,
      droneFilter,
      droneGain,
    };

    attachPulse(mode, beatHz, 1);
    return nodes;
  }

  function fadeMaster(to, seconds) {
    if (!nodes) return;
    const { ctx, master } = nodes;
    const now = ctx.currentTime;
    master.gain.cancelScheduledValues(now);
    master.gain.setValueAtTime(master.gain.value, now);
    master.gain.linearRampToValueAtTime(Math.max(0, to), now + Math.max(0.01, seconds));
  }

  function applySeasonNow(ramp = SEASON_RAMP) {
    if (!nodes) return;
    const season = tint();
    const { ctx, noiseFilter, noiseGain, drone, droneFilter, droneGain } = nodes;
    const now = ctx.currentTime;
    const t = now + ramp;

    noiseFilter.frequency.cancelScheduledValues(now);
    noiseFilter.frequency.setValueAtTime(noiseFilter.frequency.value, now);
    noiseFilter.frequency.linearRampToValueAtTime(season.noiseLp, t);

    noiseGain.gain.cancelScheduledValues(now);
    noiseGain.gain.setValueAtTime(noiseGain.gain.value, now);
    noiseGain.gain.linearRampToValueAtTime(season.noiseGain, t);

    drone.frequency.cancelScheduledValues(now);
    drone.frequency.setValueAtTime(drone.frequency.value, now);
    drone.frequency.linearRampToValueAtTime(season.droneHz, t);

    droneFilter.frequency.cancelScheduledValues(now);
    droneFilter.frequency.setValueAtTime(droneFilter.frequency.value, now);
    droneFilter.frequency.linearRampToValueAtTime(Math.max(400, season.droneHz * 3), t);

    droneGain.gain.cancelScheduledValues(now);
    droneGain.gain.setValueAtTime(droneGain.gain.value, now);
    droneGain.gain.linearRampToValueAtTime(season.droneGain, t);
  }

  function applyBeatToPulse(hz, ramp = 0.4) {
    if (!pulse || !nodes) return;
    const { ctx } = nodes;
    const now = ctx.currentTime;
    const t = now + ramp;
    if (pulse.kind === 'isochronic' && pulse.lfo) {
      pulse.lfo.frequency.cancelScheduledValues(now);
      pulse.lfo.frequency.setValueAtTime(pulse.lfo.frequency.value, now);
      pulse.lfo.frequency.linearRampToValueAtTime(hz, t);
    } else if (pulse.kind === 'binaural' && pulse.rightOsc) {
      pulse.rightOsc.frequency.cancelScheduledValues(now);
      pulse.rightOsc.frequency.setValueAtTime(pulse.rightOsc.frequency.value, now);
      pulse.rightOsc.frequency.linearRampToValueAtTime(BIN_CARRIER_HZ + hz, t);
    }
  }

  function swapPulse(nextMode) {
    if (!nodes) return;
    const token = ++modeSwapToken;
    const { ctx } = nodes;
    const now = ctx.currentTime;
    const old = pulse;

    if (old) {
      old.bus.gain.cancelScheduledValues(now);
      old.bus.gain.setValueAtTime(old.bus.gain.value, now);
      old.bus.gain.linearRampToValueAtTime(0, now + MODE_FADE);
    }

    const next = attachPulse(nextMode, beatHz, 0);
    if (next) {
      next.bus.gain.setValueAtTime(0, now);
      next.bus.gain.linearRampToValueAtTime(1, now + MODE_FADE);
    }

    if (old) {
      const stopAt = now + MODE_FADE + 0.02;
      window.setTimeout(() => {
        if (token !== modeSwapToken) return;
        stopPulseNodes(old, 0);
      }, (MODE_FADE + 0.05) * 1000);
      try {
        for (const osc of old.oscs || []) osc.stop(stopAt);
      } catch {
        /* ignore */
      }
    }
  }

  function start() {
    if (!enabled || running) return;
    running = true;
    pausedByVisibility = false;
    const g = ensureGraph();
    if (!pulse) attachPulse(mode, beatHz, 1);
    const begin = () => {
      if (!enabled || !nodes) {
        running = false;
        return;
      }
      applySeasonNow(0.01);
      fadeMaster(masterLevel(), ATTACK);
    };
    if (g.ctx.state === 'suspended') {
      Promise.resolve(g.ctx.resume()).then(begin).catch(begin);
    } else {
      begin();
    }
  }

  function stop(immediate = false) {
    if (!running && !nodes) return;
    if (immediate || !nodes) {
      tearDown();
      running = false;
      return;
    }
    fadeMaster(0, RELEASE);
    const snapshot = nodes;
    const pulseSnap = pulse;
    running = false;
    window.setTimeout(() => {
      if (nodes === snapshot && !running) tearDown(pulseSnap);
    }, (RELEASE + 0.05) * 1000);
  }

  function tearDown(pulseSnap = pulse) {
    modeSwapToken += 1;
    if (pulseSnap) stopPulseNodes(pulseSnap, 0);
    if (pulse && pulse !== pulseSnap) stopPulseNodes(pulse, 0);
    pulse = null;
    if (!nodes) return;
    const n = nodes;
    nodes = null;
    try {
      n.noiseSrc.stop();
      n.drone.stop();
    } catch {
      /* already stopped */
    }
    try {
      n.master.disconnect();
      n.duck.disconnect();
      n.bed.disconnect();
      n.pulseIn.disconnect();
    } catch {
      /* ignore */
    }
  }

  function sync() {
    if (enabled && document.visibilityState !== 'hidden') start();
    else if (running) stop();
  }

  function setEnabled(next) {
    enabled = !!next;
    if (!enabled) stop();
  }

  function setVolume(next) {
    volume = clamp01(next);
    if (running && nodes) fadeMaster(masterLevel(), 0.2);
  }

  function setMode(next) {
    const normalized = normalizeMode(next);
    if (normalized === mode) return;
    mode = normalized;
    if (nodes && (running || pulse)) swapPulse(mode);
  }

  function setBeatPreset(preset) {
    beatPreset = preset === 'alert' ? 'alert' : 'calm';
    setBeatHz(beatHzFor(beatPreset));
  }

  function setBeatHz(hz) {
    beatHz = beatHzFor(hz, beatHz);
    applyBeatToPulse(beatHz);
  }

  function setSeason() {
    if (running) applySeasonNow(SEASON_RAMP);
  }

  function duck() {
    if (!nodes || !running) return;
    const { ctx, duck: duckNode } = nodes;
    const now = ctx.currentTime;
    const floor = Math.pow(10, -DUCK_DB / 20);
    duckNode.gain.cancelScheduledValues(now);
    duckNode.gain.setValueAtTime(duckNode.gain.value, now);
    duckNode.gain.linearRampToValueAtTime(floor, now + DUCK_DOWN);
    duckNode.gain.linearRampToValueAtTime(floor, now + DUCK_DOWN + DUCK_HOLD);
    duckNode.gain.linearRampToValueAtTime(1, now + DUCK_DOWN + DUCK_HOLD + DUCK_UP);
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') {
      if (running || nodes) {
        pausedByVisibility = enabled;
        stop(false);
      }
      return;
    }
    if (pausedByVisibility && enabled) {
      pausedByVisibility = false;
      start();
    }
  }

  document.addEventListener('visibilitychange', onVisibility);

  function dispose() {
    document.removeEventListener('visibilitychange', onVisibility);
    stop(true);
  }

  return {
    start,
    stop,
    sync,
    setEnabled,
    setVolume,
    setMode,
    setBeatPreset,
    setBeatHz,
    setSeason,
    duck,
    dispose,
    isEnabled: () => enabled,
    getVolume: () => volume,
    getMode: () => mode,
    getBeatPreset: () => beatPreset,
    getBeatHz: () => beatHz,
  };
}
