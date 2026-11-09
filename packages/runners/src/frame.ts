// A live frame of a running Playwright test (ADR 0045): the reporter reads the trace's own screencast JPEG and prints it as
// base64. The line skips the text redactor, so only bytes that are one plain JPEG within these bounds are kept.

export const MAX_FRAME_BYTES = 204_800;
export const MAX_FRAME_WIDTH = 960;
export const MAX_FRAME_HEIGHT = 2000;
const MAX_BASE64 = Math.ceil(MAX_FRAME_BYTES / 3) * 4;

/** Width and height from the first start-of-frame marker, walking the segments from SOI; null when there is none before the scan. */
function size(jpeg: Buffer): { width: number; height: number } | null {
  let at = 2;
  while (at + 4 <= jpeg.length) {
    if (jpeg[at] !== 0xff) return null;
    const marker = jpeg[at + 1]!;
    // Fill bytes before a marker.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC): length, precision, height, width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return at + 9 <= jpeg.length ? { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) } : null;
    if (marker === 0xda || marker === 0xd9) return null;
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  return null;
}

/** The JPEG of a frame line's `data`, or null unless it is canonical base64 of at most 204,800 bytes, SOI to EOI, 1-960 px wide and 1-2000 px high. */
export function jpegFrame(base64: unknown): Buffer | null {
  if (typeof base64 !== "string" || !base64 || base64.length > MAX_BASE64) return null;
  const jpeg = Buffer.from(base64, "base64");
  // Buffer.from skips characters outside the alphabet: only a string that encodes back the same is canonical.
  if (jpeg.length > MAX_FRAME_BYTES || jpeg.toString("base64") !== base64) return null;
  if (jpeg.length < 6 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return null;
  if (jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) return null;
  const found = size(jpeg);
  // Height 0 (set later by a DNL marker) or a tall strip of a page is not a frame of the viewport.
  return found && found.width >= 1 && found.width <= MAX_FRAME_WIDTH && found.height >= 1 && found.height <= MAX_FRAME_HEIGHT ? jpeg : null;
}
