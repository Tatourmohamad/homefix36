'use strict';
/**
 * HomeFix – יצירת אייקוני PWA (PNG) ב־Node טהור, בלי תלויות חיצוניות.
 *
 * למה זה קיים: קבצי PNG בינאריים לא נשמרים במאגר Git של הפרויקט,
 * ולכן האייקונים נוצרים אוטומטית — בזמן בניית תמונת ה־Docker,
 * או מקומית דרך `npm run icons` / `prestart` (רק אם חסרים).
 *
 * שימוש:
 *   node scripts/generate-icons.js              – יוצר/דורס את כל האייקונים
 *   node scripts/generate-icons.js --if-missing – יוצר רק אייקונים חסרים
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ICONS = [
  { file: 'icon-192.png', size: 192, maskable: false },
  { file: 'icon-512.png', size: 512, maskable: false },
  { file: 'maskable-512.png', size: 512, maskable: true },
  { file: 'apple-touch-icon.png', size: 180, maskable: false },
];

const COLORS = {
  bgTop: [13, 116, 124], // #0d747c
  bgBottom: [10, 95, 103], // #0a5f67 – צבע המותג
  roof: [232, 126, 58], // כתום
  wall: [255, 255, 255],
  door: [10, 95, 103],
  window: [245, 176, 65],
};

/* ---------- PNG encoder (מינימלי, RGBA) ---------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  // compression/filter/interlace = 0
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/* ---------- ציור האייקון (בית פשוט על רקע טורקיז) ---------- */

function inRect(x, y, x0, y0, x1, y1) {
  return x >= x0 && x <= x1 && y >= y0 && y <= y1;
}

function inPolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inCircle(x, y, cx, cy, r) {
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

/** צבע בנקודה מנורמלת (0..1). scale מקטין את הבית לאזור הבטוח של maskable. */
function colorAt(x, y, scale) {
  // רקע טורקיז עם מעבר גוון עדין
  const t = y;
  let color = [
    Math.round(COLORS.bgTop[0] + (COLORS.bgBottom[0] - COLORS.bgTop[0]) * t),
    Math.round(COLORS.bgTop[1] + (COLORS.bgBottom[1] - COLORS.bgTop[1]) * t),
    Math.round(COLORS.bgTop[2] + (COLORS.bgBottom[2] - COLORS.bgTop[2]) * t),
  ];

  // המרה לקואורדינטות הבית (מרכז 0.5,0.5)
  const hx = 0.5 + (x - 0.5) / scale;
  const hy = 0.5 + (y - 0.5) / scale;

  // ארובה
  if (inRect(hx, hy, 0.63, 0.22, 0.71, 0.38)) color = COLORS.roof;
  // קירות
  if (inRect(hx, hy, 0.28, 0.42, 0.72, 0.80)) color = COLORS.wall;
  // גג (משולש עבה)
  const roof = [
    [0.5, 0.16],
    [0.84, 0.46],
    [0.74, 0.46],
    [0.5, 0.26],
    [0.26, 0.46],
    [0.16, 0.46],
  ];
  if (inPolygon(hx, hy, roof)) color = COLORS.roof;
  // חלונות
  if (inRect(hx, hy, 0.34, 0.52, 0.42, 0.62)) color = COLORS.window;
  if (inRect(hx, hy, 0.58, 0.52, 0.66, 0.62)) color = COLORS.window;
  // דלת עם קשת
  if (inRect(hx, hy, 0.45, 0.60, 0.55, 0.80) || inCircle(hx, hy, 0.5, 0.60, 0.05)) color = COLORS.door;
  // ידית דלת
  if (inCircle(hx, hy, 0.525, 0.71, 0.012)) color = COLORS.window;

  return color;
}

function renderIcon(size, maskable) {
  const SS = 2; // supersampling להחלקת קצוות
  const big = size * SS;
  const scale = maskable ? 0.78 : 1;
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const nx = (x * SS + sx + 0.5) / big;
          const ny = (y * SS + sy + 0.5) / big;
          const c = colorAt(nx, ny, scale);
          r += c[0];
          g += c[1];
          b += c[2];
        }
      }
      const n = SS * SS;
      const i = (y * size + x) * 4;
      rgba[i] = Math.round(r / n);
      rgba[i + 1] = Math.round(g / n);
      rgba[i + 2] = Math.round(b / n);
      rgba[i + 3] = 255;
    }
  }
  return encodePng(size, size, rgba);
}

function generateIcons({ ifMissing = false, iconsDir } = {}) {
  const dir = iconsDir || path.join(__dirname, '..', 'public', 'icons');
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  for (const icon of ICONS) {
    const target = path.join(dir, icon.file);
    if (ifMissing && fs.existsSync(target)) continue;
    fs.writeFileSync(target, renderIcon(icon.size, icon.maskable));
    written.push(icon.file);
  }
  return written;
}

if (require.main === module) {
  const ifMissing = process.argv.includes('--if-missing');
  const written = generateIcons({ ifMissing });
  if (written.length) console.log(`HomeFix icons generated: ${written.join(', ')}`);
}

module.exports = { generateIcons, renderIcon, ICONS };
