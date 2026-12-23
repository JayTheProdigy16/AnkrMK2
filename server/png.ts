/**
 * Just enough PNG to mark a point on a screenshot: decode 8-bit RGB/RGBA (non-interlaced), draw a
 * ring, encode again. Anything else is left as it was (mark returns undefined).
 */
import { inflateSync, deflateSync, crc32 } from 'node:zlib';

interface Image { w: number; h: number; px: Buffer } // RGBA

function decode(png: Buffer): Image | undefined {
  if (png.readUInt32BE(0) !== 0x89504e47) return undefined;
  let off = 8, w = 0, h = 0, type = 0;
  const idat: Buffer[] = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off), kind = png.toString('latin1', off + 4, off + 8), data = png.subarray(off + 8, off + 8 + len);
    if (kind === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); type = data[9];
      if (data[8] !== 8 || data[12] !== 0 || (type !== 2 && type !== 6)) return undefined;
    } else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    off += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3, stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      px[o] = cur[x * bpp]; px[o + 1] = cur[x * bpp + 1]; px[o + 2] = cur[x * bpp + 2]; px[o + 3] = bpp === 4 ? cur[x * bpp + 3] : 255;
    }
    [prev, cur] = [cur, prev];
  }
  return { w, h, px };
}

function chunk(kind: string, data: Buffer) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(kind, 4, 'latin1');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

function encode({ w, h, px }: Image): Buffer {
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** The PNG (base64) no wider or taller than `max` px (area averaged), with its new size; the same
 *  picture if it is already small enough or can't be read. */
export function scalePng(base64: string, max: number): { data: string; w?: number; h?: number; scale: number } {
  try {
    const img = decode(Buffer.from(base64, 'base64'));
    if (!img) return { data: base64, scale: 1 };
    const s = Math.min(1, max / Math.max(img.w, img.h));
    if (s >= 1) return { data: base64, w: img.w, h: img.h, scale: 1 };
    const w = Math.max(1, Math.round(img.w * s)), h = Math.max(1, Math.round(img.h * s));
    const px = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      const y0 = Math.floor(y * img.h / h), y1 = Math.max(y0 + 1, Math.floor((y + 1) * img.h / h));
      for (let x = 0; x < w; x++) {
        const x0 = Math.floor(x * img.w / w), x1 = Math.max(x0 + 1, Math.floor((x + 1) * img.w / w));
        let r = 0, g = 0, b = 0, a = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
          const o = (yy * img.w + xx) * 4; r += img.px[o]; g += img.px[o + 1]; b += img.px[o + 2]; a += img.px[o + 3];
        }
        const n = (y1 - y0) * (x1 - x0), o = (y * w + x) * 4;
        px[o] = r / n; px[o + 1] = g / n; px[o + 2] = b / n; px[o + 3] = a / n;
      }
    }
    return { data: encode({ w, h, px }).toString('base64'), w, h, scale: w / img.w };
  } catch { return { data: base64, scale: 1 }; }
}

/** The PNG (base64) with a red ring and a dot at each point, or undefined if it can't be read. */
export function markPoints(base64: string, points: { x: number; y: number }[]): string | undefined {
  try {
    const img = decode(Buffer.from(base64, 'base64'));
    if (!img) return undefined;
    const put = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= img.w || y >= img.h) return;
      const o = (y * img.w + x) * 4;
      img.px[o] = 255; img.px[o + 1] = 32; img.px[o + 2] = 32; img.px[o + 3] = 255;
    };
    for (const p of points) {
      const cx = Math.round(p.x), cy = Math.round(p.y);
      for (let dy = -14; dy <= 14; dy++) for (let dx = -14; dx <= 14; dx++) {
        const d = Math.hypot(dx, dy);
        if ((d >= 10 && d <= 12.5) || d <= 2) put(cx + dx, cy + dy);
      }
    }
    return encode(img).toString('base64');
  } catch { return undefined; }
}
