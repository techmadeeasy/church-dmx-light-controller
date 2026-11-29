'use strict';
// Art-Net output. Builds ArtDmx packets and sends the whole universe on a timer.
// Art-Net receivers expect a steady stream, so we resend even when nothing changes.

const dgram = require('dgram');

const ARTNET_PORT = 6454;
const HEADER = Buffer.from('Art-Net\0', 'ascii');
const OP_DMX = 0x5000;
const OP_POLL = 0x2000;
const OP_POLL_REPLY = 0x2100;
const PROTOCOL_VERSION = 14;

// How often we ask "is anyone there?" and how long a node counts as present after it answers.
const POLL_INTERVAL_MS = 3000;
const NODE_TIMEOUT_MS = 10000;

/** Build an ArtPoll packet (asks every Art-Net node to send an ArtPollReply). */
function buildArtPoll() {
  const packet = Buffer.alloc(14);
  HEADER.copy(packet, 0);
  packet.writeUInt16LE(OP_POLL, 8);
  packet.writeUInt16BE(PROTOCOL_VERSION, 10);
  packet[12] = 0x02; // Flags: send ArtPollReply whenever node conditions change
  packet[13] = 0x00; // DiagPriority
  return packet;
}

/** Parse an ArtPollReply. Returns null if it is not one. */
function parseArtPollReply(buf) {
  if (buf.length < 108 || !buf.subarray(0, 8).equals(HEADER)) return null;
  if (buf.readUInt16LE(8) !== OP_POLL_REPLY) return null;
  const str = (start, len) => buf.subarray(start, start + len).toString('ascii').replace(/\0.*$/s, '').trim();
  return {
    ip: `${buf[10]}.${buf[11]}.${buf[12]}.${buf[13]}`,
    port: buf.readUInt16LE(14),
    net: buf[18],
    subNet: buf[19],
    shortName: str(26, 18),
    longName: str(44, 64),
  };
}

/** Build a minimal ArtPollReply. Used by tests and to simulate a node. */
function buildArtPollReply({ ip = '2.0.0.10', shortName = 'Node', longName = 'Art-Net node' } = {}) {
  const packet = Buffer.alloc(239);
  HEADER.copy(packet, 0);
  packet.writeUInt16LE(OP_POLL_REPLY, 8);
  ip.split('.').map(Number).forEach((b, i) => { packet[10 + i] = b; });
  packet.writeUInt16LE(ARTNET_PORT, 14);
  packet.write(shortName.slice(0, 17), 26, 'ascii');
  packet.write(longName.slice(0, 63), 44, 'ascii');
  return packet;
}

const isBroadcast = (ip) => ip === '255.255.255.255' || /\.255$/.test(ip);

/**
 * Build an ArtDmx packet.
 * @param {number} universe 15-bit Port-Address (0-32767). Low 8 bits = SubUni, next 7 = Net.
 * @param {Uint8Array} data DMX values (up to 512)
 * @param {number} sequence 0-255 (0 disables sequencing at the receiver)
 */
function buildArtDmx(universe, data, sequence = 0) {
  if (!Number.isInteger(universe) || universe < 0 || universe > 32767) {
    throw new RangeError(`Art-Net universe must be 0-32767, got ${universe}`);
  }
  if (data.length > 512) throw new RangeError(`DMX data too long: ${data.length}`);
  // Length must be even and at least 2.
  let length = Math.max(2, data.length);
  if (length % 2) length += 1;

  const packet = Buffer.alloc(18 + length);
  HEADER.copy(packet, 0);
  packet.writeUInt16LE(OP_DMX, 8);
  packet.writeUInt16BE(PROTOCOL_VERSION, 10);
  packet[12] = sequence & 0xff;
  packet[13] = 0; // physical port
  packet[14] = universe & 0xff; // SubUni
  packet[15] = (universe >> 8) & 0x7f; // Net
  packet.writeUInt16BE(length, 16);
  Buffer.from(data.buffer, data.byteOffset, data.length).copy(packet, 18);
  return packet;
}

/** Parse an ArtDmx packet. Returns null if it is not one. Used by tests and the monitor tool. */
function parseArtDmx(buf) {
  if (buf.length < 18 || !buf.subarray(0, 8).equals(HEADER)) return null;
  if (buf.readUInt16LE(8) !== OP_DMX) return null;
  const length = buf.readUInt16BE(16);
  return {
    protocolVersion: buf.readUInt16BE(10),
    sequence: buf[12],
    universe: buf[14] | (buf[15] << 8),
    length,
    data: Uint8Array.from(buf.subarray(18, 18 + length)),
  };
}

