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

test('default show is our 3 HMH-7s: 14-channel at d001, d017, d033', () => {
  const { show } = makeShow();
  assert.deepEqual(show.fixtures.map((f) => f.address), [1, 17, 33]);
  assert.deepEqual(show.fixtures.map((f) => f.id), ['hmh1', 'hmh2', 'hmh3']);
  assert.ok(show.fixtures.every((f) => f.profile === 'vivaafrika-hmh7-mk3-14ch'));
  for (const a of [1, 17, 33]) assert.equal(show.universe[(a - 1) + 5], 0, 'dimmers start at 0');
});

test('setting intensity writes the dimmer channel', () => {
  const { show } = makeShow();
  show.setFixtures(['hmh2'], { intensity: 100 });
  assert.equal(show.universe[(17 - 1) + (6 - 1)], 255); // fixture 2 at 17, CH6
  assert.equal(show.universe[(1 - 1) + (6 - 1)], 0); // fixture 1 untouched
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
  assert.equal(show.fixtures.length, 3);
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
  assert.equal(s.fixtures.length, 3);
  const backups = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(logger.recent(10, 'error').length, 1);
});

test('song looks and today\'s setlist: save, order, persist, delete', () => {
  const file = tmpFile();
  const { show } = makeShow({ filePath: file });
  show.setFixtures(['hmh1'], { intensity: 80, red: 255, green: 120, blue: 0 });
  const a = show.saveScene('Glorious in all your ways', null, { kind: 'song', addToSetlist: true });
  const b = show.saveScene('Your word is truth and life', null, { kind: 'song', addToSetlist: true });
  show.saveScene('Preaching');
  let snap = show.snapshot();
  assert.deepEqual(snap.setlist, [a.id, b.id]);
  assert.equal(snap.scenes.find((s) => s.id === a.id).kind, 'song');
  assert.equal(snap.scenes.find((s) => s.name === 'Preaching').kind, 'look');
  assert.equal(snap.scenes[0].preview.length, 3, 'preview only covers patched lights');

  // Re-saving a song does not add it twice; reorder works; unknown ids are rejected.
  show.saveScene('Glorious in all your ways', null, { kind: 'song', addToSetlist: true });
  show.setSetlist([b.id, a.id]);
  assert.deepEqual(show.setlist, [b.id, a.id]);
  assert.throws(() => show.setSetlist(['nope']), (e) => e.status === 404);

  show.saveNow();
  const { show: again } = makeShow({ filePath: file });
  assert.deepEqual(again.setlist, [b.id, a.id]);

  again.deleteScene(b.id);
  assert.deepEqual(again.setlist, [a.id], 'deleting a song removes it from today');
});

test('find my lights: only the probed address block is lit, then everything comes back', async () => {
  const { show } = makeShow();
  show.setFixtures(['hmh1', 'hmh2', 'hmh3'], { intensity: 50 });
  show.setBlackout(true);
  show.setIdentify(15, 'vivaafrika-hmh7-mk3-14ch');
  const u = show.universe;
  assert.equal(u[15 - 1 + 5], 255, 'dimmer of the block at 15 is full, even in blackout');
  assert.equal(u[15 - 1 + 9], 255, 'white is full');
  assert.equal(u[1 - 1 + 5], 0, 'light at 1 is dark');
  assert.equal(u[29 - 1 + 5], 0, 'light at 29 is dark');
  assert.equal(show.snapshot().identify.address, 15);

  // 9-channel probe uses the 9-channel layout (dimmer on the 3rd channel).
  show.setIdentify(20, 'vivaafrika-hmh7-mk3-9ch');
  assert.equal(show.universe[20 - 1 + 2], 255);

  assert.throws(() => show.setIdentify(510, 'vivaafrika-hmh7-mk3-14ch'), (e) => e.status === 400);

  show.clearIdentify();
  assert.equal(show.snapshot().identify, null);
  show.setBlackout(false);
  assert.ok(show.universe[5] > 8, 'normal output restored');

  // Times out by itself if the browser goes away.
  show.setIdentify(1, 'vivaafrika-hmh7-mk3-14ch', 20);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(show.identify, null);
  show.stop();
});

