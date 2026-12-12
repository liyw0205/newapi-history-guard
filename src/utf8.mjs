export function byteLength(text) {
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) length++;
    else if (c < 2048) length += 2;
    else if (c >= 0xd800 && c <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      length += 4; i++;
    } else length += 3;
  }
  return length;
}

class UTF8Encoder {
  encode(text = '') {
    const out = new Uint8Array(byteLength(String(text)));
    let offset = 0;
    for (const char of String(text)) {
      let c = char.codePointAt(0);
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 128) out[offset++] = c;
      else if (c < 2048) { out[offset++] = 0xc0 | c >> 6; out[offset++] = 0x80 | c & 63; }
      else if (c < 65536) { out[offset++] = 0xe0 | c >> 12; out[offset++] = 0x80 | c >> 6 & 63; out[offset++] = 0x80 | c & 63; }
      else { out[offset++] = 0xf0 | c >> 18; out[offset++] = 0x80 | c >> 12 & 63; out[offset++] = 0x80 | c >> 6 & 63; out[offset++] = 0x80 | c & 63; }
    }
    return out;
  }
}

class UTF8Decoder {
  decode(bytes = new Uint8Array()) {
    let out = '';
    for (let i = 0; i < bytes.length;) {
      let c = bytes[i++], n = 0;
      if (c >= 240) { c &= 7; n = 3; }
      else if (c >= 224) { c &= 15; n = 2; }
      else if (c >= 192) { c &= 31; n = 1; }
      for (let j = 0; j < n; j++) c = c << 6 | bytes[i++] & 63;
      out += String.fromCodePoint(c);
    }
    return out;
  }
}

export const TextEncoder = globalThis.TextEncoder || UTF8Encoder;
export const TextDecoder = globalThis.TextDecoder || UTF8Decoder;
