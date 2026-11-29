'use strict';
/* Browser UI. Talks to the controller over REST (/api/...) and a WebSocket (/ws).
   Two views: the Show view (what volunteers use every Sunday) and Setup (#setup/...),
   which holds everything technical: output, addresses, channel test, logs. */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

let state = { fixtures: [], scenes: [], blackout: false, grandMaster: 100, overrides: {}, activeSceneId: null };
let dmx = new Array(512).fill(0);
let profiles = [];
let status = null;
let wsUp = false;
let selected = new Set(JSON.parse(safeStorage('get', 'selected') || '[]'));
let fadeSec = Number(safeStorage('get', 'fadeSec') ?? 2);
let ws = null;
let unseenErrors = 0;
let dragging = false;
let editingLooks = false;
let lastStruct = '';

// ---------- error reporting: browser problems end up in the controller's log ----------
function reportToServer(level, msg, details) {
  fetch('/api/client-log', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level, msg, details }),
  }).catch(() => {});
}
window.addEventListener('error', (e) => reportToServer('error', `UI error: ${e.message}`, { src: e.filename, line: e.lineno, col: e.colno, stack: e.error && e.error.stack }));
window.addEventListener('unhandledrejection', (e) => reportToServer('error', `UI promise error: ${e.reason && e.reason.message}`, { stack: e.reason && e.reason.stack }));

function safeStorage(op, key, val) {
  try { return op === 'get' ? localStorage.getItem(key) : localStorage.setItem(key, val); } catch { return null; }
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `${method} ${url} failed (${res.status})`);
    err.problems = data.problems;
    toast(err.message, true);
    throw err;
  }
  return data;
}

function toast(text, isError = false, ms = 5000) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.toggle('err', isError);
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, ms);
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- websocket ----------
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => { wsUp = true; renderStatus(); };
  ws.onclose = () => { wsUp = false; renderStatus(); setTimeout(connect, 1500); };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'state') {
      const struct = JSON.stringify({ ...msg.state, fixtures: msg.state.fixtures.map(({ live, ...rest }) => rest) });
      state = msg.state;
      dmx = msg.dmx;
      stateReceived = true;
      // While an effect runs only the live colours change: update the lamps, not the whole page,
      // so buttons are never swapped out from under a finger.
      if (struct === lastStruct) updateLamps(); else renderAll();
      lastStruct = struct;
    } else if (msg.type === 'log') {
      if (msg.entry.level === 'error') {
        unseenErrors++;
        updateBadges();
      }
      if (currentSection() === 'logs') loadLogs();
    } else if (msg.type === 'error') {
      toast(msg.error, true);
    }
  };
}

function send(msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

// Throttle fader moves to one message per animation frame.
let pendingChanges = null;
function setSelected(changes) {
  if (!selected.size) return;
  pendingChanges = { ...(pendingChanges || {}), ...changes };
  if (setSelected.raf) return;
  setSelected.raf = requestAnimationFrame(() => {
    setSelected.raf = null;
    send({ type: 'set', ids: [...selected], changes: pendingChanges });
    pendingChanges = null;
  });
}

// ---------- views (Show / Setup) ----------
function currentSection() {
  const m = location.hash.match(/^#setup\/?(\w+)?/);
  return m ? (m[1] || 'output') : null;
}
function route() {
  const sec = currentSection();
  $('#view-show').hidden = !!sec;
  $('#view-setup').hidden = !sec;
  closePop();
  if (!sec) { stopFinder(); renderAll(); return; }
  $$('.setup-nav a').forEach((a) => a.classList.toggle('active', a.dataset.sec === sec));
  $$('.setup-sec').forEach((s) => { s.hidden = s.id !== `sec-${sec}`; });
  if (sec === 'output') loadOutput();
  if (sec === 'lights') loadPatchDraft();
  if (sec === 'find') startFinder(); else stopFinder();
  if (sec === 'channels') renderDmx();
  if (sec === 'logs') { unseenErrors = 0; updateBadges(); loadLogs(); }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);
$('#setupBtn').onclick = () => { location.hash = '#setup/output'; };
$('#backToShow').onclick = () => { location.hash = ''; };

function updateBadges() {
  for (const id of ['#setupBadge', '#logBadge']) {
    $(id).textContent = unseenErrors;
    $(id).hidden = unseenErrors === 0;
  }
}

// ---------- colour helpers ----------
const hex = (n) => Math.round(n).toString(16).padStart(2, '0');
const toHex = (s) => `#${hex(s.red)}${hex(s.green)}${hex(s.blue)}`;
const fromHex = (h) => ({ red: parseInt(h.slice(1, 3), 16), green: parseInt(h.slice(3, 5), 16), blue: parseInt(h.slice(5, 7), 16) });
function mixRgb(s) {
  const w = s.white || 0;
  const c = (v) => Math.min(255, Math.round(v + w * 0.8));
  return `rgb(${c(s.red)},${c(s.green)},${c(s.blue)})`;
}
function lampColor(s) {
  const k = s.intensity / 100;
  const w = s.white;
  const c = (v) => Math.min(255, Math.round((v + w * 0.8) * k));
  return `rgb(${c(s.red)},${c(s.green)},${c(s.blue)})`;
}

const SWATCHES = [
  ['Red', { red: 255, green: 0, blue: 0, white: 0 }],
  ['Amber', { red: 255, green: 122, blue: 0, white: 0 }],
  ['Yellow', { red: 255, green: 208, blue: 0, white: 0 }],
  ['Green', { red: 0, green: 255, blue: 64, white: 0 }],
  ['Cyan', { red: 0, green: 229, blue: 255, white: 0 }],
  ['Blue', { red: 0, green: 48, blue: 255, white: 0 }],
  ['Purple', { red: 122, green: 0, blue: 255, white: 0 }],
  ['Pink', { red: 255, green: 42, blue: 168, white: 0 }],
  ['Warm', { red: 255, green: 150, blue: 60, white: 180 }],
  ['White', { red: 255, green: 255, blue: 255, white: 255 }],
];
const swatchFace = (v) => (v.white ? (v.blue < 100 ? '#ffcf96' : '#ffffff') : `rgb(${v.red},${v.green},${v.blue})`);
$('#swatches').innerHTML = SWATCHES.map(([n, v], i) =>
  `<button data-sw="${i}" title="${n}" aria-label="${n}" style="background:${swatchFace(v)}"><span>${n}</span></button>`).join('');
$('#swatches').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sw]');
  if (b) setSelected(SWATCHES[Number(b.dataset.sw)][1]);
});

