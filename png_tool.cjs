// 纯 node PNG 工具：解码（含全部 5 种滤波器）、裁剪、缩放、圆角、编码
const fs = require('fs');
const zlib = require('zlib');

function decode(file) {
  const buf = fs.readFileSync(file);
  let pos = 8, w = 0, h = 0, bitDepth, colorType;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bitDepth ' + bitDepth + ' not supported');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? line[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      if (f === 1) line[i] = (line[i] + a) & 255;
      else if (f === 2) line[i] = (line[i] + b) & 255;
      else if (f === 3) line[i] = (line[i] + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        line[i] = (line[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    }
    prev = line;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, s = x * ch;
      if (colorType === 6) { out[o] = line[s]; out[o+1] = line[s+1]; out[o+2] = line[s+2]; out[o+3] = line[s+3]; }
      else if (colorType === 2) { out[o] = line[s]; out[o+1] = line[s+1]; out[o+2] = line[s+2]; out[o+3] = 255; }
      else if (colorType === 0) { out[o] = out[o+1] = out[o+2] = line[s]; out[o+3] = 255; }
      else if (colorType === 4) { out[o] = out[o+1] = out[o+2] = line[s]; out[o+3] = line[s+1]; }
    }
  }
  return { w, h, data: out };
}

// 面积平均缩放到目标尺寸
function resize(img, tw, th) {
  const out = Buffer.alloc(tw * th * 4);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * img.h / th), y1 = Math.max(y0 + 1, Math.floor((ty + 1) * img.h / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * img.w / tw), x1 = Math.max(x0 + 1, Math.floor((tx + 1) * img.w / tw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const o = (y * img.w + x) * 4, al = img.data[o+3] / 255;
        r += img.data[o] * al; g += img.data[o+1] * al; b += img.data[o+2] * al;
        a += img.data[o+3]; n++;
      }
      const o = (ty * tw + tx) * 4, am = a / n / 255;
      out[o] = am > 0 ? Math.round(r / n / am) : 0;
      out[o+1] = am > 0 ? Math.round(g / n / am) : 0;
      out[o+2] = am > 0 ? Math.round(b / n / am) : 0;
      out[o+3] = Math.round(a / n);
    }
  }
  return { w: tw, h: th, data: out };
}

// 裁剪
function crop(img, cx, cy, cw, chh) {
  const out = Buffer.alloc(cw * chh * 4);
  for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
    const sy = cy + y, sx = cx + x;
    const o = (y * cw + x) * 4;
    if (sy < 0 || sy >= img.h || sx < 0 || sx >= img.w) { out[o+3] = 0; continue; }
    const s = (sy * img.w + sx) * 4;
    out[o] = img.data[s]; out[o+1] = img.data[s+1]; out[o+2] = img.data[s+2]; out[o+3] = img.data[s+3];
  }
  return { w: cw, h: chh, data: out };
}

// 圆角（半径 r，边缘留白 m）
function round(img, r, m) {
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
    const o = (y * img.w + x) * 4;
    const dx = Math.max(m + r - (x + 0.5), (x + 0.5) - (img.w - m - r), 0);
    const dy = Math.max(m + r - (y + 0.5), (y + 0.5) - (img.h - m - r), 0);
    const d = Math.hypot(dx, dy);
    if (d > r) img.data[o+3] = 0;
  }
  return img;
}

function encode(img, file) {
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const t = [];
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    let crc = 0xffffffff;
    for (const byte of body) crc = t[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    crc = (crc ^ 0xffffffff) >>> 0;
    const cb = Buffer.alloc(4); cb.writeUInt32BE(crc);
    return Buffer.concat([len, body, cb]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.w, 0); ihdr.writeUInt32BE(img.h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(img.h * (img.w * 4 + 1));
  for (let y = 0; y < img.h; y++) {
    raw[y * (img.w * 4 + 1)] = 1; // Sub filter 通常对照片压缩率差，用 None 最稳
    raw[y * (img.w * 4 + 1)] = 0;
    img.data.copy(raw, y * (img.w * 4 + 1) + 1, y * img.w * 4, (y + 1) * img.w * 4);
  }
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]));
}

module.exports = { decode, resize, crop, round, encode };

// 命令行入口：node png_tool.cjs <cmd> ...
if (require.main === module) {
  const [,, cmd, src, ...rest] = process.argv;
  const img = decode(src);
  if (cmd === 'overview') {
    const [out, size] = rest;
    encode(resize(img, +size, +size), out);
    console.log(out, +size + 'x' + +size);
  } else if (cmd === 'crop') {
    // src cx cy w h out [targetSize] [roundR]
    const [cx, cy, cw, chh, out, ts, rr] = rest;
    let c = crop(img, +cx, +cy, +cw, +chh);
    if (ts) c = resize(c, +ts, +ts);
    if (rr) c = round(c, +rr, 0);
    encode(c, out);
    console.log(out, c.w + 'x' + c.h);
  }
}
