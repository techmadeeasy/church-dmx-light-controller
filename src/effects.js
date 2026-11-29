'use strict';
// Movement and colour chases, locked to the song's tempo (BPM).
// An effect sits on top of each light's own state: movement swings around the
// light's position, the colour chase replaces its colour. Pure functions, so
// they are easy to test and the show just calls applyEffect() on every frame.

const MOTIONS = ['none', 'sweep', 'circle', 'figure8', 'wave'];
const SIZES = { small: [35, 15], medium: [70, 30], large: [120, 55] }; // [pan°, tilt°] swing
const CHASES = ['none', 'step', 'smooth'];

const PALETTES = {
  gold: [[255, 140, 0, 60], [255, 200, 120, 200], [255, 100, 0, 20]],
  sunrise: [[255, 90, 20, 40], [255, 60, 120, 30], [255, 150, 0, 40]],
  worship: [[122, 0, 255, 0], [0, 48, 255, 0], [200, 0, 255, 0]],
  ocean: [[0, 200, 255, 40], [0, 48, 255, 0], [255, 255, 255, 200]],
  warm: [[255, 150, 60, 180], [255, 110, 20, 60], [255, 180, 100, 120]],
  fire: [[255, 30, 0, 0], [255, 122, 0, 0], [255, 200, 0, 20]],
  rainbow: [[255, 0, 0, 0], [255, 140, 0, 0], [0, 255, 64, 0], [0, 48, 255, 0], [122, 0, 255, 0]],
};

const MIN_BPM = 40;
const MAX_BPM = 180;
const clampBpm = (b) => Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(Number(b) || 90)));

/**
 * How many beats one full movement takes. Slow songs get far slower movement, not just
 * proportionally slower: a 68 BPM ballad drifts (~14 s per cycle), a 126 BPM praise song swings (~2 s).
 */
function beatsPerCycle(bpm) {
  if (bpm >= 115) return 4;
  if (bpm >= 85) return 8;
  return 16;
}
/** How many beats each colour is held for. Fast songs change on every beat, slow songs every bar. */
function beatsPerColour(bpm) {
  if (bpm >= 115) return 1;
  if (bpm >= 85) return 2;
  return 4;
}

/** Validate and normalise an effect from the browser or a preset. Returns null for "no effect". */
function normaliseEffect(e) {
  if (!e) return null;
  const motion = MOTIONS.includes(e.motion) ? e.motion : 'none';
  const chase = CHASES.includes(e.chase) ? e.chase : 'none';
  const out = {
    motion,
    size: SIZES[e.size] ? e.size : 'medium',
    chase,
    palette: PALETTES[e.palette] ? e.palette : 'gold',
    bpm: clampBpm(e.bpm),
  };
  return out;
}

const lerp = (a, b, t) => a + (b - a) * t;

/**
 * Apply an effect to every light at time `nowMs`.
 * @param {{id:string,state:object}[]} lights in stage order (left to right)
 * @param {object|null} effect normalised effect
 * @param {number} elapsedMs time since the effect started
 * @returns {Map<string, object>} id -> state to output
 */
function applyEffect(lights, effect, elapsedMs) {
  const out = new Map();
  const n = Math.max(1, lights.length);
  if (!effect || (effect.motion === 'none' && effect.chase === 'none')) {
    for (const l of lights) out.set(l.id, l.state);
    return out;
  }
  const beats = (elapsedMs / 60000) * effect.bpm;
  const [panAmp, tiltAmp] = SIZES[effect.size] || SIZES.medium;
  const theta = (2 * Math.PI * beats) / beatsPerCycle(effect.bpm);
  const palette = PALETTES[effect.palette] || PALETTES.gold;

  lights.forEach((l, i) => {
    const s = { ...l.state };
    // Fan the lights out: each one is a little behind the last, so the stage ripples.
    const phase = theta + (2 * Math.PI * i) / n;
    switch (effect.motion) {
      case 'sweep': s.pan += panAmp * Math.sin(phase); break;
      case 'circle': s.pan += panAmp * Math.sin(phase); s.tilt += tiltAmp * Math.cos(phase); break;
      case 'figure8': s.pan += panAmp * Math.sin(phase); s.tilt += tiltAmp * Math.sin(2 * phase); break;
      case 'wave': s.tilt += tiltAmp * Math.sin(phase); break;
      default: break;
    }
    if (effect.motion !== 'none') {
      s.pan = Math.min(540, Math.max(0, s.pan));
      s.tilt = Math.min(270, Math.max(0, s.tilt));
      s.speed = 0; // let the motors follow the effect directly
    }
    if (effect.chase !== 'none') {
      const step = beats / beatsPerColour(effect.bpm) + i; // offset per light
      const k = Math.floor(step) % palette.length;
      let c = palette[k];
      if (effect.chase === 'smooth') {
        const next = palette[(k + 1) % palette.length];
        const t = step - Math.floor(step);
        c = c.map((v, j) => lerp(v, next[j], t));
      }
      [s.red, s.green, s.blue, s.white] = c;
    }
    out.set(l.id, s);
  });
  return out;
}

module.exports = {
  applyEffect, normaliseEffect, beatsPerCycle, beatsPerColour, MOTIONS, CHASES, SIZES, PALETTES, MIN_BPM, MAX_BPM,
};