class ArtNetSender {
  /**
   * @param {object} opts
   * @param {() => Uint8Array} opts.getData returns the current 512-channel buffer
   * @param {object} opts.logger
   * @param {string} opts.host destination IP (unicast to the node, or a broadcast address)
   * @param {number} opts.port normally 6454
   * @param {number} opts.universe
   * @param {number} opts.refreshHz packets per second (Art-Net nodes are happy with 30-44)
   * @param {Function} [opts.createSocket] injectable for tests
   */
  constructor(opts) {
    this.getData = opts.getData;
    this.log = opts.logger;
    this.createSocket = opts.createSocket || (() => dgram.createSocket({ type: 'udp4', reuseAddr: true }));
    // Extra addresses to send ArtPoll to (e.g. each network adapter's subnet broadcast).
    this.getPollTargets = opts.getPollTargets || (() => []);
    this.listenPort = opts.listenPort === undefined ? ARTNET_PORT : opts.listenPort;
    this.socket = null;
    this.timer = null;
    this.pollTimer = null;
    this.firstPollTimer = null;
    /** Nodes that answered an ArtPoll, keyed by IP. */
    this.nodes = new Map();
    this.boundPort = null;
    this.lastPollAt = null;
    this.sequence = 1;
    this.stats = { packetsSent: 0, sendErrors: 0, lastError: null, lastErrorAt: null, startedAt: null };
    this._suppressedErrors = 0;
    this._lastErrorLogAt = 0;
    this.configure(opts);
  }

  configure({ host, port = ARTNET_PORT, universe = 0, refreshHz = 40 }) {
    const before = { host: this.host, port: this.port, universe: this.universe, refreshHz: this.refreshHz };
    this.host = host;
    this.port = port;
    this.universe = universe;
    this.refreshHz = Math.min(44, Math.max(1, refreshHz));
    this.log.info('Art-Net output configured', { before, after: { host, port, universe, refreshHz: this.refreshHz } });
    if (this.timer) this._restartTimer();
  }