// ---------- render ----------
function renderAll() {
  document.body.classList.toggle('is-blackout', state.blackout);
  renderMasters();
  if (currentSection()) {
    if (currentSection() === 'channels') renderDmx();
    // The page can open (e.g. after a refresh) before the saved lights arrive. Fill the list
    // as soon as they do, and follow saves from other screens, unless there are unsaved edits.
    if (currentSection() === 'lights' && !patchDirty && savedPatchKey() !== patchLoadedFrom) loadPatchDraft();
    return;
  }
  // Only rebuild the song and look buttons when they really change. During a fade the
  // show updates ~20 times a second; rebuilding buttons that often swallows taps
  // (the button under your finger is replaced before you lift it).
  const listsKey = JSON.stringify([state.scenes, state.setlist, state.activeSceneId, editingSongs, editingLooks]);
  if (listsKey !== renderAll.listsKey) {
    renderAll.listsKey = listsKey;
    renderSongs();
    renderLooks();
  }
  renderFixtures();
  renderFx();
  renderControls();
}

function renderMasters() {
  $('#blackoutBtn').classList.toggle('on', state.blackout);
  $('#blackoutBtn').textContent = state.blackout ? 'Blackout on' : 'Blackout';
  $('#blackoutBanner').hidden = !state.blackout;
  if (document.activeElement !== $('#grandMaster')) $('#grandMaster').value = state.grandMaster;
  $('#gmOut').textContent = `${Math.round(state.grandMaster)}%`;
}

// ---------- today's songs + other looks (saved scenes) ----------
const beamsHtml = (s) => (s.preview || []).map((p) =>
  `<span style="--c:${mixRgb(p)};--a:${p.intensity > 0 ? Math.max(0.25, p.intensity / 100) : 0}"></span>`).join('');
const songs = () => (state.setlist || []).map((id) => state.scenes.find((s) => s.id === id)).filter(Boolean);
const isSong = (s) => s.kind === 'song';
let editingSongs = false;
const FX_WORDS = { none: 'still', wave: 'wave', sweep: 'sweep', circle: 'circle', figure8: 'figure 8' };

function nextSongAfterActive() {
  const list = songs();
  const idx = list.findIndex((s) => s.id === state.activeSceneId);
  return idx === -1 ? list[0] : list[idx + 1];
}

function renderSongs() {
  const list = songs();
  $('#songList').classList.toggle('editing', editingSongs);
  const next = nextSongAfterActive();
  $('#nextSong').textContent = next ? `Next: ${next.name}` : list.length ? 'Last song is playing' : 'Next song';
  $('#nextSong').disabled = !next;
  $('#songList').innerHTML = list.map((s, i) => {
    const active = s.id === state.activeSceneId;
    return `<li class="song ${active ? 'active' : ''}" data-song="${escapeHtml(s.id)}" role="button" tabindex="0" aria-pressed="${active}">
      <span class="num">${i + 1}</span>
      <span class="title">${escapeHtml(s.name)}${s.effect ? `<small>${s.effect.bpm} BPM, ${FX_WORDS[s.effect.motion] || ''}</small>` : ''}</span>
      <span class="strip" aria-hidden="true">${beamsHtml(s)}</span>
      ${active ? '<span class="live">Live</span>' : ''}
      ${editingSongs ? `<span class="song-edit">
        <button data-move="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move up">Up</button>
        <button data-move="1" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Move down">Down</button>
        <button data-resave="${escapeHtml(s.name)}">Update</button>
        <button data-unlist class="del">Remove</button></span>` : ''}
    </li>`;
  }).join('') || '<li class="look-empty"><b>No songs for today yet</b>Set the lights for a song, then press <i>Save as song</i> and type the song’s name.</li>';

  // Library: saved songs that are not in today's list (for next week's playlist).
  const library = state.scenes.filter((s) => isSong(s) && !(state.setlist || []).includes(s.id));
  $('#songLibrary').hidden = !editingSongs || !library.length;
  $('#addSavedSong').innerHTML = '<option value="">Choose a song…</option>' +
    library.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join('');
  $('#songNames').innerHTML = state.scenes.filter(isSong).map((s) => `<option value="${escapeHtml(s.name)}">`).join('');
}

function setSetlist(ids) { return api('PUT', '/api/setlist', { ids }); }

