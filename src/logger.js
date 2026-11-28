'use strict';
// Structured logger.
// - Writes one JSON object per line to logs/app-YYYY-MM-DD.log (easy to grep or load into a tool)
// - Prints a readable line to the console
// - Keeps the last N entries in memory so the browser can show them (/api/logs)
// Set LOG_LEVEL=debug to see more detail.

const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function serializeError(err) {
  if (!(err instanceof Error)) return err;
  return { name: err.name, message: err.message, code: err.code, stack: err.stack };
}

function createLogger(options = {}) {
  const level = LEVELS[options.level || process.env.LOG_LEVEL || 'info'] || LEVELS.info;
  const logDir = options.logDir === undefined ? null : options.logDir;
  const consoleOut = options.console !== false;
  const bufferSize = options.bufferSize || 500;
  const buffer = [];
  const listeners = new Set();
  let stream = null;
  let streamDate = null;

  if (logDir) fs.mkdirSync(logDir, { recursive: true });

  function fileStream(now) {
    const date = now.toISOString().slice(0, 10);
    if (date !== streamDate) {
      if (stream) stream.end();
      streamDate = date;
      stream = fs.createWriteStream(path.join(logDir, `app-${date}.log`), { flags: 'a' });
      stream.on('error', (e) => console.error('[logger] cannot write log file:', e.message));
    }
    return stream;
  }

  function write(lvl, component, msg, data) {
    if (LEVELS[lvl] < level) return;
    const now = new Date();
    const entry = { time: now.toISOString(), level: lvl, component, msg };
    if (data !== undefined) {
      const clean = {};
      for (const [k, v] of Object.entries(data)) clean[k] = serializeError(v);
      entry.data = clean;
    }
    buffer.push(entry);
    if (buffer.length > bufferSize) buffer.shift();
    if (logDir) fileStream(now).write(JSON.stringify(entry) + '\n');
    if (consoleOut) {
      const extra = entry.data ? ' ' + JSON.stringify(entry.data) : '';
      const line = `${entry.time} ${lvl.toUpperCase().padEnd(5)} [${component}] ${msg}${extra}`;
      (lvl === 'error' ? console.error : console.log)(line);
    }
    for (const fn of listeners) {
      try { fn(entry); } catch { /* a broken listener must never break logging */ }
    }
  }

  function child(component) {
    return {
      debug: (msg, data) => write('debug', component, msg, data),
      info: (msg, data) => write('info', component, msg, data),
      warn: (msg, data) => write('warn', component, msg, data),
      error: (msg, data) => write('error', component, msg, data),
      child: (sub) => child(`${component}:${sub}`),
    };
  }

  const root = child('app');
  root.recent = (n = 200, minLevel = 'debug') =>
    buffer.filter((e) => LEVELS[e.level] >= LEVELS[minLevel]).slice(-n);
  root.onEntry = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  root.close = () => new Promise((resolve) => (stream ? stream.end(resolve) : resolve()));
  root.forComponent = child;
  return root;
}

module.exports = { createLogger, LEVELS };
