'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { buildArtDmx, parseArtDmx, ArtNetSender, buildArtPoll, buildArtPollReply, parseArtPollReply } = require('../src/artnet');
const { createLogger } = require('../src/logger');

const quietLogger = () => createLogger({ console: false, logDir: null });

test('ArtDmx packet has the correct header and layout', () => {
  const data = new Uint8Array(512);
  data[0] = 255; data[511] = 7;
  const p = buildArtDmx(0, data, 42);
  assert.equal(p.length, 530);
  assert.equal(p.subarray(0, 8).toString('latin1'), 'Art-Net\0');
  assert.equal(p.readUInt16LE(8), 0x5000, 'OpCode little-endian');
  assert.equal(p.readUInt16BE(10), 14, 'protocol version 14');
  assert.equal(p[12], 42, 'sequence');
  assert.equal(p.readUInt16BE(16), 512, 'length big-endian');
  assert.equal(p[18], 255);
  assert.equal(p[529], 7);
});

test('universe numbers split into SubUni and Net', () => {
  const p = buildArtDmx(0x0312, new Uint8Array(2));
  assert.equal(p[14], 0x12);
  assert.equal(p[15], 0x03);
  assert.equal(parseArtDmx(p).universe, 0x0312);
});

test('odd lengths are padded to even', () => {
  assert.equal(buildArtDmx(0, new Uint8Array(3)).readUInt16BE(16), 4);
});

test('invalid universe is rejected', () => {
  assert.throws(() => buildArtDmx(40000, new Uint8Array(512)), RangeError);
  assert.throws(() => buildArtDmx(-1, new Uint8Array(512)), RangeError);
});

test('parse round-trips build', () => {
  const data = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
  const parsed = parseArtDmx(buildArtDmx(5, data, 9));
  assert.deepEqual(Array.from(parsed.data), Array.from(data));
  assert.equal(parsed.sequence, 9);
  assert.equal(parseArtDmx(Buffer.from('not artnet at all!!')), null);
});

function fakeSocket({ failWith } = {}) {
  const s = new EventEmitter();
  s.sent = [];
  s.bind = (...args) => setImmediate(args.find((a) => typeof a === 'function'));
  s.setBroadcast = () => {};
  s.send = (buf, port, host, cb) => { s.sent.push({ buf, port, host }); setImmediate(() => cb(failWith || null)); };
  s.close = (cb) => cb();
  return s;
}

test('sender streams packets and counts them', async () => {
  const sock = fakeSocket();
  const sender = new ArtNetSender({ host: '2.0.0.10', universe: 1, refreshHz: 40, getData: () => new Uint8Array(512), logger: quietLogger(), createSocket: () => sock });
  await sender.start();
  sender.sendNow(); sender.sendNow();
  await new Promise((r) => setImmediate(r));
  await sender.stop();
  assert.ok(sock.sent.length >= 2);
  assert.equal(sock.sent[0].host, '2.0.0.10');
  assert.equal(sock.sent[0].port, 6454);
  assert.equal(parseArtDmx(sock.sent[0].buf).universe, 1);
  assert.ok(sender.stats.packetsSent >= 2);
  // sequence increments and skips 0
  assert.notEqual(sock.sent[0].buf[12], sock.sent[1].buf[12]);
});

test('send errors are counted, logged once with a hint, not spammed', async () => {
  const err = Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' });
  const logger = quietLogger();
  const sender = new ArtNetSender({ host: '2.0.0.10', getData: () => new Uint8Array(512), logger, createSocket: () => fakeSocket({ failWith: err }) });
  await sender.start();
  for (let i = 0; i < 5; i++) sender.sendNow();
  await new Promise((r) => setTimeout(r, 10));
  await sender.stop();
  assert.equal(sender.stats.sendErrors, 5);
  assert.match(sender.stats.lastError, /ENETUNREACH/);
  const errors = logger.recent(100, 'error');
  assert.equal(errors.length, 1, 'only one error log line for a burst');
  assert.match(errors[0].data.hint, /subnet/);
});

test('ArtPoll / ArtPollReply round trip', () => {
  const poll = buildArtPoll();
  assert.equal(poll.subarray(0, 8).toString('ascii'), 'Art-Net\0');
  assert.equal(poll.readUInt16LE(8), 0x2000);
  const r = parseArtPollReply(buildArtPollReply({ ip: '2.0.0.10', shortName: 'eDMX1', longName: 'DMXking eDMX1 PRO' }));
  assert.equal(r.ip, '2.0.0.10');
  assert.equal(r.shortName, 'eDMX1');
  assert.equal(r.longName, 'DMXking eDMX1 PRO');
  assert.equal(parseArtPollReply(poll), null);
});

test('an open socket is NOT reported as connected; only a node reply is', async () => {
  const sock = fakeSocket();
  const sender = new ArtNetSender({ host: '2.0.0.10', getData: () => new Uint8Array(512), logger: quietLogger(), createSocket: () => sock });
  await sender.start();
  sender.sendNow();
  await new Promise((r) => setImmediate(r));
  assert.equal(sender.stats.packetsSent, 1, 'packets "sent" fine even though nobody is listening');
  assert.equal(sender.connection().state, 'searching');

  sender.poll();
  assert.ok(sock.sent.some((p) => p.buf.readUInt16LE(8) === 0x2000), 'ArtPoll was sent');

  // A node at another IP answers: found, but not the one we are sending to.
  sock.emit('message', buildArtPollReply({ ip: '2.0.0.99', shortName: 'Other' }), { address: '2.0.0.99', port: 6454 });
  assert.equal(sender.connection().state, 'elsewhere');

  sock.emit('message', buildArtPollReply({ ip: '2.0.0.10', shortName: 'Stage' }), { address: '2.0.0.10', port: 6454 });
  const c = sender.connection();
  assert.equal(c.state, 'connected');
  assert.equal(c.node.shortName, 'Stage');

  // Node goes quiet: after the timeout it is no longer connected.
  assert.equal(sender.connection(Date.now() + 11000).state, 'searching');
  await sender.stop();
  assert.equal(sender.connection().state, 'stopped');
});

test('broadcast output counts any replying node as connected', async () => {
  const sock = fakeSocket();
  const sender = new ArtNetSender({ host: '255.255.255.255', getData: () => new Uint8Array(512), logger: quietLogger(), createSocket: () => sock });
  await sender.start();
  assert.equal(sender.connection().state, 'searching');
  sock.emit('message', buildArtPollReply({ ip: '10.0.0.5' }), { address: '10.0.0.5', port: 6454 });
  assert.equal(sender.connection().state, 'connected');
  await sender.stop();
});