$('#songList').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-song]');
  if (!row) return;
  const id = row.dataset.song;
  const ids = [...state.setlist];
  const i = ids.indexOf(id);
  const mv = e.target.closest('[data-move]');
  if (mv) {
    const j = i + Number(mv.dataset.move);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await setSetlist(ids);
    return;
  }
  const re = e.target.closest('[data-resave]');
  if (re) {
    if (confirm(`Replace "${re.dataset.resave}" with what the lights are doing now?`)) {
      await api('POST', '/api/scenes', { name: re.dataset.resave, kind: 'song' });
      toast(`Updated "${re.dataset.resave}"`);
    }
    return;
  }
  if (e.target.closest('[data-unlist]')) {
    ids.splice(i, 1);
    await setSetlist(ids);
    toast('Removed from today. The song is still saved for another week.');
    return;
  }
  if (!editingSongs) recallLook(id);
});
$('#songList').addEventListener('keydown', (e) => {
  const row = e.target.closest('[data-song]');
  if (row && e.target === row && (e.key === 'Enter' || e.key === ' ') && !editingSongs) { e.preventDefault(); e.stopPropagation(); recallLook(row.dataset.song); }
});
$('#addSavedSong').addEventListener('change', async (e) => {
  if (!e.target.value) return;
  await setSetlist([...state.setlist, e.target.value]);
});
$('#editSongs').onclick = () => {
  editingSongs = !editingSongs;
  $('#editSongs').setAttribute('aria-pressed', editingSongs);
  $('#editSongs').textContent = editingSongs ? 'Done' : 'Edit';
  renderSongs();
};
function playNextSong() {
  const next = nextSongAfterActive();
  if (next) recallLook(next.id);
}
$('#nextSong').onclick = playNextSong;

function renderLooks() {
  const grid = $('#lookGrid');
  grid.classList.toggle('editing', editingLooks);
  const looks = state.scenes.filter((s) => !isSong(s));
  if (!looks.length) {
    grid.innerHTML = '<div class="look-empty"><b>No other looks yet</b>For moments that are not songs, like walk-in, preaching or altar call. Set the lights, then press <i>Save as look</i>.</div>';
    return;
  }
  grid.innerHTML = looks.map((s) => {
    const active = s.id === state.activeSceneId;
    return `<div class="look ${active ? 'active' : ''}" role="button" tabindex="0" data-recall="${escapeHtml(s.id)}" aria-pressed="${active}">
      <div class="beams" aria-hidden="true">${beamsHtml(s)}</div>
      ${active ? '<span class="live">Live</span>' : ''}
      <span class="name">${escapeHtml(s.name)}</span>
      ${editingLooks ? `<span class="look-edit"><button data-update="${escapeHtml(s.name)}">Update</button><button class="del" data-del="${escapeHtml(s.id)}">Delete</button></span>` : ''}
    </div>`;
  }).join('');
}
$('#lookGrid').addEventListener('click', async (e) => {
  const upd = e.target.closest('[data-update]');
  const del = e.target.closest('[data-del]');
  if (upd) {
    if (confirm(`Replace "${upd.dataset.update}" with what the lights are doing now?`)) {
      await api('POST', '/api/scenes', { name: upd.dataset.update });
      toast(`Updated "${upd.dataset.update}"`);
    }
    return;
  }
  if (del) {
    const scene = state.scenes.find((s) => s.id === del.dataset.del);
    if (confirm(`Delete the look "${scene.name}"? This can't be undone.`)) await api('DELETE', `/api/scenes/${encodeURIComponent(del.dataset.del)}`);
    return;
  }
  const tile = e.target.closest('[data-recall]');
  if (tile && !editingLooks) recallLook(tile.dataset.recall);
});
$('#lookGrid').addEventListener('keydown', (e) => {
  const tile = e.target.closest('.look[data-recall]');
  if (tile && e.target === tile && (e.key === 'Enter' || e.key === ' ') && !editingLooks) { e.preventDefault(); e.stopPropagation(); recallLook(tile.dataset.recall); }
});
function recallLook(id) {
  return api('POST', `/api/scenes/${encodeURIComponent(id)}/recall`, { fadeMs: fadeSec * 1000 });
}
$('#editLooks').onclick = () => {
  editingLooks = !editingLooks;
  $('#editLooks').setAttribute('aria-pressed', editingLooks);
  $('#editLooks').textContent = editingLooks ? 'Done' : 'Edit';
  renderLooks();
};

function renderFade() {
  $$('#fadeSeg [data-fade]').forEach((b) => b.setAttribute('aria-checked', Number(b.dataset.fade) === fadeSec));
}
$('#fadeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-fade]');
  if (!b) return;
  fadeSec = Number(b.dataset.fade);
  safeStorage('set', 'fadeSec', String(fadeSec));
  renderFade();
});

// Save dialog: one dialog, two kinds (song or look).
let saveKind = 'song';
function openSave(kind) {
  saveKind = kind;
  const song = kind === 'song';
  $('#saveTitle').textContent = song ? 'Save as song' : 'Save as look';
  $('#saveNameLabel').textContent = song ? 'Song name' : 'Look name';
  $('#lookName').placeholder = song ? 'e.g. Glorious in all your ways' : 'e.g. Preaching';
  if (song) $('#lookName').setAttribute('list', 'songNames'); else $('#lookName').removeAttribute('list');
  $('#addTodayWrap').hidden = !song;
  $('#addToday').checked = true;
  $('#saveConfirm').textContent = song ? 'Save song' : 'Save look';
  $('#lookName').value = '';
  const dlg = $('#saveDialog');
  if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
  $('#lookName').focus();
}
$('#saveSongBtn').onclick = () => openSave('song');
$('#saveLookBtn').onclick = () => openSave('look');
$('#saveDialog').addEventListener('close', async () => {
  if ($('#saveDialog').returnValue !== 'save') return;
  const name = $('#lookName').value.trim();
  if (!name) return;
  const exists = state.scenes.some((s) => s.name === name);
  await api('POST', '/api/scenes', { name, kind: saveKind, addToSetlist: saveKind === 'song' && $('#addToday').checked });
  toast(exists ? `Updated "${name}"` : `Saved "${name}"`);
});

