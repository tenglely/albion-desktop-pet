// 生成 256x256 应用图标：樱花粉圆角底 + 白色爱心（纯 node，无依赖）
const fs = require('fs');
const zlib = require('zlib');

const S = 256;
const px = new Uint8Array(S * S * 4);

function roundedRectDist(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r);
  const qy = Math.abs(y - cy) - (hh - r);
  const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}
function heartField(x, y) {
  // 归一化心形隐式方程，<0 在内部
  const nx = x / 52, ny = -(y - 8) / 52;
  const a = nx * nx + ny * ny - 1;
  return a * a * a - nx * nx * ny * ny * ny;
}
function smooth(d) { return Math.max(0, Math.min(1, 0.5 - d * 6)); } // 锐利抗锯齿

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4;
    const rr = roundedRectDist(x + 0.5, y + 0.5, S / 2, S / 2, S / 2 - 2, S / 2 - 2, 52);
    const bgA = smooth(rr);
    // 粉色渐变背景（上浅下深）
    const t = y / S;
    const r = Math.round(255 - 24 * t), g = Math.round(214 - 84 * t), b = Math.round(231 - 60 * t);
    // 心形（深粉）
    const hd = heartField(x + 0.5 - S / 2, y + 0.5 - S / 2);
    const hA = Math.max(0, Math.min(1, 0.5 - hd * 8));
    let R = r, G = g, B = b, A = Math.round(255 * bgA);
    if (hA > 0) {
      R = Math.round(R + (244 - R) * hA); G = Math.round(G + (92 - G) * hA); B = Math.round(B + (124 - B) * hA);
    }
    px[i] = R; px[i + 1] = G; px[i + 2] = B; px[i + 3] = A;
  }
}

// PNG 编码
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crcTable = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  let crc = 0xffffffff;
  for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  const crcB = Buffer.alloc(4); crcB.writeUInt32BE(crc);
  return Buffer.concat([len, body, crcB]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  Buffer.from(px.buffer, y * S * 4, S * 4).copy(raw, y * (S * 4 + 1) + 1);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
fs.writeFileSync(__dirname + '/icon.png', png);
console.log('icon.png 256x256 written,', png.length, 'bytes');
