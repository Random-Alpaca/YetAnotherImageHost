// DNG support: we don't demosaic raw data. A DNG is a TIFF file that carries a
// ready-made JPEG preview, so we find the largest one and show that.
import sharp from "sharp";

const TAG = {
  compression: 259, photometric: 262, stripOffsets: 273, orientation: 274,
  stripBytes: 279, subIfds: 330, jpegOffset: 513, jpegBytes: 514, dngVersion: 50706,
};
const TYPE_BYTES = { 1: 1, 3: 2, 4: 4, 13: 4 }; // BYTE, SHORT, LONG, IFD
const MAX_IFDS = 32;
const MAX_VALUES = 64;

// Returns { isDng, orientation, previews: Buffer[] } or null if not a TIFF.
// Every offset comes from the uploaded file, so all reads are bounds-checked.
export function parseDng(buf) {
  if (buf.length < 8) return null;
  const order = buf.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") return null;
  const le = order === "II";
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(2) !== 42) return null;

  const queue = [u32(4)];
  const seen = new Set();
  const previews = [];
  let isDng = false;
  let orientation = 1;

  while (queue.length && seen.size < MAX_IFDS) {
    const offset = queue.shift();
    if (offset < 8 || offset + 2 > buf.length || seen.has(offset)) continue;
    const first = seen.size === 0;
    seen.add(offset);
    const count = u16(offset);
    const end = offset + 2 + count * 12;
    if (end + 4 > buf.length) continue;

    const tags = new Map();
    for (let entry = offset + 2; entry < end; entry += 12) {
      const size = TYPE_BYTES[u16(entry + 2)];
      const n = u32(entry + 4);
      if (!size || n < 1 || n > MAX_VALUES) continue;
      const at = n * size <= 4 ? entry + 8 : u32(entry + 8);
      if (at + n * size > buf.length) continue;
      const values = [];
      for (let i = 0; i < n; i++) {
        const p = at + i * size;
        values.push(size === 1 ? buf[p] : size === 2 ? u16(p) : u32(p));
      }
      tags.set(u16(entry), values);
    }

    if (first) {
      isDng = tags.has(TAG.dngVersion);
      orientation = tags.get(TAG.orientation)?.[0] ?? 1;
    }
    queue.push(...(tags.get(TAG.subIfds) || []), u32(end));

    // A preview is a single-strip JPEG (RGB/YCbCr) or a JPEGInterchangeFormat
    // blob. Raw sensor data uses other photometric values and is skipped.
    let start = tags.get(TAG.jpegOffset)?.[0];
    let length = tags.get(TAG.jpegBytes)?.[0];
    const strips = tags.get(TAG.stripOffsets);
    if ([6, 7].includes(tags.get(TAG.compression)?.[0]) && [2, 6].includes(tags.get(TAG.photometric)?.[0]) &&
        strips?.length === 1) {
      start = strips[0];
      length = tags.get(TAG.stripBytes)?.[0];
    }
    if (start && length && start + length <= buf.length && buf[start] === 0xff && buf[start + 1] === 0xd8) {
      previews.push(buf.subarray(start, start + length));
    }
  }
  return { isDng, orientation, previews };
}

const ROTATION = { 3: 180, 6: 90, 8: 270 };

// Largest decodable preview, re-encoded upright as a clean JPEG (no metadata,
// so camera GPS tags don't travel with the preview). Null if there is none.
export async function renderDngPreview({ previews, orientation }, maxPixels) {
  for (const jpeg of [...previews].sort((a, b) => b.length - a.length)) {
    try {
      const options = { limitInputPixels: maxPixels, failOn: "error" };
      const own = (await sharp(jpeg, options).metadata()).orientation;
      let image = sharp(jpeg, options);
      image = own ? image.rotate() : image.rotate(ROTATION[orientation] || 0);
      return await image.jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
    } catch {
      // Unsupported or damaged preview: try the next largest.
    }
  }
  return null;
}