// Fixtures (lights)
const fxLevel = (f) => `${f.state.intensity > 0 ? `${Math.round(f.state.intensity)}%` : 'Off'}${f.state.strobe ? ', strobe' : ''}`;
function renderFixtures() {
  const ids = new Set(state.fixtures.map((f) => f.id));
  for (const id of selected) if (!ids.has(id)) selected.delete(id);
  // Same lights and selection: update colours and levels in place, keep the buttons.
  const key = JSON.stringify([state.fixtures.map((f) => [f.id, f.name]), [...selected]]);
  if (key === renderFixtures.key && $('#fixtureList').children.length) {
    for (const f of state.fixtures) {
      const btn = document.querySelector(`.fx[data-id="${CSS.escape(f.id)}"]`);
      if (!btn) continue;
      btn.querySelector('.lamp').setAttribute('style', lampStyle(f.live || f.state));
      btn.querySelector('.lvl').textContent = fxLevel(f);
    }
    return;
  }
  renderFixtures.key = key;
  $('#fixtureList').innerHTML = state.fixtures.map((f) => `
    <button class="fx ${selected.has(f.id) ? 'selected' : ''}" data-id="${escapeHtml(f.id)}" aria-pressed="${selected.has(f.id)}">
      <span class="lamp" style="${lampStyle(f.live || f.state)}"></span>
      <span class="name">${escapeHtml(f.name)}</span>
      <span class="lvl">${fxLevel(f)}</span>
    </button>`).join('') || '<p class="fx-empty">No lights set up yet. Open Setup, then Lights &amp; addresses.</p>';
}
$('#fixtureList').addEventListener('click', (e) => {
  const btn = e.target.closest('.fx');
  if (!btn) return;
  const id = btn.dataset.id;
  if (selected.has(id)) selected.delete(id); else selected.add(id);
  persistSelection();
  renderFixtures();
  renderControls(true);
});
$('#selAll').onclick = () => { state.fixtures.forEach((f) => selected.add(f.id)); persistSelection(); renderFixtures(); renderControls(true); };
$('#selNone').onclick = () => { selected.clear(); persistSelection(); renderFixtures(); renderControls(true); };
function persistSelection() { safeStorage('set', 'selected', JSON.stringify([...selected])); }

function firstSelected() {
  return state.fixtures.find((f) => selected.has(f.id));
}

function renderControls(force = false) {
  const f = firstSelected();
  $('#controlBody').dataset.empty = !f;
  $('#adjustTitle').textContent = !f ? 'Adjust lights' : selected.size === 1 ? f.name : `${selected.size} lights selected`;
  if (!f) return;
  const s = f.state;
  // Show a control if any selected light supports it.
  const feats = new Set(state.fixtures.filter((x) => selected.has(x.id))
    .flatMap((x) => (profiles.find((p) => p.id === x.profile) || { features: [] }).features));
  $$('#controlBody [data-feature]').forEach((el) => { el.hidden = !feats.has(el.dataset.feature); });
  const swOn = SWATCHES.findIndex(([, v]) => v.red === Math.round(s.red) && v.green === Math.round(s.green) && v.blue === Math.round(s.blue) && v.white === Math.round(s.white));
  $$('#swatches [data-sw]').forEach((b) => b.classList.toggle('on', Number(b.dataset.sw) === swOn));
  $('#intOut').textContent = `${Math.round(s.intensity)}%`;
  $('#whiteOut').textContent = Math.round(s.white);
  $('#strobeOut').textContent = s.strobe ? `${Math.round(s.strobe)} flash${s.strobe >= 1.5 ? 'es' : ''}/s (slow only)` : 'Off';
  $('#macroOut').textContent = s.colorMacro < 8 ? 'Off' : s.colorMacro >= 232 ? 'Colour jump' : 'Colour mix';
  $('#posOut').textContent = `Pan ${Math.round(s.pan)}°, tilt ${Math.round(s.tilt)}°`;
  // Don't fight the user while they are dragging a control.
  if (dragging && !force) return;
  const setIf = (id, v) => { const el = $(id); if (force || document.activeElement !== el) el.value = v; };
  setIf('#intensity', Math.round(s.intensity));
  setIf('#white', Math.round(s.white));
  setIf('#strobe', Math.round(s.strobe));
  setIf('#speed', Math.round(s.speed));
  setIf('#colorMacro', Math.round(s.colorMacro));
  setIf('#color', toHex(s));
  const ap = [0, 30, 100, 160, 220].reduce((best, v) => (Math.abs(v - s.autoProgram) < Math.abs(best - s.autoProgram) ? v : best), 0);
  setIf('#autoProgram', ap);
  $('#xyDot').style.left = `${(s.pan / 540) * 100}%`;
  $('#xyDot').style.top = `${(s.tilt / 270) * 100}%`;
}

function lampStyle(s) {
  const c = lampColor(s);
  return `background:${c};box-shadow:0 0 ${s.intensity > 0 ? 14 : 0}px ${c}`;
}
function updateLamps() {
  for (const f of state.fixtures) {
    const el = document.querySelector(`.fx[data-id="${CSS.escape(f.id)}"] .lamp`);
    if (el) el.setAttribute('style', lampStyle(f.live || f.state));
  }
  if (currentSection() === 'channels') renderDmx();
}

// ---------- movement & colour (effects) ----------
const PALETTE_VIEW = {
  gold: ['Gold', ['#ff8c00', '#ffc878', '#ff6400']],
  sunrise: ['Sunrise', ['#ff5a14', '#ff3c78', '#ff9600']],
  worship: ['Worship', ['#7a00ff', '#0030ff', '#c800ff']],
  ocean: ['Ocean', ['#00c8ff', '#0030ff', '#ffffff']],
  warm: ['Warm', ['#ff9640', '#ff6e14', '#ffb464']],
  fire: ['Fire', ['#ff1e00', '#ff7a00', '#ffc800']],
  rainbow: ['Rainbow', ['#ff0000', '#ff8c00', '#00ff40', '#0030ff', '#7a00ff']],
};
$('#fxPalette').innerHTML = Object.entries(PALETTE_VIEW).map(([id, [name, cols]]) =>
  `<button role="radio" data-v="${id}" title="${name}"><span class="pal" style="background:linear-gradient(90deg,${cols.join(',')})"></span>${name}</button>`).join('');