test('preset songs are added once, appended to today, and never overwrite local edits', () => {
  const presets = tmpFile();
  fs.writeFileSync(presets, JSON.stringify({ songs: [
    { name: 'Song A', states: { hmh1: { intensity: 80 } } },
    { name: 'Song B', states: { hmh1: { intensity: 40 } } },
  ], looks: [{ name: 'Sermon', states: { hmh1: { intensity: 100 } } }] }));
  const file = tmpFile();
  const { show } = makeShow({ filePath: file, presetsFile: presets });
  assert.deepEqual(show.setlist.map((id) => show.scenes.find((s) => s.id === id).name), ['Song A', 'Song B']);
  assert.equal(show.scenes.find((s) => s.name === 'Sermon').kind, 'look', 'service looks are not songs');
  show.setFixtures(['hmh1'], { intensity: 10 });
  show.saveScene('Song A', null, { kind: 'song' }); // local edit
  show.saveNow();
  const { show: again } = makeShow({ filePath: file, presetsFile: presets });
  assert.equal(again.scenes.filter((s) => s.name === 'Song A').length, 1, 'not duplicated');
  assert.equal(again.scenes.find((s) => s.name === 'Song A').states.hmh1.intensity, 10, 'local edit kept');
});

test('untouched preset songs pick up new movement from the preset file; edited ones do not', () => {
  const presets = tmpFile();
  const st = { hmh1: { intensity: 80 } };
  fs.writeFileSync(presets, JSON.stringify({ songs: [{ name: 'A', states: st }, { name: 'B', states: st }] }));
  const file = tmpFile();
  const { show } = makeShow({ filePath: file, presetsFile: presets });
  show.setFixtures(['hmh1'], { intensity: 20 });
  show.saveScene('B', null, { kind: 'song' }); // edited here
  show.saveNow();
  show.stop();
  fs.writeFileSync(presets, JSON.stringify({ songs: [
    { name: 'A', states: st, effect: { motion: 'sweep', bpm: 120 } },
    { name: 'B', states: st, effect: { motion: 'sweep', bpm: 120 } },
  ] }));
  const { show: again } = makeShow({ filePath: file, presetsFile: presets });
  assert.equal(again.scenes.find((s) => s.name === 'A').effect.motion, 'sweep');
  assert.equal(again.scenes.find((s) => s.name === 'B').effect, undefined, 'local edit wins');
  again.stop();
});

test('old default patches convert to our lights (14-channel at 1, 17, 33); custom patches are kept', () => {
  const P14 = 'vivaafrika-hmh7-mk3-14ch';
  for (const [profile, addrs] of [[P14, [1, 15, 29]], ['vivaafrika-hmh7-mk3-13ch-qlc', [1, 14, 27]]]) {
    const file = tmpFile();
    fs.writeFileSync(file, JSON.stringify({ fixtures: addrs.map((a, i) => ({ id: `hmh${i + 1}`, name: `Moving Head ${i + 1}`, profile, address: a })), scenes: [] }));
    const { show } = makeShow({ filePath: file });
    assert.deepEqual(show.fixtures.map((f) => [f.address, f.profile]), [[1, P14], [17, P14], [33, P14]]);
    show.stop();
  }
  const custom = tmpFile();
  fs.writeFileSync(custom, JSON.stringify({ fixtures: [{ id: 'hmh1', name: 'A', profile: P14, address: 1 }, { id: 'x', name: 'B', profile: P14, address: 30 }], scenes: [] }));
  const { show: kept } = makeShow({ filePath: custom });
  assert.deepEqual(kept.fixtures.map((f) => f.address), [1, 30]);
  kept.stop();
});

test('a song saved for light ids that no longer exist still drives every light, in stage order', () => {
  const { show } = makeShow();
  show.setFixtures(['hmh1', 'hmh2', 'hmh3'], { intensity: 100, red: 10 });
  const song = show.saveScene('Song');
  // Re-patch the way the old Find my lights did: light 3 got a random id.
  const P14 = 'vivaafrika-hmh7-mk3-14ch';
  show.setPatch([
    { id: 'hmh1', name: '1', profile: P14, address: 1 },
    { id: 'hmh2', name: '2', profile: P14, address: 17 },
    { id: 'fx-random-2', name: '3', profile: P14, address: 33 },
  ]);
  show.setFixtures(['hmh1', 'hmh2', 'fx-random-2'], { intensity: 0 });
  show.recallScene(song.id);
  assert.equal(show.universe[(33 - 1) + 5], 255, 'light 3 follows the song');
  assert.equal(show.snapshot().scenes[0].preview.length, 3);
  show.stop();
});
