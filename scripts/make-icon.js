'use strict';

// 生成 Halyard 自己的应用图标：深色圆角底 + 一个滑轮和一段缆绳。
// 不依赖任何第三方图标资源，PNG 直接用 zlib 手写，icns 交给系统的 iconutil。

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

const BG = [29, 33, 39];
const ACCENT = [201, 164, 104];

const ICONSET_SIZES = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
];

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePng(size, rgba) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 返回 null 表示透明，否则返回颜色。坐标都归一化到 0..1。 */
function sample(u, v) {
  const radius = 0.22;
  const dx = Math.max(Math.abs(u - 0.5) - (0.5 - radius), 0);
  const dy = Math.max(Math.abs(v - 0.5) - (0.5 - radius), 0);
  if (dx * dx + dy * dy > radius * radius) return null;

  // 桅杆
  if (Math.abs(u - 0.3) <= 0.022 && v >= 0.15 && v <= 0.85) return ACCENT;
  // 帆：直角三角形，斜边从左上到右下
  if (u >= 0.36 && v <= 0.76 && v >= 0.18 + (u - 0.36) * 1.318) return ACCENT;
  // 帆桁
  if (Math.abs(v - 0.8) <= 0.022 && u >= 0.22 && u <= 0.84) return ACCENT;
  return BG;
}

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const steps = 4;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let hits = 0;
      for (let sy = 0; sy < steps; sy += 1) {
        for (let sx = 0; sx < steps; sx += 1) {
          const color = sample((x + (sx + 0.5) / steps) / size, (y + (sy + 0.5) / steps) / size);
          if (!color) continue;
          hits += 1;
          r += color[0];
          g += color[1];
          b += color[2];
        }
      }
      const offset = (y * size + x) * 4;
      if (!hits) continue;
      rgba[offset] = Math.round(r / hits);
      rgba[offset + 1] = Math.round(g / hits);
      rgba[offset + 2] = Math.round(b / hits);
      rgba[offset + 3] = Math.round((hits / (steps * steps)) * 255);
    }
  }
  return encodePng(size, rgba);
}

/** 在 outDir 里生成 Halyard.iconset 并转成 Halyard.icns，返回 icns 路径。 */
function makeIcon(outDir) {
  const iconset = path.join(outDir, 'Halyard.iconset');
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });
  for (const [name, size] of ICONSET_SIZES) {
    fs.writeFileSync(path.join(iconset, name), render(size));
  }
  const icns = path.join(outDir, 'Halyard.icns');
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', icns]);
  return icns;
}

module.exports = { makeIcon };

if (require.main === module) {
  const target = process.argv[2] || path.join(__dirname, '..', 'build', 'icon');
  fs.mkdirSync(target, { recursive: true });
  process.stdout.write(`${makeIcon(target)}\n`);
}
