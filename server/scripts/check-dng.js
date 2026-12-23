// DNG self-check: preview extraction, upload, visibility moves and deletion.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dng-check-"));
Object.assign(process.env, {
  COOKIE_SECRET: "test", DB_PATH: path.join(dir, "data.db"),
  STORAGE_PUBLIC: path.join(dir, "public"), STORAGE_PRIVATE: path.join(dir, "private"),
});

const { parseDng } = await import("../src/dng.js");
const { processFiles } = await import("../src/routes/upload.js");
const images = await import("../src/images.js");

// Minimal little-endian DNG: one IFD holding a rotated (orientation 6) preview.
function makeDng(jpeg, { dng = true } = {}) {
  const tags = [
    [259, 3, 7], [262, 3, 6], [273, 4, 0], [274, 3, 6], [279, 4, jpeg.length],
    ...(dng ? [[50706, 1, 1]] : []),
  ];
  const data = 8 + 2 + tags.length * 12 + 4;
  const head = Buffer.alloc(data);
  head.write("II");
  head.writeUInt16LE(42, 2);
  head.writeUInt32LE(8, 4);
  head.writeUInt16LE(tags.length, 8);
  tags.forEach(([tag, type, value], i) => {
    const at = 10 + i * 12;
    head.writeUInt16LE(tag, at);
    head.writeUInt16LE(type, at + 2);
    head.writeUInt32LE(1, at + 4);
    head.writeUInt32LE(tag === 273 ? data : value, at + 8);
  });
  return Buffer.concat([head, jpeg]);
}

try {
  const jpeg = await sharp({ create: { width: 900, height: 600, channels: 3, background: "#468" } }).jpeg().toBuffer();
  const file = makeDng(jpeg);
  const options = { uploadedBy: null, visibility: "private", folderId: null };
  const [result] = await processFiles([{ buffer: file, originalname: "a.dng" }], options);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.preview_url, `/i/private/${result.id}/preview`);
  assert.equal(result.thumbnails.length, 2);

  const img = images.getImage(result.id);
  assert.equal(img.mime, "image/x-adobe-dng");
  assert.ok(fs.readFileSync(path.join(dir, "private", img.stored_path)).equals(file), "original untouched");
  const preview = images.previewRecord(img.id);
  assert.deepEqual([preview.width, preview.height], [600, 900], "orientation applied");

  images.setVisibility(img, "public");
  assert.ok(fs.existsSync(path.join(dir, "public", preview.stored_path)), "preview moved");
  assert.ok(!fs.existsSync(path.join(dir, "private", preview.stored_path)));
  images.deleteImage(img.id);
  assert.ok(!fs.existsSync(path.join(dir, "public", preview.stored_path)), "preview deleted");

  const [none] = await processFiles([{ buffer: makeDng(Buffer.from("nope")), originalname: "b.dng" }], options);
  assert.equal(none.ok, false);
  const [tiff] = await processFiles([{ buffer: makeDng(jpeg, { dng: false }), originalname: "c.tif" }], options);
  assert.equal(tiff.ok, false, "plain TIFF still rejected");

  // Truncated and corrupted files must not throw.
  for (let n = 0; n < 120; n++) parseDng(file.subarray(0, n));
  for (let n = 4; n < 90; n++) { const bad = Buffer.from(file); bad[n] ^= 0xff; parseDng(bad); }
  console.log("DNG check passed");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