  // Nodes answer ArtPoll on UDP 6454, so we try to listen there. If another Art-Net
  // program (e.g. QLC+) already holds 6454 we fall back to a random port: output still
  // works, but only nodes that reply to the sender's port will be detected.
  async start() {
    if (this.socket) return;
    let sock;
    try {
      sock = await this._bind(this.listenPort);
    } catch (err) {
      if (this.listenPort === 0) throw err;
      this.log.warn(`UDP ${this.listenPort} is in use by another program (QLC+ or similar?). Sending still works; node detection is limited.`, { err });
      sock = await this._bind(0);
    }
    sock.on('error', (err) => this._handleError(err, 'socket'));
    if (typeof sock.on === 'function') sock.on('message', (buf, rinfo) => this._onMessage(buf, rinfo));
    try {
      sock.setBroadcast(true);
    } catch (err) {
      this.log.warn('Could not enable UDP broadcast; unicast to the node IP will still work', { err });
    }
    this.socket = sock;
    try { this.boundPort = sock.address().port; } catch { this.boundPort = null; }
    this.stats.startedAt = new Date().toISOString();
    this._restartTimer();
    // First poll shortly after start, then every few seconds.
    this.firstPollTimer = setTimeout(() => this.poll(), 200);
    this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL_MS);
    this.log.info('Art-Net output started', { host: this.host, port: this.port, universe: this.universe, listenPort: this.boundPort });
  }

  _bind(port) {
    return new Promise((resolve, reject) => {
      const sock = this.createSocket();
      const onErr = (err) => { try { sock.close(); } catch { /* already closed */ } reject(err); };
      sock.once('error', onErr);
      const done = () => { sock.removeListener('error', onErr); resolve(sock); };
      if (port) sock.bind(port, done); else sock.bind(done);
    });
  }

  /** Ask every Art-Net node on the network to identify itself. */
  poll() {
    if (!this.socket) return;
    const targets = new Set([this.host, ...this.getPollTargets()]);
    const packet = buildArtPoll();
    for (const host of targets) {
      this.socket.send(packet, this.port, host, (err) => {
        if (err) this.log.debug('ArtPoll send failed', { host, err });
      });
    }
    this.lastPollAt = Date.now();
  }

  _onMessage(buf, rinfo) {
    const reply = parseArtPollReply(buf);
    if (!reply) return;
    const ip = reply.ip !== '0.0.0.0' ? reply.ip : rinfo.address;
    const isNew = !this.nodes.has(ip);
    this.nodes.set(ip, { ...reply, ip, from: rinfo.address, lastSeen: Date.now() });
    if (isNew) this.log.info('Art-Net node found', { ip, name: reply.longName || reply.shortName });
  }

  /**
   * The honest answer to "are the lights connected?". An open socket proves nothing:
   * UDP sends succeed even when no device is listening. Only a node replying to ArtPoll does.
   *   connected - the node we send to answered (or any node, when sending to broadcast)
   *   elsewhere - a node answered but it is not the IP we are sending to
   *   searching - sending, but no node has answered
   *   error     - sends are failing (cable, wrong subnet, firewall)
   *   stopped   - output not running
   */
  connection(now = Date.now()) {
    for (const [ip, n] of this.nodes) if (now - n.lastSeen > NODE_TIMEOUT_MS) this.nodes.delete(ip);
    const nodes = [...this.nodes.values()].map((n) => ({ ...n, ageMs: now - n.lastSeen }));
    const recentError = this.stats.lastErrorAt && now - Date.parse(this.stats.lastErrorAt) < 5000;
    const target = isBroadcast(this.host) ? nodes[0] : nodes.find((n) => n.ip === this.host || n.from === this.host);
    let state;
    if (!this.socket) state = 'stopped';
    else if (recentError) state = 'error';
    else if (target) state = 'connected';
    else if (nodes.length) state = 'elsewhere';
    else state = 'searching';
    return {
      state,
      node: target || null,
      nodes,
      listeningOn: this.boundPort,
      discoveryLimited: this.boundPort !== null && this.boundPort !== ARTNET_PORT,
      lastPollAt: this.lastPollAt ? new Date(this.lastPollAt).toISOString() : null,
    };
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.firstPollTimer) clearTimeout(this.firstPollTimer);
    this.pollTimer = null;
    this.firstPollTimer = null;
    this.nodes.clear();
    if (this.socket) {
      const s = this.socket;
      this.socket = null;
      return new Promise((resolve) => s.close(() => { this.log.info('Art-Net output stopped', { stats: this.stats }); resolve(); }));
    }
    return Promise.resolve();
  }

  _restartTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.sendNow(), Math.round(1000 / this.refreshHz));
  }

  sendNow() {
    if (!this.socket) return;
    let packet;
    try {
      packet = buildArtDmx(this.universe, this.getData(), this.sequence);
    } catch (err) {
      return this._handleError(err, 'build');
    }
    this.sequence = this.sequence >= 255 ? 1 : this.sequence + 1;
    this.socket.send(packet, this.port, this.host, (err) => {
      if (err) this._handleError(err, 'send');
      else this.stats.packetsSent++;
    });
  }

  // Errors can happen 40 times a second (e.g. network cable unplugged), so log
  // the first one straight away and then a summary at most every 10 seconds.
  _handleError(err, stage) {
    this.stats.sendErrors++;
    this.stats.lastError = `${stage}: ${err.code || ''} ${err.message}`.trim();
    this.stats.lastErrorAt = new Date().toISOString();
    const now = Date.now();
    if (now - this._lastErrorLogAt > 10000) {
      this.log.error('Art-Net send failed', {
        stage, err, host: this.host, port: this.port, suppressedSinceLastLog: this._suppressedErrors,
        hint: hintFor(err),
      });
      this._lastErrorLogAt = now;
      this._suppressedErrors = 0;
    } else {
      this._suppressedErrors++;
    }
  }
}

function hintFor(err) {
  switch (err && err.code) {
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
      return 'The PC has no route to the Art-Net IP. Check the cable and that the PC network adapter is on the same subnet as the Art-Net node (often 2.x.x.x or 10.x.x.x).';
    case 'EACCES':
      return 'Sending to a broadcast address was refused. Use the Art-Net node\'s own IP address instead, or allow Node.js through Windows Firewall.';
    case 'EADDRNOTAVAIL':
      return 'The configured IP is not valid on this network.';
    default:
      return undefined;
  }
}

module.exports = {
  buildArtDmx, parseArtDmx, buildArtPoll, parseArtPollReply, buildArtPollReply, ArtNetSender, ARTNET_PORT,
};
