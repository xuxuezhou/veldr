// Cutting text to a size in UTF-8 bytes without splitting a character: the
// hub bounds what it is sent in bytes.
const utf8Encoder = new TextEncoder();

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/** Returns the longest prefix of `text` whose UTF-8 encoding is <= `maxBytes`,
 * without splitting multi-byte characters or UTF-16 surrogate pairs. */
export function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const w = codePointUtf8Bytes(cp);
    if (bytes + w > maxBytes) break;
    bytes += w;
    i += cp > 0xffff ? 2 : 1;
  }
  return text.slice(0, i);
}

/** Returns the longest suffix of `text` whose UTF-8 encoding is <= `maxBytes`,
 * without splitting multi-byte characters or UTF-16 surrogate pairs. */
export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let prev = i - 1;
    const cu = text.charCodeAt(prev);
    // Walk back across UTF-16 surrogate pair when low surrogate is preceded by high surrogate.
    if (cu >= 0xdc00 && cu <= 0xdfff && prev > 0) {
      const hi = text.charCodeAt(prev - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) prev--;
    }
    const cp = text.codePointAt(prev)!;
    const w = codePointUtf8Bytes(cp);
    if (bytes + w > maxBytes) break;
    bytes += w;
    i = prev;
  }
  return text.slice(i);
}
