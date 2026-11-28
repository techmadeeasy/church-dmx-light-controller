'use strict';
// The show: patched fixtures, their live state, saved scenes, fades, blackout and
// grand master. Renders everything into a 512-byte DMX universe.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { DEFAULT_STATE, getProfile, validatePatch, PROFILES } = require('./fixtures');

const SNAP_FIELDS = new Set(['strobe', 'colorMacro', 'autoProgram']); // never fade these
const NUMERIC_FIELDS = Object.keys(DEFAULT_STATE);

function defaultShow() {
  // 4 moving heads in 14-channel mode, addressed back to back.
  const fixtures = [1, 2, 3, 4].map((n) => ({
    id: `hmh${n}`,
    name: `Moving Head ${n}`,
    profile: 'vivaafrika-hmh7-mk3-14ch',
    address: 1 + (n - 1) * 14,
  }));
  return { version: 1, fixtures, scenes: [] };
}

class Show extends EventEmitter {
  constructor({ logger, filePath = null, tickMs = 25, now = () => Date.now() }) {
    super();
    this.log = logger;
    this.filePath = filePath;
    this.tickMs = tickMs;
    this.now = now;
    this.universe = new Uint8Array(512);
    this.fixtures = [];
    this.states = new Map(); // fixtureId -> state
    this.scenes = [];
    this.fades = new Map(); // fixtureId -> { from, to, start, duration }
    this.blackout = false;
    this.grandMaster = 100;
    this.channelOverrides = new Map(); // channel(1-512) -> value, used by the channel test tool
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
    this.fixtures = (data.fixtures || []).filter((f) => PROFILES[f.profile]);
    this.scenes = data.scenes || [];
    for (const f of this.fixtures) this.states.set(f.id, { ...DEFAULT_STATE });
    this.render();
  }

  toJSON() {
    return { version: 1, fixtures: this.fixtures, scenes: this.scenes };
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
  saveScene(name, ids = null) {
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
    if (existing) {
      existing.states = states;
      existing.updatedAt = new Date().toISOString();
      this.log.info('Scene updated', { name });
    } else {
      this.scenes.push({ id: `scene-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, name, states, createdAt: new Date().toISOString() });
      this.log.info('Scene saved', { name, fixtures: include.length });
    }
    this.scheduleSave();
    this.emit('change');
  }

  deleteScene(id) {
    const before = this.scenes.length;
    this.scenes = this.scenes.filter((s) => s.id !== id);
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
    for (const [fid, target] of Object.entries(scene.states)) {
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
    this.log.info('Scene recalled', { name: scene.name, fadeMs: duration });
    if (duration > 0) this._ensureFadeTimer();
    this.render();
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
    if (this._fadeTimer) clearInterval(this._fadeTimer);
    this._fadeTimer = null;
    this.saveNow();
  }

  // ---------- output ----------
  render() {
    const u = new Uint8Array(512);
    const master = this.blackout ? 0 : this.grandMaster / 100;
    for (const f of this.fixtures) {
      const state = this.states.get(f.id);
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
        fading: this.fades.has(f.id),
      })),
      scenes: this.scenes.map((s) => ({ id: s.id, name: s.name, fixtureCount: Object.keys(s.states).length })),
      blackout: this.blackout,
      grandMaster: this.grandMaster,
      overrides: Object.fromEntries(this.channelOverrides),
    };
  }
}

module.exports = { Show, defaultShow };