const fxDefaults = { motion: 'none', size: 'medium', chase: 'none', palette: 'gold', bpm: 90 };
const currentFx = () => ({ ...fxDefaults, ...(state.effect || {}) });
function setFx(changes) { return api('POST', '/api/effect', changes); }

function renderFx() {
  const fx = currentFx();
  const mark = (sel, v) => $$(`${sel} [data-v]`).forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === v)));
  mark('#fxMotion', fx.motion);
  mark('#fxSize', fx.size);
  mark('#fxChase', fx.chase);
  mark('#fxPalette', fx.palette);
  $('#fxSizeRow').hidden = fx.motion === 'none';
  $('#fxPalette').hidden = fx.chase === 'none';
  $('#bpmOut').textContent = fx.bpm;
}
for (const [sel, key] of [['#fxMotion', 'motion'], ['#fxSize', 'size'], ['#fxChase', 'chase'], ['#fxPalette', 'palette']]) {
  $(sel).addEventListener('click', (e) => {
    const b = e.target.closest('[data-v]');
    if (b) setFx({ [key]: b.dataset.v });
  });
}
function setBpm(bpm) { return api('POST', '/api/tempo', { bpm: Math.round(bpm) }); }
$('#bpmDown').onclick = () => setBpm(currentFx().bpm - 2);
$('#bpmUp').onclick = () => setBpm(currentFx().bpm + 2);
// Tap tempo: average the gaps between the last few taps.
const taps = [];
function tap() {
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > 2000) taps.length = 0;
  taps.push(now);
  if (taps.length > 6) taps.shift();
  $('#tapBtn').classList.remove('flash'); void $('#tapBtn').offsetWidth; $('#tapBtn').classList.add('flash');
  if (taps.length >= 3) {
    const gaps = taps.slice(1).map((t, i) => t - taps[i]);
    const bpm = 60000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length);
    $('#bpmOut').textContent = Math.round(bpm);
    setBpm(bpm);
  }
}
$('#tapBtn').onclick = tap;

// sliders
$$('#controlBody input[type=range][data-field]').forEach((el) => {
  el.addEventListener('pointerdown', () => { dragging = true; });
  el.addEventListener('input', () => setSelected({ [el.dataset.field]: Number(el.value) }));
});
window.addEventListener('pointerup', () => { dragging = false; });
$$('[data-int]').forEach((b) => b.addEventListener('click', () => setSelected({ intensity: Number(b.dataset.int) })));
$('#color').addEventListener('input', (e) => setSelected({ ...fromHex(e.target.value), white: 0 }));
$('#autoProgram').addEventListener('change', (e) => setSelected({ autoProgram: Number(e.target.value) }));
$('#centerBtn').onclick = () => setSelected({ pan: 270, tilt: 135 });
$('#resetBtn').onclick = async () => {
  if (!confirm(`Reset ${selected.size} light(s)? Their motors will re-home, which takes a few seconds.`)) return;
  for (const id of selected) await api('POST', `/api/fixtures/${encodeURIComponent(id)}/reset`);
};

// XY pad for pan/tilt
(function xyPad() {
  const pad = $('#xyPad');
  const move = (e) => {
    const r = pad.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    $('#xyDot').style.left = `${x * 100}%`;
    $('#xyDot').style.top = `${y * 100}%`;
    setSelected({ pan: x * 540, tilt: y * 270 });
  };
  pad.addEventListener('pointerdown', (e) => { dragging = true; pad.setPointerCapture(e.pointerId); move(e); });
  pad.addEventListener('pointermove', (e) => { if (pad.hasPointerCapture(e.pointerId)) move(e); });
})();

// masters
$('#grandMaster').addEventListener('input', (e) => { $('#gmOut').textContent = `${e.target.value}%`; send({ type: 'grandmaster', value: Number(e.target.value) }); });
$('#blackoutBtn').onclick = () => api('POST', '/api/blackout', { on: !state.blackout });
$('#blackoutOff').onclick = () => api('POST', '/api/blackout', { on: false });

// ---------- connection status ----------
// Truthful status: green only when an Art-Net interface has actually answered.
function describeStatus() {
  if (!wsUp) {
    return { tone: 'bad', title: 'Controller offline', sub: 'Reconnecting…',
      body: 'This screen has lost contact with the lighting computer.',
      steps: ['Check the lighting computer is on and the Church Lights window is open.', 'Check this device is on the same network.'] };
  }
  if (!status) return { tone: 'wait', title: 'Checking…', sub: '' };
  const a = status.artnet;
  const c = a.connection || { state: a.running ? 'searching' : 'stopped', nodes: [] };
  const nodeName = (n) => n.longName || n.shortName || 'Art-Net interface';
  switch (c.state) {
    case 'connected':
      return { tone: 'ok', title: 'Lights connected', sub: `${nodeName(c.node)} (${c.node.ip})`,
        body: `${nodeName(c.node)} at ${c.node.ip} is answering. Sending universe ${a.universe}.` };
    case 'elsewhere': {
      const n = c.nodes[0];
      return { tone: 'attn', title: 'Interface at a different address', sub: `Found ${n.ip}, sending to ${a.host}`,
        body: `An interface answered from ${n.ip} (${nodeName(n)}), but the lights are being sent to ${a.host}.`,
        steps: ['If this is your lighting interface, send to it instead.'], useNode: n };
    }
    case 'error':
      return { tone: 'bad', title: 'Can’t reach the lights', sub: a.lastError || '',
        body: 'Sending to the lighting interface is failing.',
        steps: ['Check the network cable between this computer and the interface.', 'Check the computer is on the same network as the interface (often 2.x.x.x or 10.x.x.x).', 'Allow Node.js through the firewall.'] };
    case 'stopped':
      return { tone: 'bad', title: 'Output stopped', sub: '', body: 'The controller is not sending to the lights. Restart Church Lights.' };
    default:
      return { tone: 'attn', title: 'No lighting interface found', sub: `Sending to ${a.host}, nothing answered`,
        body: `The controller is sending to ${a.host}, but no Art-Net interface has replied, so the lights are probably not receiving anything.`,
        steps: ['Check the interface is powered on and its network light is lit.', 'Check the cable from this computer to the interface.', 'Open Output settings to check the address.',
          ...(c.discoveryLimited ? ['Another lighting program (QLC+?) is open on this computer. Close it so interfaces can be detected.'] : [])] };
  }
}

