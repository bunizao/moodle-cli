// Fetch exposes header values as Latin-1 byte strings. Services that write raw UTF-8 into
// Content-Disposition (Moodle pluginfile downloads do) therefore arrive mojibaked; when the
// bytes are valid UTF-8, decode them again instead of keeping the Latin-1 reading.
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function decodeHeaderText(value: string): string {
  if (!/[\u0080-\u00ff]/u.test(value)) return value;
  try {
    return UTF8_DECODER.decode(Uint8Array.from(value, (char) => char.charCodeAt(0)));
  } catch {
    return value;
  }
}

export function contentDispositionFilename(value: string | null): string | undefined {
  if (!value) return undefined;
  const extended = value.match(/filename\*\s*=\s*([^;]+)/iu)?.[1]?.trim().replace(/^"|"$/gu, "");
  if (extended) {
    const encoded = extended.replace(/^[^']*'[^']*'/u, "");
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  }
  const quoted = value.match(/filename\s*=\s*"((?:\\.|[^"])*)"/iu)?.[1];
  if (quoted !== undefined) return decodeHeaderText(quoted.replace(/\\([\\"])/gu, "$1"));
  const plain = value.match(/filename\s*=\s*([^;]+)/iu)?.[1]?.trim();
  return plain === undefined ? undefined : decodeHeaderText(plain);
}
