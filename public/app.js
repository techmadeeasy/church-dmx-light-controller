'use strict';
/* Browser UI. Talks to the controller over REST (/api/...) and a WebSocket (/ws). */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

let state = { fixtures: [], scenes: [], blackout: false, grandMaster: 100, overrides: {} };
let dmx = new Array(512).fill(0);
let profiles = [];
let selected = new Set(JSON.parse(safeStorage('get', 'selected') || '[]'));
let ws = null;
let unseenErrors = 0;
let dragging = false;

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
    showBanner(err.message);
    throw err;
  }
  return data;
}

function showBanner(text, ms = 6000) {
  const b = $('#banner');
  b.textContent = text;
  b.classList.remove('hidden');
  clearTimeout(showBanner.t);
  showBanner.t = setTimeout(() => b.classList.add('hidden'), ms);
}

// ---------- websocket ----------
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => { setPill('#wsStatus', 'Connected', 'good'); };
  ws.onclose = () => {
    setPill('#wsStatus', 'Offline – retrying', 'bad');
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'state') {
      state = msg.state;
      dmx = msg.dmx;
      renderAll();
    } else if (msg.type === 'log') {
      if (msg.entry.level === 'error') {
        unseenErrors++;
        updateLogBadge();
        showBanner(`${msg.entry.component}: ${msg.entry.msg}${msg.entry.data && msg.entry.data.hint ? ' — ' + msg.entry.data.hint : ''}`);
      }
      if (!$('#tab-logs').classList.contains('hidden')) loadLogs();
    } else if (msg.type === 'error') {
      showBanner(msg.error);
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

function setPill(sel, text, cls) {
  const el = $(sel);
  el.textContent = text;
  el.className = `pill ${cls || ''}`;
}

// ---------- tabs ----------
$$('.tab').forEach((t) => t.addEventListener('click', () => {
  $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
  $$('main.panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${t.dataset.tab}`));
  if (t.dataset.tab === 'logs') { unseenErrors = 0; updateLogBadge(); loadLogs(); }
  if (t.dataset.tab === 'patch') loadPatchDraft();
  if (t.dataset.tab === 'settings') loadSettings();
  safeStorage('set', 'tab', t.dataset.tab);
}));

function updateLogBadge() {
  $('#logBadge').textContent = unseenErrors;
  $('#logBadge').classList.toggle('hidden', unseenErrors === 0);
}

// ---------- helpers ----------
const hex = (n) => Math.round(n).toString(16).padStart(2, '0');
const toHex = (s) => `#${hex(s.red)}${hex(s.green)}${hex(s.blue)}`;
const fromHex = (h) => ({ red: parseInt(h.slice(1, 3), 16), green: parseInt(h.slice(3, 5), 16), blue: parseInt(h.slice(5, 7), 16) });
function lampColor(s) {
  const k = s.intensity / 100;
  const w = s.white;
  const c = (v) => Math.min(255, Math.round((v + w * 0.8) * k));
  return `rgb(${c(s.red)},${c(s.green)},${c(s.blue)})`;
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- render ----------
function renderAll() {
  renderFixtures();
  renderControls();
  renderScenes();
  renderMasters();
  if (!$('#tab-dmx').classList.contains('hidden')) renderDmx();
}

function renderMasters() {
  $('#blackoutBtn').classList.toggle('on', state.blackout);
  if (document.activeElement !== $('#grandMaster')) $('#grandMaster').value = state.grandMaster;
  $('#gmOut').textContent = `${Math.round(state.grandMaster)}%`;
}

function renderFixtures() {
  // Drop selections for fixtures that no longer exist.
  const ids = new Set(state.fixtures.map((f) => f.id));
  for (const id of selected) if (!ids.has(id)) selected.delete(id);
  $('#fixtureList').innerHTML = state.fixtures.map((f) => `
    <button class="fx ${selected.has(f.id) ? 'selected' : ''}" data-id="${escapeHtml(f.id)}">
      <div class="lamp" style="background:${lampColor(f.state)}"></div>
      <div class="name">${escapeHtml(f.name)}</div>
      <div class="meta">@${f.address} · ${Math.round(f.state.intensity)}%${f.state.strobe ? ' · strobe' : ''}${f.fading ? ' · fading' : ''}</div>
    </button>`).join('') || '<p class="hint">No fixtures patched. Go to the Patch tab.</p>';
}

$('#fixtureList').addEventListener('click', (e) => {
  const btn = e.target.closest('.fx');
  if (!btn) return;
  const id = btn.dataset.id;
  // Tap toggles a fixture in/out of the selection (works the same on touch screens).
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
  $('#controlBody').classList.toggle('disabled', !f);
  if (!f) { $('#controlsTitle').textContent = 'Select fixtures'; return; }
  $('#controlsTitle').textContent = selected.size === 1 ? f.name : `${selected.size} fixtures`;
  const s = f.state;
  const feats = (profiles.find((p) => p.id === f.profile) || { features: [] }).features;
  $$('[data-feature]').forEach((el) => el.classList.toggle('hidden', !feats.includes(el.dataset.feature)));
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
  $('#intOut').textContent = `${Math.round(s.intensity)}%`;
  $('#whiteOut').textContent = Math.round(s.white);
  $('#strobeOut').textContent = s.strobe ? `${Math.round(s.strobe)} Hz` : 'Off';
  $('#macroOut').textContent = s.colorMacro < 8 ? 'Off' : s.colorMacro >= 232 ? 'Colour jump' : 'Colour mix';
  $('#posOut').textContent = `Pan ${Math.round(s.pan)}° / Tilt ${Math.round(s.tilt)}°`;
  $('#xyDot').style.left = `${(s.pan / 540) * 100}%`;
  $('#xyDot').style.top = `${(s.tilt / 270) * 100}%`;
}

// sliders
$$('#controlBody input[type=range][data-field]').forEach((el) => {
  el.addEventListener('pointerdown', () => { dragging = true; });
  el.addEventListener('input', () => setSelected({ [el.dataset.field]: Number(el.value) }));
});
window.addEventListener('pointerup', () => { dragging = false; });
$$('[data-int]').forEach((b) => b.addEventListener('click', () => setSelected({ intensity: Number(b.dataset.int) })));
$('#color').addEventListener('input', (e) => setSelected(fromHex(e.target.value)));
const SWATCHES = { Red: '#ff0000', Amber: '#ff7f00', Yellow: '#ffd000', Green: '#00ff00', Cyan: '#00ffff', Blue: '#0000ff', Purple: '#8000ff', Magenta: '#ff00c0', White: '#ffffff' };
$('#swatches').innerHTML = Object.entries(SWATCHES).map(([n, c]) => `<button title="${n}" data-color="${c}" style="background:${c}"></button>`).join('');
$('#swatches').addEventListener('click', (e) => { const c = e.target.dataset.color; if (c) setSelected(fromHex(c)); });
$('#autoProgram').addEventListener('change', (e) => setSelected({ autoProgram: Number(e.target.value) }));
$('#centerBtn').onclick = () => setSelected({ pan: 270, tilt: 135 });
$('#resetBtn').onclick = async () => {
  if (!confirm(`Reset ${selected.size} fixture(s)? They will re-home their motors.`)) return;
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

// ---------- scenes ----------
function renderScenes() {
  $('#sceneList').innerHTML = state.scenes.map((s) => `
    <div class="scene">
      <button class="go" data-recall="${escapeHtml(s.id)}">${escapeHtml(s.name)}</button>
      <button class="del small" data-del="${escapeHtml(s.id)}" title="Delete scene">✕</button>
    </div>`).join('') || '<p class="hint">Set up a look, type a name and press Save. Saving with an existing name updates it.</p>';
}
$('#sceneForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('POST', '/api/scenes', { name: $('#sceneName').value.trim() });
  $('#sceneName').value = '';
});
$('#sceneList').addEventListener('click', async (e) => {
  const recall = e.target.dataset.recall;
  const del = e.target.dataset.del;
  if (recall) await api('POST', `/api/scenes/${encodeURIComponent(recall)}/recall`, { fadeMs: Number($('#fadeTime').value) * 1000 });
  if (del) {
    const scene = state.scenes.find((s) => s.id === del);
    if (confirm(`Delete scene "${scene.name}"?`)) await api('DELETE', `/api/scenes/${encodeURIComponent(del)}`);
  }
});

// ---------- patch ----------
let patchDraft = [];
function loadPatchDraft() {
  patchDraft = state.fixtures.map(({ id, name, profile, address }) => ({ id, name, profile, address }));
  renderPatch();
}
function renderPatch() {
  const opts = (sel) => profiles.map((p) => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
  $('#patchBody').innerHTML = patchDraft.map((f, i) => {
    const p = profiles.find((x) => x.id === f.profile);
    const end = p ? Number(f.address) + p.channels - 1 : '?';
    return `<tr data-i="${i}">
      <td><input data-k="name" value="${escapeHtml(f.name)}"></td>
      <td><select data-k="profile">${opts(f.profile)}</select></td>
      <td><input data-k="address" type="number" min="1" max="512" value="${f.address}"></td>
      <td>${f.address}–${end}</td>
      <td><button class="small" data-remove="${i}">Remove</button></td></tr>`;
  }).join('');
}
$('#patchBody').addEventListener('change', (e) => {
  const i = e.target.closest('tr').dataset.i;
  const k = e.target.dataset.k;
  if (!k) return;
  patchDraft[i][k] = k === 'address' ? Number(e.target.value) : e.target.value;
  renderPatch();
});
$('#patchBody').addEventListener('click', (e) => {
  if (e.target.dataset.remove === undefined) return;
  patchDraft.splice(Number(e.target.dataset.remove), 1);
  renderPatch();
});
$('#addFixture').onclick = () => {
  const last = patchDraft[patchDraft.length - 1];
  const lastProfile = last && profiles.find((p) => p.id === last.profile);
  const profile = last ? last.profile : 'vivaafrika-hmh7-mk3-14ch';
  const address = last && lastProfile ? Number(last.address) + lastProfile.channels : 1;
  patchDraft.push({ id: `fx-${Date.now().toString(36)}`, name: `Fixture ${patchDraft.length + 1}`, profile, address });
  renderPatch();
};
$('#savePatch').onclick = async () => {
  const msg = $('#patchMsg');
  try {
    await api('PUT', '/api/patch', { fixtures: patchDraft });
    msg.textContent = 'Patch saved'; msg.className = 'msg ok';
  } catch (err) {
    msg.textContent = (err.problems || [err.message]).join(' · '); msg.className = 'msg err';
  }
};

// ---------- DMX monitor ----------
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
$('[data-tab=dmx]').addEventListener('click', renderDmx);
$('#testVal').addEventListener('input', (e) => {
  $('#testValOut').textContent = e.target.value;
  send({ type: 'channel', channel: Number($('#testCh').value), value: Number(e.target.value) });
});
$('#clearOverrides').onclick = () => { $('#testVal').value = 0; $('#testValOut').textContent = '0'; api('DELETE', '/api/channel'); };

// ---------- settings ----------
async function loadSettings() {
  const [cfg, net] = await Promise.all([api('GET', '/api/config/artnet'), api('GET', '/api/network')]);
  const form = $('#artnetForm');
  for (const k of ['host', 'universe', 'port', 'refreshHz']) form.elements[k].value = cfg[k];
  $('#netList').innerHTML = net.filter((n) => !n.internal).map((n) =>
    `${escapeHtml(n.name)}: ${n.address} / ${n.netmask} → open http://${n.address}:${location.port || 80}`).join('<br>') || 'No network adapters found';
  refreshStatus();
}
$('#artnetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const msg = $('#artnetMsg');
  try {
    await api('PUT', '/api/config/artnet', { host: f.host.value.trim(), universe: Number(f.universe.value), port: Number(f.port.value), refreshHz: Number(f.refreshHz.value) });
    msg.textContent = 'Applied'; msg.className = 'msg ok';
  } catch (err) { msg.textContent = err.message; msg.className = 'msg err'; }
});

// ---------- status polling ----------
let lastPackets = null;
let lastPoll = null;
async function refreshStatus() {
  try {
    const s = await (await fetch('/api/status')).json();
    const now = Date.now();
    const rate = lastPackets === null ? null : Math.round(((s.artnet.packetsSent - lastPackets) * 1000) / (now - lastPoll));
    lastPackets = s.artnet.packetsSent; lastPoll = now;
    const recentErr = s.artnet.lastErrorAt && now - Date.parse(s.artnet.lastErrorAt) < 5000;
    if (!s.artnet.running) setPill('#artnetStatus', 'Art-Net stopped', 'bad');
    else if (recentErr) setPill('#artnetStatus', `Art-Net error: ${s.artnet.lastError}`, 'bad');
    else setPill('#artnetStatus', `Art-Net → ${s.artnet.host} U${s.artnet.universe}${rate !== null ? ` · ${rate}/s` : ''}`, 'good');
    if (!$('#tab-settings').classList.contains('hidden')) $('#statusDump').textContent = JSON.stringify(s, null, 2);
  } catch {
    setPill('#artnetStatus', 'Controller unreachable', 'bad');
  }
}
setInterval(refreshStatus, 2000);

// ---------- logs ----------
async function loadLogs() {
  const entries = await api('GET', `/api/logs?n=300&level=${$('#logLevel').value}`);
  $('#logList').innerHTML = entries.reverse().map((e) =>
    `<div class="log ${e.level}">${e.time.replace('T', ' ').slice(0, 19)} ${e.level.toUpperCase()} [${escapeHtml(e.component)}] ${escapeHtml(e.msg)}${e.data ? ' ' + escapeHtml(JSON.stringify(e.data)) : ''}</div>`).join('');
}
$('#refreshLogs').onclick = loadLogs;
$('#logLevel').onchange = loadLogs;

// ---------- keyboard shortcuts ----------
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  if (e.key === 'b' || e.key === 'B') $('#blackoutBtn').click();
});

// ---------- boot ----------
(async function boot() {
  profiles = await api('GET', '/api/profiles');
  connect();
  refreshStatus();
  const tab = safeStorage('get', 'tab');
  if (tab && tab !== 'live') { const t = $(`.tab[data-tab="${tab}"]`); if (t) t.click(); }
})();
