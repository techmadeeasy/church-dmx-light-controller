'use strict';
// Fixture profiles: turn a friendly fixture state (intensity %, colour, pan degrees...)
// into raw DMX channel values. Channel maps come from the manufacturer's manual.

/** Default state every fixture starts in. */
const DEFAULT_STATE = Object.freeze({
  intensity: 0, // 0-100 %
  strobe: 0, // 0 = off, otherwise 1-3 Hz (capped for safety)
  red: 255, green: 255, blue: 255, white: 0, // 0-255
  pan: 270, // degrees, 0-540 (270 = centre)
  tilt: 135, // degrees, 0-270 (135 = centre)
  speed: 0, // pan/tilt speed, 0 = fastest, 255 = slowest
  colorMacro: 0, // 14ch only: raw CH11 value (0-7 = use RGBW)
  colorJumpSpeed: 0, // 14ch only
  autoProgram: 0, // 14ch only: raw CH13 value (0-7 = off)
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : lo));
const byte = (v) => Math.round(clamp(v, 0, 255));

/**
 * HMH-7 MKIII dimmer/strobe channel (manual: CH3 in 9ch, CH6 in 14ch):
 *   0-7 off | 8-134 dimming | 135-239 strobe 1-20 Hz | 240-255 on
 */
// Fast strobe causes headaches and can trigger photosensitive seizures, and it does not
// suit our venue. Nothing in the app can strobe faster than this (WCAG flash limit).
const SAFE_MAX_STROBE_HZ = 3;

function encodeDimmerStrobe(intensity, strobeHz) {
  const i = clamp(intensity, 0, 100);
  if (i === 0) return 0;
  const hz = clamp(strobeHz, 0, SAFE_MAX_STROBE_HZ);
  if (hz > 0) return 135 + Math.round(((Math.max(1, hz) - 1) / 19) * 104);
  if (i >= 100) return 255;
  return 8 + Math.round((i / 100) * 126);
}

/** Degrees to 16-bit value split into coarse and fine bytes. */
function degreesTo16(deg, maxDeg) {
  const v = Math.round((clamp(deg, 0, maxDeg) / maxDeg) * 65535);
  return [v >> 8, v & 0xff];
}

const PROFILES = {
  // The layout our church's lights actually answer to, copied from the QLC+ fixture that
  // worked in QLC+ (Sunday service workspace). Differs from the printed manual's 14ch table:
  // 13 channels, brightness on CH2, no strobe or reset channel. Lights sit at 1, 14, 27.
  //   1 pan | 2 dimmer | 3 tilt | 4 pan fine | 5 tilt fine | 6 pan/tilt speed
  //   7 red | 8 green | 9 blue | 10 white | 11 colour macro | 12-13 no function
  'vivaafrika-hmh7-mk3-13ch-qlc': {
    name: 'Viva Afrika HMH-7 MKIII (13ch, as in QLC+)',
    channels: 13,
    features: ['intensity', 'color', 'white', 'pantilt', 'speed', 'colorMacro'],
    encode(s) {
      const [panC, panF] = degreesTo16(s.pan, 540);
      const [tiltC, tiltF] = degreesTo16(s.tilt, 270);
      return [
        panC, byte((clamp(s.intensity, 0, 100) / 100) * 255), tiltC, panF, tiltF, byte(s.speed),
        byte(s.red), byte(s.green), byte(s.blue), byte(s.white),
        byte(s.colorMacro), 0, 0,
      ];
    },
  },
  'vivaafrika-hmh7-mk3-14ch': {
    name: 'Viva Afrika HMH-7 MKIII (14ch)',
    channels: 14,
    features: ['intensity', 'strobe', 'color', 'white', 'pantilt', 'speed', 'colorMacro', 'autoProgram'],
    encode(s) {
      const [panC, panF] = degreesTo16(s.pan, 540);
      const [tiltC, tiltF] = degreesTo16(s.tilt, 270);
      return [
        panC, panF, tiltC, tiltF, byte(s.speed),
        encodeDimmerStrobe(s.intensity, s.strobe),
        byte(s.red), byte(s.green), byte(s.blue), byte(s.white),
        byte(s.colorMacro), byte(s.colorJumpSpeed), byte(s.autoProgram),
        0, // CH14 reset: 150-200 resets the fixture. Never sent from normal state.
      ];
    },
    resetChannel: 14,
  },
  'vivaafrika-hmh7-mk3-9ch': {
    name: 'Viva Afrika HMH-7 MKIII (9ch)',
    channels: 9,
    features: ['intensity', 'strobe', 'color', 'white', 'pantilt', 'speed'],
    encode(s) {
      const [panC] = degreesTo16(s.pan, 540);
      const [tiltC] = degreesTo16(s.tilt, 270);
      return [
        panC, tiltC, encodeDimmerStrobe(s.intensity, s.strobe),
        byte(s.red), byte(s.green), byte(s.blue), byte(s.white),
        byte(s.speed),
        0, // CH9 reset
      ];
    },
    resetChannel: 9,
  },
  'generic-dimmer': {
    name: 'Generic dimmer (1ch)',
    channels: 1,
    features: ['intensity'],
    encode: (s) => [byte((clamp(s.intensity, 0, 100) / 100) * 255)],
  },
  'generic-rgbw': {
    name: 'Generic RGBW + dimmer (5ch)',
    channels: 5,
    features: ['intensity', 'color', 'white'],
    encode: (s) => [byte((clamp(s.intensity, 0, 100) / 100) * 255), byte(s.red), byte(s.green), byte(s.blue), byte(s.white)],
  },
};

function getProfile(id) {
  const p = PROFILES[id];
  if (!p) throw new Error(`Unknown fixture profile "${id}"`);
  return p;
}

function listProfiles() {
  return Object.entries(PROFILES).map(([id, p]) => ({ id, name: p.name, channels: p.channels, features: p.features }));
}

/**
 * Check a patch (list of fixtures) for problems: bad addresses, overlaps, unknown profiles.
 * Returns an array of human readable problems; empty means OK.
 */
function validatePatch(fixtures) {
  const problems = [];
  const used = new Map(); // channel -> fixture name
  const ids = new Set();
  for (const f of fixtures) {
    if (!f.id) { problems.push(`Fixture "${f.name}" has no id`); continue; }
    if (ids.has(f.id)) problems.push(`Duplicate fixture id "${f.id}"`);
    ids.add(f.id);
    const profile = PROFILES[f.profile];
    if (!profile) { problems.push(`${f.name}: unknown profile "${f.profile}"`); continue; }
    const start = Number(f.address);
    const end = start + profile.channels - 1;
    if (!Number.isInteger(start) || start < 1 || end > 512) {
      problems.push(`${f.name}: address ${f.address} with ${profile.channels} channels does not fit in 1-512`);
      continue;
    }
    for (let ch = start; ch <= end; ch++) {
      if (used.has(ch)) {
        problems.push(`${f.name} overlaps ${used.get(ch)} on channel ${ch}`);
        break;
      }
      used.set(ch, f.name);
    }
  }
  return problems;
}

module.exports = {
  SAFE_MAX_STROBE_HZ, PROFILES, DEFAULT_STATE, getProfile, listProfiles, validatePatch, encodeDimmerStrobe, degreesTo16 };
