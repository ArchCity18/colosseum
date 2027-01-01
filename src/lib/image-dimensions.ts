/**
 * Actual image dimensions from the file header (Stage 6).
 *
 * The photo route previously trusted client-claimed width/height
 * (each up to 20,000 — a 400-megapixel decompression bomb on paper).
 * Dimensions are now read from the PNG IHDR / JPEG SOF / WebP header
 * itself, pixel count is capped, and a claim that disagrees with the
 * header is refused before any credit is charged. Header parsing is
 * bounded: JPEG segment scan stops at a fixed byte/segment budget.
 */
export const MAX_IMAGE_DIMENSION = 12_000;
export const MAX_IMAGE_PIXELS = 36_000_000; // 6000x6000; client sends <=1600px

export type ImageDimensions = { width: number; height: number };

function u32be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}
function u16be(bytes: Uint8Array, at: number): number {
  return (bytes[at] << 8) | bytes[at + 1];
}
function u24le(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

export function imageDimensions(bytes: Uint8Array, mimeType: string): ImageDimensions | null {
  if (mimeType === "image/png") {
    // Signature (8) + IHDR length/type (8) + width/height (8).
    if (bytes.length < 24) return null;
    if (String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
    return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (mimeType === "image/jpeg") {
    let at = 2; // skip SOI
    for (let segment = 0; segment < 64 && at + 4 <= bytes.length && at < 262_144; segment += 1) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        at += 2;
        continue;
      }
      const length = u16be(bytes, at + 2);
      if (length < 2 || at + 2 + length > bytes.length) return null;
      // SOF0/SOF1/SOF2 carry frame dimensions.
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (length < 7) return null;
        return { height: u16be(bytes, at + 5), width: u16be(bytes, at + 7) };
      }
      if (marker === 0xda) return null; // SOS before SOF: malformed
      at += 2 + length;
    }
    return null;
  }
  if (mimeType === "image/webp") {
    if (bytes.length < 21) return null;
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8X" && bytes.length >= 30) {
      return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
    }
    if (chunk === "VP8L" && bytes.length >= 25) {
      const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 " && bytes.length >= 30) {
      // Frame tag (3) + start code (3) + scaling/dims (4).
      return {
        width: (bytes[26] | (bytes[27] << 8)) & 0x3fff,
        height: (bytes[28] | (bytes[29] << 8)) & 0x3fff,
      };
    }
    return null;
  }
  return null;
}

export type PhotoHeaderVerdict =
  | { ok: true; dimensions: ImageDimensions }
  | { ok: false; error: string };

/** Validate header dimensions + client claim; call BEFORE charging. */
export function validatePhotoHeader(
  bytes: Uint8Array,
  mimeType: string,
  claimed: ImageDimensions,
): PhotoHeaderVerdict {
  const dimensions = imageDimensions(bytes, mimeType);
  if (!dimensions || dimensions.width < 1 || dimensions.height < 1) {
    return { ok: false, error: "That photo couldn’t be read. Choose a JPG, PNG or WebP image and try again." };
  }
  if (
    dimensions.width > MAX_IMAGE_DIMENSION ||
    dimensions.height > MAX_IMAGE_DIMENSION ||
    dimensions.width * dimensions.height > MAX_IMAGE_PIXELS
  ) {
    return {
      ok: false,
      error: "That photo is too large to process safely. Retake it or choose a smaller image — nothing was charged.",
    };
  }
  // Exact match, or swapped for EXIF-rotated photos whose claim was
  // taken before rotation. Pixel cap above uses ACTUAL dimensions.
  const matches =
    (dimensions.width === claimed.width && dimensions.height === claimed.height) ||
    (dimensions.width === claimed.height && dimensions.height === claimed.width);
  if (!matches) {
    return {
      ok: false,
      error: "That photo’s size didn’t match its file header, so Colosseum refused it. Re-attach the photo and try again — nothing was charged.",
    };
  }
  return { ok: true, dimensions };
}
