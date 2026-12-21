const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = Object.create(null);
for (let i = 0; i < B64.length; i++) B64_INDEX[B64[i]] = i;
const MASK_PATTERN = /<<E:([A-Za-z0-9+/=]+)>>/g;

function decodeUtf8(bytes) {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const first = bytes[i];
    let codePoint = 0;
    let extra = 0;
    if (first < 0x80) {
      codePoint = first;
    } else if (first >= 0xc2 && first <= 0xdf) {
      codePoint = first & 0x1f;
      extra = 1;
    } else if (first >= 0xe0 && first <= 0xef) {
      codePoint = first & 0x0f;
      extra = 2;
    } else if (first >= 0xf0 && first <= 0xf4) {
      codePoint = first & 0x07;
      extra = 3;
    } else {
      return null;
    }
    if (i + extra >= bytes.length) return null;
    for (let j = 1; j <= extra; j++) {
      const cont = bytes[i + j];
      if (cont < 0x80 || cont > 0xbf) return null;
      codePoint = (codePoint << 6) | (cont & 0x3f);
    }
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
    out += String.fromCodePoint(codePoint);
    i += extra + 1;
  }
  return out;
}

function decodeMaskedToken(token) {
  if (!token || token.length % 4 !== 0) return null;
  const reversed = token.split('').reverse().join('');
  const bytes = [];
  for (let i = 0; i < reversed.length; i += 4) {
    const c0 = reversed[i];
    const c1 = reversed[i + 1];
    const c2 = reversed[i + 2];
    const c3 = reversed[i + 3];
    const v0 = B64_INDEX[c0];
    const v1 = B64_INDEX[c1];
    if (v0 === undefined || v1 === undefined) return null;
    const lastGroup = i + 4 >= reversed.length;
    const pad2 = c2 === '=';
    const pad3 = c3 === '=';
    if ((pad2 || pad3) && !lastGroup) return null;
    if (pad2 && !pad3) return null;
    const v2 = pad2 ? 0 : B64_INDEX[c2];
    const v3 = pad3 ? 0 : B64_INDEX[c3];
    if (v2 === undefined || v3 === undefined) return null;
    bytes.push(((v0 << 2) | (v1 >> 4)) & 0xff);
    if (!pad2) bytes.push((((v1 & 15) << 4) | (v2 >> 2)) & 0xff);
    if (!pad3) bytes.push((((v2 & 3) << 6) | v3) & 0xff);
  }
  const decoded = decodeUtf8(bytes);
  if (decoded === null || !decoded) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/.test(decoded)) return null;
  return decoded;
}

export function unmaskText(text) {
  if (typeof text !== 'string' || !text.includes('<<E:')) return text;
  let out = text;
  for (let round = 0; round < 3; round++) {
    let changed = false;
    out = out.replace(MASK_PATTERN, (match, token) => {
      const decoded = decodeMaskedToken(token);
      if (decoded === null) return match;
      changed = true;
      return decoded;
    });
    if (!changed) break;
  }
  return out;
}

export function unwrapMaskedUrl(url) {
  if (typeof url !== 'string' || !url.includes('<<E:')) return url;
  return unmaskText(url.trim());
}
