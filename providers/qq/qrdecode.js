// QQ 号扫码二维码内容解码：ptqrshow 只返回图片，播放器扫码弹窗只能编码文字，
// 因此在插件内解出图片里的 txz 直链再交给弹窗编码。解码失败返回 null，调用方回落微信扫码。
import jsQR from '../../shared/jsqr.js';

function inflate(data, start, end) {
  let bitPos = start * 8;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = data[bitPos >> 3] || 0;
      v |= ((byte >> (bitPos & 7)) & 1) << i;
      bitPos++;
    }
    return v;
  };
  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  function buildHuffman(lengths) {
    const counts = new Array(16).fill(0);
    for (const l of lengths) counts[l]++;
    counts[0] = 0;
    const offs = new Array(17).fill(0);
    for (let i = 1; i < 16; i++) offs[i + 1] = offs[i] + counts[i];
    const symbols = new Array(lengths.length).fill(0);
    for (let s = 0; s < lengths.length; s++) if (lengths[s]) symbols[offs[lengths[s]]++] = s;
    return { counts, symbols };
  }
  function decodeSymbol(h) {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= readBits(1);
      const count = h.counts[len];
      if (code - first < count) return h.symbols[index + (code - first)];
      index += count; first = (first + count) << 1; code <<= 1;
    }
    throw new Error('bad huffman code');
  }
  const out = [];
  let final = 0;
  while (!final) {
    final = readBits(1);
    const type = readBits(2);
    if (type === 0) {
      bitPos = (bitPos + 7) & ~7;
      const len = data[bitPos >> 3] | (data[(bitPos >> 3) + 1] << 8);
      bitPos += 32;
      for (let i = 0; i < len; i++) out.push(data[bitPos >> 3 + i] || 0);
      bitPos += len * 8;
    } else {
      let litH, distH;
      if (type === 1) {
        const litLen = new Array(288).fill(8);
        litLen[144] = 9; litLen[256] = 7;
        for (let i = 257; i < 288; i++) litLen[i] = 8;
        litH = buildHuffman(litLen);
        distH = buildHuffman(new Array(32).fill(5));
      } else if (type === 2) {
        const hlit = readBits(5) + 257, hdist = readBits(5) + 1, hclen = readBits(4) + 4;
        const ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
        const codeLen = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) codeLen[ORDER[i]] = readBits(3);
        const codeH = buildHuffman(codeLen);
        const lengths = new Array(hlit + hdist).fill(0);
        let i = 0;
        while (i < lengths.length) {
          const sym = decodeSymbol(codeH);
          if (sym < 16) lengths[i++] = sym;
          else if (sym === 16) { const prev = lengths[i - 1]; const rep = 3 + readBits(2); for (let k = 0; k < rep; k++) lengths[i++] = prev; }
          else if (sym === 17) { const rep = 3 + readBits(3); i += rep; }
          else { const rep = 11 + readBits(7); i += rep; }
        }
        litH = buildHuffman(lengths.slice(0, hlit));
        distH = buildHuffman(lengths.slice(hlit));
      } else throw new Error('invalid block type');
      for (;;) {
        const sym = decodeSymbol(litH);
        if (sym === 256) break;
        if (sym < 256) out.push(sym);
        else {
          const idx = sym - 257;
          const len = LEN_BASE[idx] + readBits(LEN_EXTRA[idx]);
          const dsym = decodeSymbol(distH);
          const dist = DIST_BASE[dsym] + readBits(DIST_EXTRA[dsym]);
          for (let k = 0; k < len; k++) out.push(out[out.length - dist]);
        }
      }
    }
  }
  return new Uint8Array(out);
}
function decodePngLuminance(bytes) {
  const sig = [137,80,78,71,13,10,26,10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null;
  let pos = 8, width = 0, height = 0, bitDepth = 8, colorType = 0, interlace = 0, palette = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const chunk = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (chunk[0] << 24) | (chunk[1] << 16) | (chunk[2] << 8) | chunk[3];
      height = (chunk[4] << 24) | (chunk[5] << 16) | (chunk[6] << 8) | chunk[7];
      bitDepth = chunk[8]; colorType = chunk[9]; interlace = chunk[12];
    } else if (type === 'PLTE') palette = chunk;
    else if (type === 'IDAT') idat.push(chunk);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!width || !height || interlace !== 0 || !idat.length) return null;
  let total = 0; for (const c of idat) total += c.length;
  const compressed = new Uint8Array(total);
  let off = 0; for (const c of idat) { compressed.set(c, off); off += c.length; }
  const raw = inflate(compressed, 2, compressed.length);
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 4 ? 2 : 1;
  const rowBytes = Math.ceil(width * channels * bitDepth / 8);
  const bpp = Math.max(1, Math.ceil(channels * bitDepth / 8));
  const pixels = new Uint8Array(width * height);
  let prevRow = null, p = 0;
  const paeth = (a, b, c) => {
    const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + rowBytes); p += rowBytes;
    const unfiltered = new Uint8Array(rowBytes);
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? unfiltered[x - bpp] : 0;
      const b = prevRow ? prevRow[x] : 0;
      const c = prevRow && x >= bpp ? prevRow[x - bpp] : 0;
      let add = 0;
      if (filter === 1) add = a; else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1; else if (filter === 4) add = paeth(a, b, c);
      unfiltered[x] = (row[x] + add) & 255;
    }
    prevRow = unfiltered;
    for (let x = 0; x < width; x++) {
      let lum;
      if (bitDepth === 8) {
        if (colorType === 3) {
          const pi = unfiltered[x] * 3;
          lum = palette ? (palette[pi] * 77 + palette[pi + 1] * 150 + palette[pi + 2] * 29) >> 8 : unfiltered[x];
        } else if (channels >= 3) lum = (unfiltered[x * channels] * 77 + unfiltered[x * channels + 1] * 150 + unfiltered[x * channels + 2] * 29) >> 8;
        else lum = unfiltered[x * channels];
      } else {
        const bitsPerPixel = channels * bitDepth;
        const bitIndex = x * bitsPerPixel;
        const byte = unfiltered[bitIndex >> 3];
        const shift = 8 - bitDepth - (bitIndex & 7);
        const mask = (1 << bitDepth) - 1;
        const v = (byte >> shift) & mask;
        const max = (1 << bitDepth) - 1;
        if (colorType === 3) {
          const pi = v * 3;
          lum = palette ? (palette[pi] * 77 + palette[pi + 1] * 150 + palette[pi + 2] * 29) >> 8 : (v * 255 / max);
        } else lum = v * 255 / max;
      }
      pixels[y * width + x] = lum;
    }
  }
  return { width, height, pixels };
}

/** 解码 QQ 登录二维码图片字节，返回图片内编码的直链；失败返回空字符串。 */
export function decodeQrContent(bytes) {
  try {
    const img = decodePngLuminance(bytes);
    if (!img) return '';
    const rgba = new Uint8ClampedArray(img.width * img.height * 4);
    for (let i = 0; i < img.pixels.length; i++) {
      const v = img.pixels[i];
      rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
    }
    const res = jsQR(rgba, img.width, img.height);
    const data = String(res?.data || '');
    return /^https?:\/\/txz\.qq\.com\/p\?k=/.test(data) ? data : '';
  } catch (_) {
    return '';
  }
}
