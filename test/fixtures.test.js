'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getProfile, validatePatch, encodeDimmerStrobe, DEFAULT_STATE } = require('../src/fixtures');

// Values below come straight from the HMH-7 MKIII manual's DMX table.
test('dimmer/strobe channel follows the manual ranges', () => {
  assert.equal(encodeDimmerStrobe(0, 0), 0, '0 = light off (0-7)');
  assert.equal(encodeDimmerStrobe(1, 0), 9, 'low dim sits in 8-134');
  assert.ok(encodeDimmerStrobe(99, 0) <= 134, '99% still in dimming range');
  assert.equal(encodeDimmerStrobe(100, 0), 255, 'full = light on (240-255)');
  assert.equal(encodeDimmerStrobe(100, 1), 135, 'slowest strobe');
  assert.equal(encodeDimmerStrobe(100, 3), 146, 'fastest allowed strobe (3 Hz)');
  assert.equal(encodeDimmerStrobe(100, 20), 146, 'faster requests are capped at 3 Hz');
  assert.equal(encodeDimmerStrobe(0, 10), 0, 'strobe with no intensity stays off');
});

test('14ch profile puts each function on the right channel', () => {
  const p = getProfile('vivaafrika-hmh7-mk3-14ch');
  const out = p.encode({ ...DEFAULT_STATE, pan: 540, tilt: 0, speed: 10, intensity: 100, red: 1, green: 2, blue: 3, white: 4, colorMacro: 5, colorJumpSpeed: 6, autoProgram: 7 });
  assert.equal(out.length, 14);
  assert.deepEqual(out, [255, 255, 0, 0, 10, 255, 1, 2, 3, 4, 5, 6, 7, 0]);
});

test('14ch pan/tilt centre is mid-range with fine channel', () => {
  const out = getProfile('vivaafrika-hmh7-mk3-14ch').encode({ ...DEFAULT_STATE });
  assert.equal(out[0], 128); // pan coarse at 270 of 540 (32768 >> 8)
  assert.equal(out[2], 128); // tilt coarse at 135 of 270
});

test('9ch profile channel order', () => {
  const out = getProfile('vivaafrika-hmh7-mk3-9ch').encode({ ...DEFAULT_STATE, pan: 0, tilt: 270, intensity: 100, red: 1, green: 2, blue: 3, white: 4, speed: 9 });
  assert.deepEqual(out, [0, 255, 255, 1, 2, 3, 4, 9, 0]);
});

test('reset channel is never triggered by normal state', () => {
  for (const id of ['vivaafrika-hmh7-mk3-14ch', 'vivaafrika-hmh7-mk3-9ch']) {
    const p = getProfile(id);
    const out = p.encode({ ...DEFAULT_STATE, intensity: 100 });
    assert.equal(out[p.resetChannel - 1], 0);
  }
});

test('out-of-range and garbage values are clamped', () => {
  const out = getProfile('vivaafrika-hmh7-mk3-14ch').encode({ ...DEFAULT_STATE, red: 999, green: -5, blue: 'abc', pan: 9999 });
  assert.equal(out[6], 255);
  assert.equal(out[7], 0);
  assert.equal(out[8], 0);
  assert.equal(out[0], 255);
});

test('unknown profile throws a clear error', () => {
  assert.throws(() => getProfile('nope'), /Unknown fixture profile "nope"/);
});

test('validatePatch finds overlaps, bad addresses and duplicates', () => {
  const p = 'vivaafrika-hmh7-mk3-14ch';
  assert.deepEqual(validatePatch([{ id: 'a', name: 'A', profile: p, address: 1 }, { id: 'b', name: 'B', profile: p, address: 15 }]), []);
  assert.match(validatePatch([{ id: 'a', name: 'A', profile: p, address: 1 }, { id: 'b', name: 'B', profile: p, address: 10 }])[0], /overlaps A on channel 10/);
  assert.match(validatePatch([{ id: 'a', name: 'A', profile: p, address: 500 }])[0], /does not fit/);
  assert.match(validatePatch([{ id: 'a', name: 'A', profile: p, address: 0 }])[0], /does not fit/);
  assert.match(validatePatch([{ id: 'a', name: 'A', profile: p, address: 1 }, { id: 'a', name: 'B', profile: p, address: 20 }])[0], /Duplicate/);
  assert.match(validatePatch([{ id: 'a', name: 'A', profile: 'x', address: 1 }])[0], /unknown profile/);
});

test('13-channel profile matches the QLC+ fixture that works with our lights', () => {
  const p = getProfile('vivaafrika-hmh7-mk3-13ch-qlc');
  assert.equal(p.channels, 13);
  const out = p.encode({ ...DEFAULT_STATE, intensity: 100, red: 10, green: 20, blue: 30, white: 40, pan: 540, tilt: 0, speed: 7, colorMacro: 9, strobe: 3 });
  assert.deepEqual(out, [255, 255, 0, 255, 0, 7, 10, 20, 30, 40, 9, 0, 0]);
  assert.ok(!p.features.includes('strobe'), 'no strobe channel in this mode');
});
