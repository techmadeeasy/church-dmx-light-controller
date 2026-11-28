'use strict';
// Art-Net output. Builds ArtDmx packets and sends the whole universe on a timer.
// Art-Net receivers expect a steady stream, so we resend even when nothing changes.

const dgram = require('dgram');

const ARTNET_PORT = 6454;
const HEADER = Buffer.from('Art-Net\0', 'ascii');
const OP_DMX = 0x5000;
const PROTOCOL_VERSION = 14;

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
    this.socket = null;
    this.timer = null;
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

  start() {
    return new Promise((resolve, reject) => {
      if (this.socket) return resolve();
      const sock = this.createSocket();
      sock.on('error', (err) => this._handleError(err, 'socket'));
      sock.bind(() => {
        try {
          sock.setBroadcast(true);
        } catch (err) {
          this.log.warn('Could not enable UDP broadcast; unicast to the node IP will still work', { err });
        }
        this.socket = sock;
        this.stats.startedAt = new Date().toISOString();
        this._restartTimer();
        this.log.info('Art-Net output started', { host: this.host, port: this.port, universe: this.universe });
        resolve();
      });
      sock.once('error', reject);
    });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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

module.exports = { buildArtDmx, parseArtDmx, ArtNetSender, ARTNET_PORT };
