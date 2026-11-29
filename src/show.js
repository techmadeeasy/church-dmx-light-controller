'use strict';
// The show: patched fixtures, their live state, saved scenes, fades, blackout and
// grand master. Renders everything into a 512-byte DMX universe.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { DEFAULT_STATE, getProfile, validatePatch, PROFILES } = require('./fixtures');
const { applyEffect, normaliseEffect } = require('./effects');

const SNAP_FIELDS = new Set(['strobe', 'colorMacro', 'autoProgram']); // never fade these
const NUMERIC_FIELDS = Object.keys(DEFAULT_STATE);

const DEFAULT_ADDRESSES = [1, 17, 33];

function defaultShow() {
  // Our 3 moving heads: 14-channel mode (the manual's table), set to d001, d017, d033 on
  // their displays. Confirmed with Find my lights on the church PC.
  const fixtures = DEFAULT_ADDRESSES.map((address, i) => ({
    id: `hmh${i + 1}`,
    name: `Moving Head ${i + 1}`,
    profile: 'vivaafrika-hmh7-mk3-14ch',
    address,
  }));
  return { version: 1, fixtures, scenes: [], setlist: [] };
}

/**
 * Earlier versions assumed the manual's 14-channel layout at 1, 15, 29(, 43). Our lights
 * actually use the 13-channel layout from QLC+ at 1, 14, 27, so that saved patch never
 * worked past light 1. Convert exactly that untouched old default; leave anything else alone.
 */
function migrateOldDefaultPatch(fixtures, log) {
  const isOldDefault = (profile, step) => fixtures.length >= 3 && fixtures.length <= 4 && fixtures.every((f, i) =>
    f.id === `hmh${i + 1}` && f.profile === profile && Number(f.address) === 1 + i * step);
  const old = isOldDefault('vivaafrika-hmh7-mk3-14ch', 14) || isOldDefault('vivaafrika-hmh7-mk3-13ch-qlc', 13);
  if (!old) return fixtures;
  const next = fixtures.slice(0, 3).map((f, i) => ({ ...f, profile: 'vivaafrika-hmh7-mk3-14ch', address: DEFAULT_ADDRESSES[i] }));
  log.warn('Converted an old default patch to our lights (14-channel at d001, d017, d033)', {
    before: fixtures.map((f) => f.address), after: next.map((f) => f.address),
  });
  return next;
}

class Show extends EventEmitter {
  constructor({ logger, filePath = null, tickMs = 25, now = () => Date.now(), presetsFile = null }) {
    super();
    this.presetsFile = presetsFile; // null = no presets (tests); server passes the real file
    this.log = logger;
    this.filePath = filePath;
    this.tickMs = tickMs;
    this.now = now;
    this.universe = new Uint8Array(512);
    this.fixtures = [];
    this.states = new Map(); // fixtureId -> state
    this.scenes = [];
    this.setlist = []; // scene ids of today's songs, in order
    this.fades = new Map(); // fixtureId -> { from, to, start, duration }
    this.blackout = false;
    this.grandMaster = 100;
    this.channelOverrides = new Map(); // channel(1-512) -> value, used by the channel test tool
    // "Find my lights": when set, only one address block is lit, everything else is dark.
    this.identify = null; // { address, profile, expiresAt }
    // Movement / colour chase running on top of the lights, locked to a tempo.
    this.effect = null; // normalised effect, see effects.js
    this.effectStart = 0;
    this._effectTimer = null;
    this.liveStates = new Map(); // what is actually being output, effect included
    this._identifyTimer = null;
    this._saveTimer = null;
    this._fadeTimer = null;
  }

