'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Show } = require('../src/show');
const { createLogger } = require('../src/logger');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lights-')), 'show.json');

function makeShow(opts = {}) {
  const logger = createLogger({ console: false, logDir: null });
  const show = new Show({ logger, filePath: null, ...opts });
  show.load();
  return { show, logger };
}

test('default show has 4 HMH-7 fixtures at 1, 15, 29, 43', () => {
  const { show } = makeShow();
  assert.deepEqual(show.fixtures.map((f) => f.address), [1, 15, 29, 43]);
  assert.ok(show.universe.every((v, i) => i % 14 === 5 ? v === 0 : true), 'all dimmers start at 0');
});

test('setting intensity writes the dimmer channel', () => {
  const { show } = makeShow();
  show.setFixtures(['hmh2'], { intensity: 100 });
  assert.equal(show.universe[15 + 5 - 1], 255); // fixture 2, CH6
  assert.equal(show.universe[1 + 5 - 1], 0); // fixture 1 untouched
});

test('blackout and grand master scale intensity but keep colour', () => {
  const { show } = makeShow();
  show.setFixtures(['hmh1'], { intensity: 100, red: 200 });
  show.setBlackout(true);
  assert.equal(show.universe[5], 0);
  assert.equal(show.universe[6], 200);
  show.setBlackout(false);
  show.setGrandMaster(50);
  assert.ok(show.universe[5] > 8 && show.universe[5] < 134);
});

test('bad input is rejected with status codes', () => {
  const { show } = makeShow();
  assert.throws(() => show.setFixtures(['nope'], { intensity: 1 }), (e) => e.status === 404);
  assert.throws(() => show.setFixtures(['hmh1'], { colour: 1 }), (e) => e.status === 400);
  assert.throws(() => show.setFixtures(['hmh1'], { intensity: 'lots' }), (e) => e.status === 400);
  assert.throws(() => show.setChannelOverride(513, 1), (e) => e.status === 400);
});

test('scenes saved in the same millisecond get unique ids', () => {
  const { show } = makeShow();
  show.saveScene('A'); show.saveScene('B'); show.saveScene('C');
  assert.equal(new Set(show.scenes.map((s) => s.id)).size, 3);
});

test('scene save/recall with fade interpolates over time', (t2) => {
  let t = 0;
  const { show } = makeShow({ now: () => t });
  t2.after(() => show.stop()); // stop the fade timer even if an assertion fails
  show.setFixtures(['hmh1'], { intensity: 0 });
  show.saveScene('Off');
  show.setFixtures(['hmh1'], { intensity: 100, strobe: 0 });
  show.saveScene('Full');
  const full = show.scenes.find((s) => s.name === 'Full');
  const off = show.scenes.find((s) => s.name === 'Off');
  show.recallScene(off.id, 0);
  assert.equal(show.states.get('hmh1').intensity, 0);

  show.recallScene(full.id, 1000);
  t = 500; show.tick();
  assert.equal(Math.round(show.states.get('hmh1').intensity), 50);
  t = 1000; show.tick();
  assert.equal(show.states.get('hmh1').intensity, 100);
  assert.equal(show.fades.size, 0);
  show.stop();
});

test('saving with an existing name updates the scene', () => {
  const { show } = makeShow();
  show.saveScene('Worship');
  show.saveScene('Worship');
  assert.equal(show.scenes.length, 1);
});

test('channel override wins over fixture values and can be cleared', () => {
  const { show } = makeShow();
  show.setChannelOverride(100, 77);
  assert.equal(show.universe[99], 77);
  show.setChannelOverride(100, null);
  assert.equal(show.universe[99], 0);
});

test('patch with overlaps is rejected and keeps the old patch', () => {
  const { show } = makeShow();
  const p = 'vivaafrika-hmh7-mk3-14ch';
  assert.throws(() => show.setPatch([{ id: 'a', name: 'A', profile: p, address: 1 }, { id: 'b', name: 'B', profile: p, address: 2 }]), (e) => e.status === 400 && e.problems.length === 1);
  assert.equal(show.fixtures.length, 4);
});

test('show persists to disk and reloads', () => {
  const file = tmpFile();
  const logger = createLogger({ console: false, logDir: null });
  const a = new Show({ logger, filePath: file });
  a.load();
  a.saveScene('Walk in');
  a.saveNow();
  const b = new Show({ logger, filePath: file });
  b.load();
  assert.equal(b.scenes[0].name, 'Walk in');
});

test('corrupt show file is kept as a backup and defaults are used', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{ this is not json');
  const logger = createLogger({ console: false, logDir: null });
  const s = new Show({ logger, filePath: file });
  s.load();
  assert.equal(s.fixtures.length, 4);
  const backups = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(logger.recent(10, 'error').length, 1);
});
