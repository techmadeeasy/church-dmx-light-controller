'use strict';
// End-to-end: start the real server, send real Art-Net over UDP to a local
// listener, drive it through the HTTP API and WebSocket, and check the packets.
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { createApp } = require('../src/server');
const { parseArtDmx } = require('../src/artnet');

async function setup() {
  const listener = dgram.createSocket('udp4');
  await new Promise((r) => listener.bind(0, '127.0.0.1', r));
  const packets = [];
  listener.on('message', (buf) => { const p = parseArtDmx(buf); if (p) packets.push(p); });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lights-srv-'));
  const app = createApp({
    presetsFile: null, dataDir: path.join(dir, 'data'), logDir: path.join(dir, 'logs'), console: false, logLevel: 'debug',
    config: { httpPort: 0, artnet: { host: '127.0.0.1', port: listener.address().port, universe: 3, refreshHz: 40 } },
  });
  const port = await app.start(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const latest = () => packets[packets.length - 1];
  const waitFor = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (packets.length && pred(latest())) return latest(); await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('timed out waiting for matching Art-Net packet');
  };
  const teardown = async () => { await app.stop(); listener.close(); };
  return { app, call, waitFor, teardown, dir, base, port };
}

test('end to end over HTTP, WebSocket and real UDP', async (t) => {
  const ctx = await setup();
  t.after(ctx.teardown);

  await t.test('streams Art-Net on the configured universe', async () => {
    const p = await ctx.waitFor(() => true);
    assert.equal(p.universe, 3);
    assert.equal(p.length, 512);
  });

  await t.test('HTTP fixture change reaches the wire', async () => {
    const r = await ctx.call('POST', '/api/fixtures', { ids: ['hmh1'], changes: { intensity: 100, red: 10, green: 20, blue: 30 } });
    assert.equal(r.status, 200);
    const p = await ctx.waitFor((pk) => pk.data[1] === 255);
    assert.deepEqual(Array.from(p.data.slice(6, 9)), [10, 20, 30]);
  });

  await t.test('blackout', async () => {
    await ctx.call('POST', '/api/blackout', { on: true });
    await ctx.waitFor((pk) => pk.data[1] === 0);
    await ctx.call('POST', '/api/blackout', { on: false });
    await ctx.waitFor((pk) => pk.data[1] === 255);
  });

  await t.test('WebSocket fader move reaches the wire and state is pushed back', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws`);
    const first = await new Promise((resolve, reject) => { ws.once('message', (m) => resolve(JSON.parse(m))); ws.once('error', reject); });
    assert.equal(first.type, 'state');
    ws.send(JSON.stringify({ type: 'set', ids: ['hmh2'], changes: { intensity: 100 } }));
    await ctx.waitFor((pk) => pk.data[13 + 1] === 255);
    ws.send('{bad json');
    const errMsg = await new Promise((resolve) => ws.on('message', (m) => { const d = JSON.parse(m); if (d.type === 'error') resolve(d); }));
    assert.ok(errMsg.error);
    ws.close();
  });

  await t.test('scenes via API', async () => {
    const saved = await ctx.call('POST', '/api/scenes', { name: 'Worship' });
    assert.equal(saved.status, 200);
    const id = saved.body[0].id;
    await ctx.call('POST', '/api/fixtures', { ids: ['hmh1', 'hmh2'], changes: { intensity: 0 } });
    await ctx.waitFor((pk) => pk.data[1] === 0);
    await ctx.call('POST', `/api/scenes/${id}/recall`, { fadeMs: 0 });
    await ctx.waitFor((pk) => pk.data[1] === 255);
    assert.equal((await ctx.call('POST', '/api/scenes/nope/recall', {})).status, 404);
  });

  await t.test('invalid requests return clear errors', async () => {
    const bad = await ctx.call('PUT', '/api/config/artnet', { host: 'not-an-ip' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /IPv4/);
    assert.ok(bad.body.reqId, 'errors carry a request id to find them in the log');
    const overlap = await ctx.call('PUT', '/api/patch', { fixtures: [
      { id: 'a', name: 'A', profile: 'vivaafrika-hmh7-mk3-14ch', address: 1 },
      { id: 'b', name: 'B', profile: 'vivaafrika-hmh7-mk3-14ch', address: 5 }] });
    assert.equal(overlap.status, 400);
    assert.equal(overlap.body.problems.length, 1);
    assert.equal((await ctx.call('GET', '/api/does-not-exist')).status, 404);
    const traversal = await fetch(`${ctx.base}/..%2Fpackage.json`);
    assert.ok(traversal.status === 403 || traversal.status === 404);
  });

  await t.test('status, diagnostics and logs', async () => {
    const s = await ctx.call('GET', '/api/status');
    assert.ok(s.body.artnet.packetsSent > 0);
    assert.equal(s.body.artnet.running, true);
    const d = await ctx.call('GET', '/api/diagnostics');
    assert.equal(d.body.dmx.length, 512);
    assert.ok(d.body.logs.length > 0);
    await ctx.call('POST', '/api/client-log', { level: 'error', msg: 'test from browser' });
    const logs = await ctx.call('GET', '/api/logs?level=error');
    assert.ok(logs.body.some((e) => e.component === 'browser' && e.msg === 'test from browser'));
  });

  await t.test('log file is written as JSON lines', async () => {
    const logDir = path.join(ctx.dir, 'logs');
    const file = fs.readdirSync(logDir).find((f) => f.startsWith('app-'));
    const lines = fs.readFileSync(path.join(logDir, file), 'utf8').trim().split('\n');
    assert.ok(lines.length > 3);
    for (const l of lines) JSON.parse(l);
  });

  await t.test('UI page is served', async () => {
    const res = await fetch(`${ctx.base}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Church Lights/);
  });
});