function renderStatus() {
  const d = describeStatus();
  $('#statusChip').dataset.tone = d.tone;
  $('#statusTitle').textContent = d.title;
  $('#statusSub').textContent = d.sub || '';
  $('#popTitle').textContent = d.title;
  $('#popBody').textContent = d.body || '';
  $('#popSteps').innerHTML = (d.steps || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('');
  $('#popUseNode').hidden = !d.useNode;
  if (d.useNode) {
    $('#popUseNode').textContent = `Send to ${d.useNode.ip}`;
    $('#popUseNode').dataset.ip = d.useNode.ip;
  }
  if (currentSection() === 'output') renderOutputStatus(d);
}

function closePop() { $('#statusPop').hidden = true; $('#statusChip').setAttribute('aria-expanded', 'false'); }
$('#statusChip').onclick = (e) => {
  e.stopPropagation();
  const open = $('#statusPop').hidden;
  $('#statusPop').hidden = !open;
  $('#statusChip').setAttribute('aria-expanded', String(open));
};
document.addEventListener('click', (e) => { if (!e.target.closest('#statusPop')) closePop(); });
$('#popSetup').onclick = () => { location.hash = '#setup/output'; };
$('#popUseNode').onclick = () => useNode($('#popUseNode').dataset.ip);

async function useNode(ip) {
  await api('PUT', '/api/config/artnet', { host: ip });
  toast(`Now sending to ${ip}`);
  closePop();
  refreshStatus();
  if (currentSection() === 'output') loadOutput();
}

async function refreshStatus() {
  try {
    status = await (await fetch('/api/status')).json();
  } catch {
    status = null;
  }
  renderStatus();
}
setInterval(refreshStatus, 1500);

// ---------- setup: output ----------
function renderOutputStatus(d) {
  $('#connCard').dataset.tone = d.tone;
  $('#connCard').innerHTML = `<span class="dot"></span><div><b>${escapeHtml(d.title)}</b><p>${escapeHtml(d.body || '')}</p>${
    d.steps && d.steps.length ? `<ul class="steps">${d.steps.filter((s) => !s.startsWith('Open Output settings')).map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>` : ''}</div>`;
  const c = status && status.artnet.connection;
  const nodes = (c && c.nodes) || [];
  $('#nodeList').innerHTML = nodes.map((n) => {
    const using = status.artnet.host === n.ip;
    return `<div class="node"><div class="info"><b>${escapeHtml(n.longName || n.shortName || 'Art-Net interface')}</b><small>${n.ip}</small></div>
      ${using ? '<span class="using">In use</span>' : `<button class="btn" data-use="${n.ip}">Send to this one</button>`}</div>`;
  }).join('') || `<p class="hint">None found yet.${c && c.discoveryLimited ? ' Another program on this computer is using the Art-Net port, which limits detection.' : ''}</p>`;
  $('#statusDump').textContent = JSON.stringify(status, null, 2);
}
$('#nodeList').addEventListener('click', (e) => { const b = e.target.closest('[data-use]'); if (b) useNode(b.dataset.use); });

async function loadOutput() {
  const [cfg, net] = await Promise.all([api('GET', '/api/config/artnet'), api('GET', '/api/network')]);
  const form = $('#artnetForm');
  for (const k of ['host', 'universe', 'port', 'refreshHz']) form.elements[k].value = cfg[k];
  $('#netList').innerHTML = net.filter((n) => !n.internal).map((n) =>
    `<div class="net"><b>${n.address}</b><small>${escapeHtml(n.name)}, mask ${n.netmask}. Open the controller at http://${n.address}:${location.port || 80}</small></div>`).join('') || '<p class="hint">No network adapters found.</p>';
  renderStatus();
}
$('#artnetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const msg = $('#artnetMsg');
  try {
    await api('PUT', '/api/config/artnet', { host: f.host.value.trim(), universe: Number(f.universe.value), port: Number(f.port.value), refreshHz: Number(f.refreshHz.value) });
    msg.textContent = 'Applied. Checking for a reply…'; msg.className = 'msg ok';
    refreshStatus();
  } catch (err) { msg.textContent = err.message; msg.className = 'msg err'; }
});

// ---------- setup: lights & addresses (patch) ----------
let patchDraft = [];
let patchDirty = false; // unsaved edits on the Lights & addresses page
let patchLoadedFrom = null; // the saved lights the draft was built from
let stateReceived = false; // false until the controller has sent the real show
const savedPatchKey = () => JSON.stringify(state.fixtures.map(({ id, name, profile, address }) => ({ id, name, profile, address })));
function loadPatchDraft() {
  patchDraft = state.fixtures.map(({ id, name, profile, address }) => ({ id, name, profile, address }));
  patchLoadedFrom = savedPatchKey();
  patchDirty = false;
  renderPatch();
}
function renderPatch() {
  const opts = (sel) => profiles.map((p) => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
  const ranges = patchDraft.map((f) => {
    const p = profiles.find((x) => x.id === f.profile);
    return [Number(f.address), p ? Number(f.address) + p.channels - 1 : Number(f.address)];
  });
  const clash = (i) => ranges.some((r, j) => j !== i && r[0] <= ranges[i][1] && ranges[i][0] <= r[1]) || ranges[i][1] > 512;
  $('#patchBody').innerHTML = (patchDraft.length ? '<div class="patch-head"><span>Name</span><span>Type</span><span>Address</span><span>Uses</span><span></span></div>' : '') +
    patchDraft.map((f, i) => `<div class="patch-row ${clash(i) ? 'clash' : ''}" data-i="${i}">
      <input data-k="name" value="${escapeHtml(f.name)}" aria-label="Name">
      <select data-k="profile" aria-label="Type">${opts(f.profile)}</select>
      <input data-k="address" type="number" min="1" max="512" value="${f.address}" aria-label="DMX address">
      <span class="span" title="DMX channels used">${ranges[i][0]} to ${ranges[i][1]}${clash(i) ? '<br>overlaps' : ''}</span>
      <button class="btn ghost" data-remove="${i}">Remove</button></div>`).join('') ||
    (stateReceived ? '<p class="hint">No lights yet. Press Add a light.</p>' : '<p class="hint">Loading your saved lights…</p>');
}
$('#patchBody').addEventListener('change', (e) => {
  const row = e.target.closest('[data-i]');
  const k = e.target.dataset.k;
  if (!row || !k) return;
  patchDirty = true;
  patchDraft[row.dataset.i][k] = k === 'address' ? Number(e.target.value) : e.target.value;
  renderPatch();
});
$('#patchBody').addEventListener('click', (e) => {
  if (e.target.dataset.remove === undefined) return;
  patchDirty = true;
  patchDraft.splice(Number(e.target.dataset.remove), 1);
  renderPatch();
});
$('#addFixture').onclick = () => {
  const last = patchDraft[patchDraft.length - 1];
  const lastProfile = last && profiles.find((p) => p.id === last.profile);
  const profile = last ? last.profile : 'vivaafrika-hmh7-mk3-14ch';
  const address = last && lastProfile ? Number(last.address) + lastProfile.channels : 1;
  let n = 1;
  while (patchDraft.some((f) => f.id === `hmh${n}`)) n++;
  patchDirty = true;
  patchDraft.push({ id: `hmh${n}`, name: `Moving Head ${n}`, profile, address });
  renderPatch();
};
$('#savePatch').onclick = async () => {
  const msg = $('#patchMsg');
  try {
    if (!stateReceived) throw new Error('Still loading your saved lights. Wait a second and try again.');
    await api('PUT', '/api/patch', { fixtures: patchDraft });
    patchDirty = false;
    msg.textContent = 'Lights saved'; msg.className = 'msg ok';
  } catch (err) {
    msg.textContent = (err.problems || [err.message]).join('. '); msg.className = 'msg err';
  }
};

// ---------- setup: find my lights ----------
// Lights one address block at a time (everything else dark) so you can see which
// light is set to which address, then turns what you found into the patch.
const finder = {
  active: false,
  mode: safeStorage('get', 'findMode') || 'vivaafrika-hmh7-mk3-14ch',
  address: 1,
  found: (() => { try { return JSON.parse(safeStorage('get', 'findFound') || '[]'); } catch { return []; } })(), // [{ address, profile }]
  keepAlive: null,
  autoTimer: null,
};
const profileOf = (id) => profiles.find((p) => p.id === id) || { channels: 14, name: id };
const dAddr = (a) => `d${String(a).padStart(3, '0')}`;
const maxAddr = () => 513 - profileOf(finder.mode).channels;

function probe() {
  if (!finder.active) return;
  api('POST', '/api/identify', { address: finder.address, profile: finder.mode }).catch(() => {});
}
function setFinderAddress(a) {
  finder.address = Math.min(maxAddr(), Math.max(1, Math.round(Number(a) || 1)));
  renderFinder();
  probe();
}
function startFinder() {
  if (!finder.found.length) finder.found = [];
  finder.active = true;
  renderFinder();
  probe();
  clearInterval(finder.keepAlive);
  finder.keepAlive = setInterval(probe, 10000); // the server ends the test after 30 s without this
}
function stopFinder() {
  if (!finder.active) return;
  finder.active = false;
  clearInterval(finder.keepAlive);
  setAuto(false);
  api('DELETE', '/api/identify').catch(() => {});
}
window.addEventListener('pagehide', () => { if (finder.active) fetch('/api/identify', { method: 'DELETE', keepalive: true }); });

function setAuto(on) {
  clearInterval(finder.autoTimer);
  finder.autoTimer = null;
  if (on) {
    finder.autoTimer = setInterval(() => {
      const next = finder.address + profileOf(finder.mode).channels;
      if (next > maxAddr()) { setAuto(false); toast('Reached the last address.'); return; }
      setFinderAddress(next);
    }, 3000);
  }
  $('#findAuto').setAttribute('aria-pressed', String(on));
  $('#findAuto').textContent = on ? 'Stop stepping' : 'Step automatically';
}

function renderFinder() {
  const ch = profileOf(finder.mode).channels;
  $('#findAddr').textContent = dAddr(finder.address);
  if (document.activeElement !== $('#findInput')) $('#findInput').value = finder.address;
  $('#findPrev').textContent = `Previous (${dAddr(Math.max(1, finder.address - ch))})`;
  $('#findNext').textContent = `Next (${dAddr(Math.min(maxAddr(), finder.address + ch))})`;
  $$('#findMode [data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === finder.mode)));
  finder.found.sort((a, b) => a.address - b.address);
  safeStorage('set', 'findFound', JSON.stringify(finder.found));
  $('#foundList').innerHTML = finder.found.map((f, i) => `<li><b>Light ${i + 1}</b><small>address ${dAddr(f.address)}, ${profileOf(f.profile).channels}-channel</small>
    <button data-unfind="${i}">Remove</button></li>`).join('') ||
    '<li class="empty">None yet. Step through the addresses and press <i>A light came on</i> when one lights up.</li>';
  $('#findApply').disabled = !finder.found.length;
}

$('#findMode').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mode]');
  if (!b) return;
  finder.mode = b.dataset.mode;
  safeStorage('set', 'findMode', finder.mode);
  setFinderAddress(finder.address);
});
$('#findPrev').onclick = () => setFinderAddress(finder.address - profileOf(finder.mode).channels);
$('#findNext').onclick = () => setFinderAddress(finder.address + profileOf(finder.mode).channels);
$('#findMinus').onclick = () => setFinderAddress(finder.address - 1);
$('#findPlus').onclick = () => setFinderAddress(finder.address + 1);
$('#findInput').addEventListener('change', (e) => setFinderAddress(e.target.value));
$('#findAuto').onclick = () => setAuto(!finder.autoTimer);
$('#findHit').onclick = () => {
  setAuto(false);
  if (!finder.found.some((f) => f.address === finder.address)) finder.found.push({ address: finder.address, profile: finder.mode });
  renderFinder();
  toast(`Noted: a light is set to ${dAddr(finder.address)}.`);
};
$('#foundList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-unfind]');
  if (!b) return;
  finder.found.splice(Number(b.dataset.unfind), 1);
  renderFinder();
});
$('#findReset').onclick = () => { finder.found = []; renderFinder(); };
$('#findApply').onclick = async () => {
  if (!stateReceived) { toast('Still loading your saved lights. Try again in a second.', true); return; }
  const list = [...finder.found].sort((a, b) => a.address - b.address);
  const summary = list.map((f) => dAddr(f.address)).join(', ');
  const losing = state.fixtures.length - list.length;
  const warn = losing > 0 ? `\n\nYou have ${state.fixtures.length} lights now, so ${losing} will be removed. Find the others first if you have more lights.` : '';
  if (!confirm(`Set up ${list.length} light${list.length === 1 ? '' : 's'} at ${summary}?${warn}\n\nSaved songs and looks are kept.`)) return;
  // Lights are always hmh1, hmh2, hmh3… in stage order, the ids songs and looks are saved under.
  const fixtures = list.map((f, i) => ({
    id: `hmh${i + 1}`,
    name: `Moving Head ${i + 1}`,
    profile: f.profile,
    address: f.address,
  }));
  const msg = $('#findMsg');
  try {
    await api('PUT', '/api/patch', { fixtures });
    msg.textContent = `Saved ${fixtures.length} light${fixtures.length === 1 ? '' : 's'}: ${summary}.`; msg.className = 'msg ok';
  } catch (err) {
    msg.textContent = (err.problems || [err.message]).join('. '); msg.className = 'msg err';
  }
};