  // ---------- persistence ----------
  load() {
    let data = defaultShow();
    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        this.log.info('Show loaded', { file: this.filePath, fixtures: data.fixtures.length, scenes: data.scenes.length });
      } catch (err) {
        const backup = `${this.filePath}.corrupt-${Date.now()}`;
        fs.copyFileSync(this.filePath, backup);
        this.log.error('Show file is unreadable; starting with defaults. The bad file was kept for inspection.', { err, backup });
        data = defaultShow();
      }
    } else {
      this.log.info('No saved show found; using default patch', { file: this.filePath });
    }
    const problems = validatePatch(data.fixtures || []);
    if (problems.length) {
      this.log.warn('Saved patch has problems; fixtures with problems are skipped', { problems });
    }
    this.fixtures = migrateOldDefaultPatch((data.fixtures || []).filter((f) => PROFILES[f.profile]), this.log);
    if (this.fixtures !== data.fixtures) this.scheduleSave();
    this.scenes = data.scenes || [];
    this.setlist = (data.setlist || []).filter((id) => this.scenes.some((sc) => sc.id === id));
    this._mergePresetSongs();
    for (const f of this.fixtures) this.states.set(f.id, { ...DEFAULT_STATE });
    this.render();
  }

  /**
   * Songs shipped in presets/songs.json (tracked in git, so updates bring them to every PC).
   * Any song whose name is not in this show yet is added, and appended to today's songs.
   * Songs already in the show are never overwritten, so local edits win.
   */
  _mergePresetSongs() {
    const file = this.presetsFile;
    if (!file || !fs.existsSync(file)) return;
    let songs;
    let looks;
    try {
      const preset = JSON.parse(fs.readFileSync(file, 'utf8'));
      songs = preset.songs || [];
      looks = preset.looks || [];
    } catch (err) {
      this.log.warn('presets/songs.json is unreadable; skipping preset songs', { err });
      return;
    }
    const added = [];
    const items = [...songs.map((x) => ({ ...x, kind: 'song' })), ...looks.map((x) => ({ ...x, kind: 'look' }))];
    for (const item of items) {
      if (!item.name || !item.states) continue;
      const existing = this.scenes.find((sc) => sc.name === item.name);
      if (existing) {
        // A preset that was never edited here follows the latest preset file.
        // (Older versions did not mark preset scenes, so identical light states also count.)
        const untouched = !existing.updatedAt
          && (existing.fromPreset || JSON.stringify(existing.states) === JSON.stringify(item.states));
        if (untouched && JSON.stringify([existing.states, existing.effect || null]) !== JSON.stringify([item.states, item.effect || null])) {
          existing.fromPreset = true;
          existing.states = item.states;
          if (item.effect) existing.effect = normaliseEffect(item.effect); else delete existing.effect;
          added.push(`${item.name} (refreshed)`);
        }
        continue;
      }
      const scene = {
        id: `scene-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
        name: item.name, kind: item.kind, states: item.states, createdAt: new Date().toISOString(), fromPreset: true,
      };
      if (item.effect) scene.effect = normaliseEffect(item.effect);
      this.scenes.push(scene);
      if (item.kind === 'song') this.setlist.push(scene.id);
      added.push(item.name);
    }
    if (added.length) {
      this.log.info('Added preset songs and looks', { added });
      this.scheduleSave();
    }
  }

  toJSON() {
    return { version: 1, fixtures: this.fixtures, scenes: this.scenes, setlist: this.setlist };
  }

  scheduleSave() {
    if (!this.filePath) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 300);
  }

  saveNow() {
    if (!this.filePath) return;
    clearTimeout(this._saveTimer);
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      // Write to a temp file then rename, so a crash mid-write never corrupts the show.
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.toJSON(), null, 2));
      fs.renameSync(tmp, this.filePath);
      this.log.debug('Show saved', { file: this.filePath });
    } catch (err) {
      this.log.error('Could not save show', { err, file: this.filePath });
    }
  }

  // ---------- patch ----------
  setPatch(fixtures) {
    const problems = validatePatch(fixtures);
    if (problems.length) {
      const err = new Error(`Patch rejected: ${problems.join('; ')}`);
      err.status = 400;
      err.problems = problems;
      throw err;
    }
    const old = this.states;
    this.states = new Map();
    for (const f of fixtures) this.states.set(f.id, old.get(f.id) || { ...DEFAULT_STATE });
    this.fixtures = fixtures.map((f) => ({ id: f.id, name: f.name, profile: f.profile, address: Number(f.address) }));
    this.fades.clear();
    this.log.info('Patch updated', { fixtures: this.fixtures });
    this.scheduleSave();
    this.render();
  }

  // ---------- live control ----------
  _requireFixture(id) {
    if (!this.states.has(id)) {
      const err = new Error(`Unknown fixture "${id}"`);
      err.status = 404;
      throw err;
    }
  }

  /** Change some fields on some fixtures immediately (cancels any fade on them). */
  setFixtures(ids, changes) {
    const clean = {};
    for (const [k, v] of Object.entries(changes || {})) {
      if (!NUMERIC_FIELDS.includes(k)) {
        const err = new Error(`Unknown property "${k}"`);
        err.status = 400;
        throw err;
      }
      if (!Number.isFinite(Number(v))) {
        const err = new Error(`Property "${k}" must be a number, got ${JSON.stringify(v)}`);
        err.status = 400;
        throw err;
      }
      clean[k] = Number(v);
    }
    for (const id of ids) this._requireFixture(id);
    for (const id of ids) {
      this.fades.delete(id);
      Object.assign(this.states.get(id), clean);
    }
    if (ids.length) this.activeSceneId = null; // the stage no longer matches a saved look
    this.log.debug('Fixtures changed', { ids, changes: clean });
    this.render();
  }

  setBlackout(on) {
    this.blackout = !!on;
    this.log.info(`Blackout ${this.blackout ? 'ON' : 'off'}`);
    this.render();
  }

  setGrandMaster(pct) {
    this.grandMaster = Math.min(100, Math.max(0, Number(pct) || 0));
    this.render();
  }

  /** Raw channel test: force a channel to a value regardless of fixtures. null clears it. */
  setChannelOverride(channel, value) {
    const ch = Number(channel);
    if (!Number.isInteger(ch) || ch < 1 || ch > 512) {
      const err = new Error(`Channel must be 1-512, got ${channel}`);
      err.status = 400;
      throw err;
    }
    if (value === null || value === undefined) this.channelOverrides.delete(ch);
    else this.channelOverrides.set(ch, Math.min(255, Math.max(0, Math.round(Number(value)))));
    this.log.info('Channel override', { channel: ch, value });
    this.render();
  }

  clearChannelOverrides() {
    this.channelOverrides.clear();
    this.render();
  }

  // ---------- movement & colour effects ----------
  _effectActive() {
    return !!this.effect && (this.effect.motion !== 'none' || this.effect.chase !== 'none');
  }

  _startEffect(effect) {
    this.effect = effect;
    this.effectStart = this.now();
    this._syncEffectTimer();
  }

  _syncEffectTimer() {
    if (this._effectActive() && !this._effectTimer) {
      this._effectTimer = setInterval(() => this.render(), 40); // 25 frames per second
      if (this._effectTimer.unref) this._effectTimer.unref();
    } else if (!this._effectActive() && this._effectTimer) {
      clearInterval(this._effectTimer);
      this._effectTimer = null;
    }
  }

  /** Change the running effect (any of motion, size, chase, palette, bpm). */
  setEffect(changes) {
    const prev = this.effect || { motion: 'none', chase: 'none', size: 'medium', palette: 'gold', bpm: 90 };
    const next = normaliseEffect({ ...prev, ...changes });
    // Keep the beat continuous when only the tempo changes, so lights don't jump.
    if (this.effect && next.bpm !== prev.bpm) {
      const beats = ((this.now() - this.effectStart) / 60000) * prev.bpm;
      this.effectStart = this.now() - (beats / next.bpm) * 60000;
    } else if (!this.effect || next.motion !== prev.motion) {
      this.effectStart = this.now();
    }
    this.effect = next;
    this.activeSceneId = null;
    this._syncEffectTimer();
    this.log.debug('Effect changed', { effect: next });
    this.render();
  }

  stopEffect() {
    if (!this.effect) return;
    this._startEffect(null);
    this.activeSceneId = null;
    this.render();
  }

  /** Tempo only: keeps the look live (does not count as changing the stage). */
  setTempo(bpm) {
    const active = this.activeSceneId;
    this.setEffect({ bpm });
    this.activeSceneId = active;
  }

  /**
   * Find my lights: light ONLY the block starting at `address`, as if a light of type
   * `profileId` were there (full white, pointing to the centre). Every other channel is 0,
   * so whichever light comes on is the one set to that address. Ignores master and blackout.
   * Ends by itself after ttlMs unless renewed, so a closed browser never leaves the stage dark.
   */
  setIdentify(address, profileId, ttlMs = 30000) {
    const profile = PROFILES[profileId];
    const a = Number(address);
    if (!profile) {
      const err = new Error(`Unknown fixture profile "${profileId}"`);
      err.status = 400;
      throw err;
    }
    if (!Number.isInteger(a) || a < 1 || a + profile.channels - 1 > 512) {
      const err = new Error(`Address must be 1-${513 - profile.channels} for ${profile.name}`);
      err.status = 400;
      throw err;
    }
    const isNew = !this.identify || this.identify.address !== a || this.identify.profile !== profileId;
    this.identify = { address: a, profile: profileId, expiresAt: this.now() + ttlMs };
    clearTimeout(this._identifyTimer);
    this._identifyTimer = setTimeout(() => {
      this.log.info('Find my lights timed out; lights restored');
      this.clearIdentify();
    }, ttlMs);
    if (this._identifyTimer.unref) this._identifyTimer.unref();
    if (isNew) {
      this.log.info('Find my lights', { address: a, profile: profileId });
      this.render();
    }
  }

  clearIdentify() {
    clearTimeout(this._identifyTimer);
    this._identifyTimer = null;
    if (!this.identify) return;
    this.identify = null;
    this.render();
  }

  /** Send the fixture's reset value for a moment. The fixture needs it held ~2 s. */
  resetFixture(id) {
    this._requireFixture(id);
    const fixture = this.fixtures.find((f) => f.id === id);
    const profile = getProfile(fixture.profile);
    if (!profile.resetChannel) {
      const err = new Error(`${fixture.name} has no reset channel`);
      err.status = 400;
      throw err;
    }
    const ch = fixture.address + profile.resetChannel - 1;
    this.log.warn('Resetting fixture', { id, channel: ch });
    this.setChannelOverride(ch, 175);
    setTimeout(() => this.setChannelOverride(ch, null), 3000).unref();
  }

  // ---------- scenes ----------
  /**
   * Save the stage as a scene. kind 'song' marks it as a worship song look.
   * addToSetlist appends it to today's songs. Returns the scene.
   */
  saveScene(name, ids = null, { kind, addToSetlist = false } = {}) {
    if (!name || typeof name !== 'string') {
      const err = new Error('Scene needs a name');
      err.status = 400;
      throw err;
    }
    const include = ids || this.fixtures.map((f) => f.id);
    const states = {};
    for (const id of include) {
      this._requireFixture(id);
      states[id] = { ...this._targetState(id) };
    }
    const existing = this.scenes.find((s) => s.name === name);
    let scene = existing;
    const effect = this._effectActive() ? { ...this.effect } : null;
    if (existing) {
      existing.states = states;
      if (effect) existing.effect = effect; else delete existing.effect;
      if (kind) existing.kind = kind;
      existing.updatedAt = new Date().toISOString();
      this.log.info('Scene updated', { name });
    } else {
      scene = { id: `scene-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, name, states, createdAt: new Date().toISOString() };
      if (kind) scene.kind = kind;
      if (effect) scene.effect = effect;
      this.scenes.push(scene);
      this.log.info('Scene saved', { name, fixtures: include.length });
    }
    if (addToSetlist && !this.setlist.includes(scene.id)) this.setlist.push(scene.id);
    this.scheduleSave();
    this.emit('change');
    return scene;
  }

  /** Set today's songs: an ordered list of scene ids. */
  setSetlist(ids) {
    if (!Array.isArray(ids)) {
      const err = new Error('Setlist must be a list of scene ids');
      err.status = 400;
      throw err;
    }
    for (const id of ids) {
      if (!this.scenes.some((sc) => sc.id === id)) {
        const err = new Error(`Unknown scene "${id}"`);
        err.status = 404;
        throw err;
      }
    }
    this.setlist = [...new Set(ids)];
    this.log.info('Setlist updated', { songs: this.setlist.length });
    this.scheduleSave();
    this.emit('change');
  }

  deleteScene(id) {
    const before = this.scenes.length;
    this.scenes = this.scenes.filter((s) => s.id !== id);
    this.setlist = this.setlist.filter((sid) => sid !== id);
    if (before === this.scenes.length) {
      const err = new Error(`Unknown scene "${id}"`);
      err.status = 404;
      throw err;
    }
    this.log.info('Scene deleted', { id });
    this.scheduleSave();
    this.emit('change');
  }

  recallScene(id, fadeMs = 0) {
    const scene = this.scenes.find((s) => s.id === id);
    if (!scene) {
      const err = new Error(`Unknown scene "${id}"`);
      err.status = 404;
      throw err;
    }
    const duration = Math.max(0, Number(fadeMs) || 0);
    const start = this.now();
    let skipped = 0;
    for (const [fid, target] of this._sceneTargets(scene)) {
      if (!this.states.has(fid)) { skipped++; continue; }
      const to = { ...DEFAULT_STATE, ...target };
      if (duration === 0) {
        this.fades.delete(fid);
        this.states.set(fid, to);
      } else {
        const from = { ...this.states.get(fid) };
        for (const k of SNAP_FIELDS) from[k] = to[k];
        this.fades.set(fid, { from, to, start, duration });
      }
    }
    if (skipped) this.log.warn('Scene refers to fixtures no longer patched', { scene: scene.name, skipped });
    this.activeSceneId = id;
    this._startEffect(scene.effect ? normaliseEffect(scene.effect) : null);
    this.log.info('Scene recalled', { name: scene.name, fadeMs: duration, effect: this.effect });
    if (duration > 0) this._ensureFadeTimer();
    this.render();
  }

  /**
   * Pair a scene's saved states with today's lights. States saved for a light that is
   * still patched go to that light. Leftover states (saved under a light id that no longer
   * exists, e.g. after re-patching) go to the remaining lights in stage order, so a song
   * never silently skips a light.
   */
  _sceneTargets(scene) {
    const pairs = [];
    const leftovers = Object.entries(scene.states).filter(([fid]) => !this.states.has(fid)).map(([, st]) => st);
    for (const f of this.fixtures) {
      if (scene.states[f.id]) pairs.push([f.id, scene.states[f.id]]);
      else if (leftovers.length) pairs.push([f.id, leftovers.shift()]);
    }
    return pairs;
  }

  _targetState(id) {
    const fade = this.fades.get(id);
    return fade ? fade.to : this.states.get(id);
  }

  _ensureFadeTimer() {
    if (this._fadeTimer) return;
    this._fadeTimer = setInterval(() => this.tick(), this.tickMs);
  }

  /** Advance fades. Public so tests can drive time manually. */
  tick() {
    const t = this.now();
    for (const [id, fade] of this.fades) {
      const p = Math.min(1, (t - fade.start) / fade.duration);
      const s = {};
      for (const k of NUMERIC_FIELDS) s[k] = fade.from[k] + (fade.to[k] - fade.from[k]) * p;
      this.states.set(id, s);
      if (p >= 1) {
        this.states.set(id, { ...fade.to });
        this.fades.delete(id);
      }
    }
    if (this.fades.size === 0 && this._fadeTimer) {
      clearInterval(this._fadeTimer);
      this._fadeTimer = null;
    }
    this.render();
  }

  stop() {
    clearTimeout(this._identifyTimer);
    clearInterval(this._effectTimer);
    this._effectTimer = null;
    if (this._fadeTimer) clearInterval(this._fadeTimer);
    this._fadeTimer = null;
    this.saveNow();
  }

  // ---------- output ----------
  render() {
    const u = new Uint8Array(512);
    if (this.identify) {
      const { address, profile } = this.identify;
      const values = getProfile(profile).encode({
        ...DEFAULT_STATE, intensity: 100, red: 255, green: 255, blue: 255, white: 255,
      });
      values.forEach((v, i) => { u[address - 1 + i] = v; });
      this.universe = u;
      this.emit('change');
      return;
    }
    const master = this.blackout ? 0 : this.grandMaster / 100;
    const live = applyEffect(this.fixtures.map((f) => ({ id: f.id, state: this.states.get(f.id) })),
      this._effectActive() ? this.effect : null, this.now() - this.effectStart);
    this.liveStates = live;
    for (const f of this.fixtures) {
      const state = live.get(f.id);
      const profile = getProfile(f.profile);
      const values = profile.encode({ ...state, intensity: state.intensity * master });
      if (values.length !== profile.channels) {
        this.log.error('Profile produced the wrong number of channels', { profile: f.profile, got: values.length });
        continue;
      }
      values.forEach((v, i) => { u[f.address - 1 + i] = v; });
    }
    for (const [ch, v] of this.channelOverrides) u[ch - 1] = v;
    this.universe = u;
    this.emit('change');
  }

  snapshot() {
    return {
      fixtures: this.fixtures.map((f) => ({
        ...f,
        profileName: PROFILES[f.profile].name,
        channels: PROFILES[f.profile].channels,
        state: this.states.get(f.id),
        live: this.liveStates.get(f.id) || this.states.get(f.id),
        fading: this.fades.has(f.id),
      })),
      scenes: this.scenes.map((s) => ({
        id: s.id, name: s.name, kind: s.kind || 'look', fixtureCount: Object.keys(s.states).length,
        effect: s.effect || null,
        // Colours of the look, so the UI can show what it will look like before you press it.
        preview: this._sceneTargets(s).slice(0, 8).map(([, st]) => st).map((st) => {
          const v = { ...DEFAULT_STATE, ...st };
          return { red: v.red, green: v.green, blue: v.blue, white: v.white, intensity: v.intensity };
        }),
      })),
      activeSceneId: this.activeSceneId || null,
      setlist: this.setlist,
      effect: this.effect,
      identify: this.identify ? { address: this.identify.address, profile: this.identify.profile } : null,
      blackout: this.blackout,
      grandMaster: this.grandMaster,
      overrides: Object.fromEntries(this.channelOverrides),
    };
  }
}

module.exports = { Show, defaultShow };
