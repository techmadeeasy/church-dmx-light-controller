'use strict';
// Troubleshooting tool: listens for Art-Net and prints what arrives.
// Run on any PC on the lighting network:  npm run monitor
// (Close other Art-Net software first, only one program can usually listen on port 6454.)
// Options: --universe 0   --channels 1-14

const dgram = require('dgram');
const { parseArtDmx, ARTNET_PORT } = require('../src/artnet');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1]]);
  return acc;
}, []));
const onlyUniverse = args.universe !== undefined ? Number(args.universe) : null;
const [from, to] = (args.channels || '1-16').split('-').map(Number);

const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
const counts = new Map();
let last = new Map();

sock.on('message', (buf, rinfo) => {
  const p = parseArtDmx(buf);
  if (!p) return;
  if (onlyUniverse !== null && p.universe !== onlyUniverse) return;
  const key = `${rinfo.address} U${p.universe}`;
  counts.set(key, (counts.get(key) || 0) + 1);
  last.set(key, p);
});
sock.on('error', (err) => {
  console.error(`Cannot listen on UDP ${ARTNET_PORT}: ${err.message}`);
  if (err.code === 'EADDRINUSE') console.error('Another program is using the Art-Net port. Close it and try again.');
  process.exit(1);
});
sock.bind(ARTNET_PORT, () => console.log(`Listening for Art-Net on UDP ${ARTNET_PORT}, showing channels ${from}-${to}. Ctrl+C to stop.`));

setInterval(() => {
  if (!counts.size) { console.log('No Art-Net received in the last second.'); return; }
  for (const [key, n] of counts) {
    const p = last.get(key);
    const vals = Array.from(p.data.slice(from - 1, to)).map((v) => String(v).padStart(3)).join(' ');
    console.log(`${key}  ${n} pkt/s  seq ${String(p.sequence).padStart(3)}  ch${from}-${to}: ${vals}`);
  }
  counts.clear();
  last = new Map();
}, 1000);