// ---------- setup: channel test (DMX monitor) ----------
function renderDmx() {
  const patched = new Set();
  for (const f of state.fixtures) for (let i = 0; i < f.channels; i++) patched.add(f.address + i);
  const grid = $('#dmxGrid');
  if (grid.children.length !== 512) {
    grid.innerHTML = Array.from({ length: 512 }, (_, i) => `<div class="dmx-cell" title="Channel ${i + 1}"><div class="ch">${i + 1}</div><div class="v">0</div><div class="bar"></div></div>`).join('');
  }
  for (let i = 0; i < 512; i++) {
    const cell = grid.children[i];
    cell.children[1].textContent = dmx[i];
    cell.children[2].style.width = `${(dmx[i] / 255) * 100}%`;
    cell.classList.toggle('ovr', state.overrides[i + 1] !== undefined);
    cell.classList.toggle('patched', patched.has(i + 1));
  }
}
$('#testVal').addEventListener('input', (e) => {
  $('#testValOut').textContent = e.target.value;
  send({ type: 'channel', channel: Number($('#testCh').value), value: Number(e.target.value) });
});
$('#clearOverrides').onclick = () => { $('#testVal').value = 0; $('#testValOut').textContent = '0'; api('DELETE', '/api/channel'); };

// ---------- setup: logs ----------
async function loadLogs() {
  const entries = await api('GET', `/api/logs?n=300&level=${$('#logLevel').value}`);
  $('#logList').innerHTML = entries.reverse().map((e) =>
    `<div class="log ${e.level}">${e.time.replace('T', ' ').slice(0, 19)} ${e.level.toUpperCase()} [${escapeHtml(e.component)}] ${escapeHtml(e.msg)}${e.data ? ' ' + escapeHtml(JSON.stringify(e.data)) : ''}</div>`).join('') || '<p class="hint">Nothing logged at this level.</p>';
}
$('#refreshLogs').onclick = loadLogs;
$('#logLevel').onchange = loadLogs;

// ---------- keyboard shortcuts ----------
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'b' || e.key === 'B') $('#blackoutBtn').click();
  else if (e.key === 'Escape') closePop();
  else if ((e.key === 't' || e.key === 'T') && !currentSection()) tap();
  else if (e.key === ' ' && !currentSection() && !e.target.closest('button, [role=button], a, summary')) { e.preventDefault(); playNextSong(); }
  else if (/^[1-9]$/.test(e.key) && !currentSection()) {
    const s = songs()[Number(e.key) - 1];
    if (s) recallLook(s.id);
  }
});

// ---------- boot ----------
(async function boot() {
  renderFade();
  profiles = await api('GET', '/api/profiles');
  connect();
  refreshStatus();
  route();
})();
