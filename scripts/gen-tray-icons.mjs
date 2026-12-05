// Deterministic placeholder tray icons (phase 10 replaces the art): a 16 px pixel mascot, a badged variant
// and a 16 px taskbar overlay dot. Run with `npm run tray:icons`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const output = new URL('../app/main/assets/', import.meta.url);
// The badge dot uses the dark theme's --color-danger value (ui/src/theme/tokens.ts).
const danger = '#f25c6a';
const ring = '#1b1d24';
const mascot = [
  [4, 1, 8, 2, '#51352a'], // hair
  [3, 2, 1, 3, '#51352a'],
  [12, 2, 1, 3, '#51352a'],
  [4, 3, 8, 5, '#f1c9a5'], // face
  [6, 5, 1, 1, '#2b2220'], // eyes
  [9, 5, 1, 1, '#2b2220'],
  [3, 8, 10, 6, '#d97757'], // shirt
  [5, 14, 2, 2, '#3a3d4a'], // legs
  [9, 14, 2, 2, '#3a3d4a'],
];

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, out.length - 4)), out.length - 4);
  return out;
}

function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function canvas(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const set = (x, y, color) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const [r, g, b] = Buffer.from(color.slice(1), 'hex');
    pixels.set([r, g, b, 255], (y * size + x) * 4);
  };
  return { pixels, set };
}

/** Grid art is drawn on a 16-cell grid; `scale` is pixels per cell. */
function draw(scale, { figure, dot }) {
  const size = 16 * scale;
  const { pixels, set } = canvas(size);
  if (figure) {
    for (const [x, y, w, h, color] of mascot) {
      for (let py = y * scale; py < (y + h) * scale; py++) for (let px = x * scale; px < (x + w) * scale; px++) set(px, py, color);
    }
  }
  if (dot) {
    const { cx, cy, r } = dot;
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        const d = Math.hypot(px + 0.5 - cx * scale, py + 0.5 - cy * scale);
        if (d <= r * scale) set(px, py, d > (r - 1) * scale ? ring : danger); // 1-cell dark ring keeps the dot readable on any taskbar
      }
    }
  }
  return png(size, pixels);
}

const badge = { cx: 12, cy: 12, r: 4 };
mkdirSync(output, { recursive: true });
writeFileSync(new URL('tray.png', output), draw(1, { figure: true }));
writeFileSync(new URL('tray@2x.png', output), draw(2, { figure: true }));
writeFileSync(new URL('tray-badge.png', output), draw(1, { figure: true, dot: badge }));
writeFileSync(new URL('tray-badge@2x.png', output), draw(2, { figure: true, dot: badge }));
writeFileSync(new URL('overlay-badge.png', output), draw(1, { dot: { cx: 8, cy: 8, r: 7 } }));
