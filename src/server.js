'use strict';
// HTTP + WebSocket server. The browser UI talks to this; this talks Art-Net to the lights.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createLogger } = require('./logger');
const { ArtNetSender } = require('./artnet');
const { Show } = require('./show');
const { listProfiles } = require('./fixtures');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const DEFAULT_CONFIG = {
  httpPort: 3000,
  artnet: { host: '255.255.255.255', port: 6454, universe: 0, refreshHz: 40 },
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json',
};

function loadConfig(file, log) {
  let cfg = structuredClone(DEFAULT_CONFIG);
  if (file && fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      cfg = { ...cfg, ...saved, artnet: { ...cfg.artnet, ...(saved.artnet || {}) } };
    } catch (err) {
      log.error('config.json is unreadable; using defaults', { err, file });
    }
  }
  if (process.env.PORT) cfg.httpPort = Number(process.env.PORT);
  if (process.env.ARTNET_HOST) cfg.artnet.host = process.env.ARTNET_HOST;
  return cfg;
}

function validateArtnetConfig(a) {
  const problems = [];
  if (typeof a.host !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(a.host) || a.host.split('.').some((n) => +n > 255)) {
    problems.push(`host must be an IPv4 address like 2.0.0.10, got ${JSON.stringify(a.host)}`);
  }
  if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) problems.push('port must be 1-65535');
  if (!Number.isInteger(a.universe) || a.universe < 0 || a.universe > 32767) problems.push('universe must be 0-32767');
  if (!Number.isFinite(a.refreshHz) || a.refreshHz < 1 || a.refreshHz > 44) problems.push('refreshHz must be 1-44');
  return problems;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { reject(new HttpError(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

/**
 * Build the app without starting it. Tests pass temp directories and a fake socket.
 */
function createApp(options = {}) {
  const dataDir = options.dataDir || path.join(ROOT, 'data');
  const logDir = options.logDir === undefined ? path.join(ROOT, 'logs') : options.logDir;
  const logger = options.logger || createLogger({ logDir, level: options.logLevel, console: options.console });
  const log = logger.forComponent('server');
  const configFile = path.join(dataDir, 'config.json');
  const config = options.config || loadConfig(configFile, log);
  const startedAt = new Date();

  const show = new Show({ logger: logger.forComponent('show'), filePath: path.join(dataDir, 'show.json'), presetsFile: options.presetsFile === undefined ? path.join(ROOT, 'presets', 'songs.json') : options.presetsFile });
  show.load();

  const artnet = new ArtNetSender({
    ...config.artnet,
    getData: () => show.universe,
    logger: logger.forComponent('artnet'),
    createSocket: options.createSocket,
    listenPort: options.artnetListenPort,
    // Poll every adapter's subnet too, so a node is found even if the saved IP is wrong.
    getPollTargets: () => subnetBroadcasts(),
  });

  function saveConfig() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    } catch (err) {
      log.error('Could not save config', { err });
    }
  }

  function status() {
    return {
      version: pkg.version,
      node: process.version,
      platform: `${process.platform} ${os.release()}`,
      startedAt: startedAt.toISOString(),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      // `running` only means our UDP socket is open. Use `connection.state` to know
      // whether a real Art-Net node is actually answering.
      artnet: { ...config.artnet, ...artnet.stats, running: !!artnet.socket, connection: artnet.connection() },
      wsClients: wss ? wss.clients.size : 0,
    };
  }

  function networkInterfaces() {
    return Object.entries(os.networkInterfaces()).flatMap(([name, addrs]) =>
      addrs.filter((a) => a.family === 'IPv4').map((a) => ({ name, address: a.address, netmask: a.netmask, internal: a.internal })));
  }

  function subnetBroadcasts() {
    return networkInterfaces().filter((n) => !n.internal && n.netmask).map((n) => {
      const ip = n.address.split('.').map(Number);
      const mask = n.netmask.split('.').map(Number);
      return ip.map((b, i) => (b | (~mask[i] & 255))).join('.');
    });
  }

  // ---------- routes ----------
  const routes = [
    ['GET', /^\/api\/state$/, () => show.snapshot()],
    ['GET', /^\/api\/profiles$/, () => listProfiles()],
    ['GET', /^\/api\/dmx$/, () => Array.from(show.universe)],
    ['GET', /^\/api\/status$/, () => status()],
    ['GET', /^\/api\/logs$/, (req, url) => logger.recent(Number(url.searchParams.get('n')) || 200, url.searchParams.get('level') || 'debug')],
    ['GET', /^\/api\/network$/, () => networkInterfaces()],
    ['GET', /^\/api\/diagnostics$/, () => ({
      generatedAt: new Date().toISOString(), status: status(), config, network: networkInterfaces(),
      show: show.toJSON(), live: show.snapshot(), dmx: Array.from(show.universe), logs: logger.recent(500),
    })],
    ['POST', /^\/api\/client-log$/, (req, url, body) => {
      const level = ['debug', 'info', 'warn', 'error'].includes(body.level) ? body.level : 'error';
      logger.forComponent('browser')[level](String(body.msg || 'client message').slice(0, 500), {
        details: body.details, userAgent: req.headers['user-agent'], ip: req.socket.remoteAddress,
      });
      return { ok: true };
    }],
    ['GET', /^\/api\/config\/artnet$/, () => config.artnet],
    ['PUT', /^\/api\/config\/artnet$/, (req, url, body) => {
      const next = {
        ...config.artnet, ...body,
        port: Number(body.port ?? config.artnet.port),
        universe: Number(body.universe ?? config.artnet.universe),
        refreshHz: Number(body.refreshHz ?? config.artnet.refreshHz),
      };
      const problems = validateArtnetConfig(next);
      if (problems.length) throw new HttpError(400, problems.join('; '));
      config.artnet = next;
      artnet.configure(next);
      saveConfig();
      return config.artnet;
    }],
    ['PUT', /^\/api\/patch$/, (req, url, body) => { show.setPatch(body.fixtures || []); return show.snapshot(); }],
    ['POST', /^\/api\/fixtures$/, (req, url, body) => { show.setFixtures(body.ids || [], body.changes); return { ok: true }; }],
    ['POST', /^\/api\/fixtures\/([^/]+)\/reset$/, (req, url, body, m) => { show.resetFixture(decodeURIComponent(m[1])); return { ok: true }; }],
    ['POST', /^\/api\/blackout$/, (req, url, body) => { show.setBlackout(body.on); return { blackout: show.blackout }; }],
    ['POST', /^\/api\/grandmaster$/, (req, url, body) => { show.setGrandMaster(body.value); return { grandMaster: show.grandMaster }; }],
    ['POST', /^\/api\/scenes$/, (req, url, body) => {
      show.saveScene(body.name, body.ids, { kind: body.kind === 'song' ? 'song' : body.kind === 'look' ? 'look' : undefined, addToSetlist: !!body.addToSetlist });
      return show.snapshot().scenes;
    }],
    ['POST', /^\/api\/effect$/, (req, url, body) => { show.setEffect(body); return { effect: show.effect }; }],
    ['DELETE', /^\/api\/effect$/, () => { show.stopEffect(); return { effect: null }; }],
    ['POST', /^\/api\/tempo$/, (req, url, body) => { show.setTempo(body.bpm); return { effect: show.effect }; }],
    ['POST', /^\/api\/identify$/, (req, url, body) => { show.setIdentify(body.address, body.profile); return { identify: show.snapshot().identify }; }],
    ['DELETE', /^\/api\/identify$/, () => { show.clearIdentify(); return { identify: null }; }],
    ['PUT', /^\/api\/setlist$/, (req, url, body) => { show.setSetlist(body.ids); return { setlist: show.setlist }; }],
    ['DELETE', /^\/api\/scenes\/([^/]+)$/, (req, url, body, m) => { show.deleteScene(decodeURIComponent(m[1])); return { ok: true }; }],
    ['POST', /^\/api\/scenes\/([^/]+)\/recall$/, (req, url, body, m) => { show.recallScene(decodeURIComponent(m[1]), body.fadeMs); return { ok: true }; }],
    ['POST', /^\/api\/channel$/, (req, url, body) => { show.setChannelOverride(body.channel, body.value); return { ok: true }; }],
    ['DELETE', /^\/api\/channel$/, () => { show.clearChannelOverrides(); return { ok: true }; }],
  ];

  let requestCounter = 0;

  async function handle(req, res) {
    const reqId = (++requestCounter).toString(36);
    const t0 = Date.now();
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
        if (!route) throw new HttpError(404, `No API route ${req.method} ${url.pathname}`);
        const body = ['POST', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req) : {};
        const result = await route[2](req, url, body, url.pathname.match(route[1]));
        sendJson(res, 200, result);
        // Status polling is noisy; only log changes.
        if (req.method !== 'GET') log.debug('API', { reqId, method: req.method, path: url.pathname, ms: Date.now() - t0 });
        return;
      }
      serveStatic(url.pathname, res);
    } catch (err) {
      const statusCode = err.status || 500;
      const logFn = statusCode >= 500 ? log.error : log.warn;
      logFn('Request failed', { reqId, method: req.method, path: url.pathname, status: statusCode, err });
      if (!res.headersSent) sendJson(res, statusCode, { error: err.message, problems: err.problems, reqId });
    }
  }

  function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  const publicDir = path.join(ROOT, 'public');
  function serveStatic(pathname, res) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const file = path.resolve(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep)) throw new HttpError(403, 'Forbidden');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, `Not found: ${pathname}`);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer((req, res) => { handle(req, res); });

  // ---------- websocket ----------
  // Pushes live state to every open browser and accepts fast fader moves.
  const wss = new WebSocketServer({ server, path: '/ws' });
  const wsLog = logger.forComponent('ws');
  let pushPending = false;

  function broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const c of wss.clients) if (c.readyState === 1) c.send(data);
  }

  show.on('change', () => {
    if (pushPending) return;
    pushPending = true;
    setTimeout(() => { // at most ~20 updates/s to browsers
      pushPending = false;
      broadcast({ type: 'state', state: show.snapshot(), dmx: Array.from(show.universe) });
    }, 50);
  });

  const unsubscribeLog = logger.onEntry((entry) => {
    if (entry.level === 'warn' || entry.level === 'error') broadcast({ type: 'log', entry });
  });

  wss.on('connection', (ws, req) => {
    const who = req.socket.remoteAddress;
    wsLog.info('Browser connected', { who, clients: wss.clients.size });
    ws.send(JSON.stringify({ type: 'state', state: show.snapshot(), dmx: Array.from(show.universe) }));
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
        if (msg.type === 'set') show.setFixtures(msg.ids || [], msg.changes);
        else if (msg.type === 'grandmaster') show.setGrandMaster(msg.value);
        else if (msg.type === 'channel') show.setChannelOverride(msg.channel, msg.value);
        else throw new Error(`Unknown message type "${msg.type}"`);
      } catch (err) {
        wsLog.warn('Bad message from browser', { who, err, raw: String(raw).slice(0, 200) });
        ws.send(JSON.stringify({ type: 'error', error: err.message }));
      }
    });
    ws.on('close', () => wsLog.info('Browser disconnected', { who, clients: wss.clients.size }));
    ws.on('error', (err) => wsLog.warn('WebSocket error', { who, err }));
  });

  async function start(port = config.httpPort) {
    await artnet.start();
    await new Promise((resolve, reject) => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          log.error(`Port ${port} is already in use. Is the controller already running? Close it or set PORT=3001.`, { err });
        }
        reject(err);
      });
      server.listen(port, () => resolve());
    });
    const actualPort = server.address().port;
    log.info('Lighting controller ready', {
      url: `http://localhost:${actualPort}`,
      lanUrls: networkInterfaces().filter((n) => !n.internal).map((n) => `http://${n.address}:${actualPort}`),
      artnet: config.artnet,
      version: pkg.version,
    });
    return actualPort;
  }

  async function stop() {
    unsubscribeLog();
    for (const c of wss.clients) c.terminate();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
    show.stop();
    await artnet.stop();
    log.info('Controller stopped');
  }

  return { start, stop, show, artnet, logger, config, server };
}

module.exports = { createApp, validateArtnetConfig, DEFAULT_CONFIG };

if (require.main === module) {
  const app = createApp();
  const log = app.logger.forComponent('process');
  process.on('uncaughtException', (err) => { log.error('Uncaught exception', { err }); });
  process.on('unhandledRejection', (err) => { log.error('Unhandled promise rejection', { err }); });
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log.info(`Received ${signal}, shutting down (lights will hold their last look until the node times out)`);
    await app.stop().catch((err) => log.error('Error during shutdown', { err }));
    await app.logger.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  app.start().catch(() => process.exit(1));
}
