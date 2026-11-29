'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyEffect, normaliseEffect, beatsPerCycle, beatsPerColour } = require('../src/effects');
const { Show } = require('../src/show');
const { createLogger } = require('../src/logger');
const { DEFAULT_STATE } = require('../src/fixtures');

const lights = (n = 3) => Array.from({ length: n }, (_, i) => ({ id: `l${i}`, state: { ...DEFAULT_STATE, intensity: 80 } }));

test('slow songs move and change colour far slower than fast songs', () => {
  assert.equal(beatsPerCycle(126), 4);
  assert.equal(beatsPerCycle(96), 8);
  assert.equal(beatsPerCycle(68), 16);
  const secondsPerCycle = (bpm) => (beatsPerCycle(bpm) * 60) / bpm;
  assert.ok(secondsPerCycle(68) > 10, 'a ballad drifts');
  assert.ok(secondsPerCycle(126) < 2.5, 'praise swings');
  assert.ok(beatsPerColour(68) > beatsPerColour(126));
});

test('no effect leaves lights as they are', () => {
  const ls = lights();
  const out = applyEffect(ls, null, 1234);
  assert.equal(out.get('l0'), ls[0].state);
});

test('sweep moves pan around the light\'s own position, fanned across lights', () => {
  const fx = normaliseEffect({ motion: 'sweep', size: 'medium', bpm: 120 });
  const ls = lights();
  const quarter = (60000 / 120) * 1; // one beat = a quarter of a 4-beat cycle
  const out = applyEffect(ls, fx, quarter);
  assert.ok(Math.abs(out.get('l0').pan - (270 + 70)) < 0.5, 'first light at the peak of its swing');
  assert.notEqual(Math.round(out.get('l1').pan), Math.round(out.get('l0').pan), 'lights are out of phase');
  assert.equal(out.get('l0').tilt, 135, 'sweep does not tilt');
  for (const s of out.values()) assert.ok(s.pan >= 0 && s.pan <= 540);
});

test('colour chase steps through the palette on the beat, offset per light', () => {
  const fx = normaliseEffect({ chase: 'step', palette: 'rainbow', bpm: 120 });
  const out0 = applyEffect(lights(), fx, 0);
  const out1 = applyEffect(lights(), fx, 500); // one beat later at 120 BPM
  assert.deepEqual([out0.get('l0').red, out0.get('l0').green], [255, 0]);
  assert.notDeepEqual([out0.get('l0').red, out0.get('l0').green, out0.get('l0').blue], [out0.get('l1').red, out0.get('l1').green, out0.get('l1').blue]);
  assert.deepEqual([out1.get('l0').red, out1.get('l0').green, out1.get('l0').blue], [out0.get('l1').red, out0.get('l1').green, out0.get('l1').blue], 'colours pass along the lights');
  assert.equal(out0.get('l0').pan, 270, 'chase alone does not move');
});

test('effects never add strobe and bad input is cleaned up', () => {
  const fx = normaliseEffect({ motion: 'spin!!', chase: 'x', bpm: 999, palette: 'nope' });
  assert.deepEqual(fx, { motion: 'none', size: 'medium', chase: 'none', palette: 'gold', bpm: 180 });
  const out = applyEffect(lights(), normaliseEffect({ motion: 'circle', chase: 'smooth', bpm: 140 }), 777);
  for (const s of out.values()) assert.equal(s.strobe, 0);
});

test('show: effect is saved with a song, plays on recall, and a still look stops it', () => {
  let t = 0;
  const show = new Show({ logger: createLogger({ console: false, logDir: null }).forComponent('t'), now: () => t });
  show.load();
  show.setFixtures(['hmh1', 'hmh2', 'hmh3'], { intensity: 100 });
  show.setEffect({ motion: 'sweep', chase: 'step', palette: 'gold', bpm: 126 });
  const song = show.saveScene('Fast song', null, { kind: 'song' });
  show.stopEffect();
  show.saveScene('Sermon');
  assert.equal(show.snapshot().scenes.find((s) => s.name === 'Sermon').effect, null);

  show.recallScene(song.id);
  assert.equal(show.effect.bpm, 126);
  t = 476; // one beat at 126 BPM
  show.render();
  const pans = [1, 14, 27].map((a) => show.universe[a - 1]);
  assert.ok(new Set(pans).size > 1, 'lights are moving out of phase');

  // Tap tempo keeps the song live and the beat continuous.
  show.setTempo(100);
  assert.equal(show.activeSceneId, song.id);
  assert.equal(show.effect.bpm, 100);

  show.recallScene(show.scenes.find((s) => s.name === 'Sermon').id);
  assert.equal(show.effect, null, 'still look stops movement');
  show.stop();
});
