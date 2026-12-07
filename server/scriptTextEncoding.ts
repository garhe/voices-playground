export function encodeLike(text: string, source: Buffer): Buffer {
  if (source[0] === 0xff && source[1] === 0xfe) return Buffer.from(`\uFEFF${text}`, 'utf16le');
  if (source[0] === 0xfe && source[1] === 0xff) return Buffer.from(`\uFEFF${text}`, 'utf16le').swap16();
  return Buffer.from(source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf ? `\uFEFF${text}` : text);
}
