// POST /api/upload  (auth required, multipart/form-data)
// Fields: file (one OR many images), visibility=public|private (default private)
//         folder_id (optional) OR folder_name (optional; creates folder if missing)
//
// Bulk-capable: send any number of `file` parts. Each is validated and stored
// independently, so one bad file doesn't sink the batch — the response carries
// a per-file result list. Always 201 unless the request itself is malformed
// (no files at all).
//
// HEIC/HEIF files are automatically converted to JPEG before storage.
// DNG originals are kept as-is, with a JPEG preview stored beside them.
import { Router } from "express";
import multer from "multer";
import convert from "heic-convert";
import { requireAuth } from "../auth.js";
import { config } from "../config.js";
import { sniffImage, storeImage, getImage, publicUrlFor, ensureThumbnails, thumbnailsFor, storePreview, previewUrlFor, deleteImage } from "../images.js";
import { parseDng, renderDngPreview } from "../dng.js";
import { getOrCreateByName, getFolder, canAccessFolder } from "../folders.js";

const router = Router();

// HEIC/HEIF detection: ISOBMFF container with ftyp box at offset 4.
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1", "hevm", "hevs"]);
function isHeic(buf) {
  if (buf.length < 12) return false;
  if (buf.toString("ascii", 4, 8) !== "ftyp") return false;
  return HEIC_BRANDS.has(buf.toString("ascii", 8, 12));
}

// Buffer in memory so we can sniff magic bytes before committing to disk.
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Math.max(config.maxUploadBytes, config.maxDngBytes), files: config.maxUploadFiles },
});

// Validate, convert, and store a batch. Never throws for a single bad file —
// returns one result per input file so a batch degrades instead of failing.
// Shared with the public-album upload route.
export async function processFiles(files, { uploadedBy, visibility, folderId }) {
  return Promise.all(files.map(async (file) => {
    let { buffer, originalname } = file;

    // Convert HEIC/HEIF to JPEG transparently before any other processing.
    if (isHeic(buffer)) {
      try {
        buffer = Buffer.from(await convert({ buffer, format: "JPEG", quality: 0.92 }));
        originalname = originalname.replace(/\.hei[cf]$/i, ".jpg");
      } catch {
        return { name: file.originalname, ok: false, error: "HEIC conversion failed" };
      }
    }

    const dng = parseDng(buffer);
    const isDng = !!dng?.isDng;
    if (buffer.length > (isDng ? config.maxDngBytes : config.maxUploadBytes)) {
      return { name: file.originalname, ok: false, error: "File too large" };
    }
    let preview = null;
    if (isDng) {
      preview = await renderDngPreview(dng, config.thumbnailMaxPixels);
      if (!preview) return { name: file.originalname, ok: false, error: "this DNG has no usable JPEG preview" };
    }

    const sniffed = isDng ? { mime: "image/x-adobe-dng", ext: "dng" } : sniffImage(buffer);
    if (!sniffed) {
      return { name: file.originalname, ok: false, error: "unsupported or invalid image (jpeg/png/gif/webp/heic/dng only)" };
    }

    const img = storeImage({
      buffer,
      uploadedBy,
      visibility,
      originalName: originalname,
      mime: sniffed.mime,
      ext: sniffed.ext,
      folderId,
    });
    if (preview) {
      try {
        storePreview(img, preview);
      } catch (err) {
        deleteImage(img.id);
        console.warn(`Preview write failed for ${img.id}: ${err.message}`);
        return { name: file.originalname, ok: false, error: "could not save the preview" };
      }
    }
    try {
      await ensureThumbnails(img.id);
    } catch (err) {
      // Preserve the original even when the decoder rejects a preview (for
      // example, a huge image exceeding the bounded pixel budget).
      console.warn(`Thumbnail generation failed for ${img.id}: ${err.message}`);
    }
    // The image is already listed while previews are generated. Another request
    // may move or delete it before this upload completes.
    const current = getImage(img.id);
    if (!current) {
      return { name: file.originalname, ok: false, error: "image was deleted during upload" };
    }
    return { name: file.originalname, ok: true, id: current.id, visibility: current.visibility, url: publicUrlFor(current), preview_url: previewUrlFor(current), folder_id: current.folder_id, thumbnails: thumbnailsFor(current) };
  }));
}

router.post("/upload", requireAuth, upload.array("file", config.maxUploadFiles), async (req, res, next) => {
  try {
    const files = req.files || [];
    if (files.length === 0) return res.status(400).json({ error: "at least one file is required" });

    const visibility = req.body.visibility === "public" ? "public" : "private";

    // Resolve folder_id for the batch.
    let folderId = req.body.folder_id || null;
    if (!folderId && req.body.folder_name) {
      try {
        folderId = getOrCreateByName(req.body.folder_name, req.cred.id, req.body.parent_id || null).id;
      } catch (err) {
        return res.status(err.code === "DUPLICATE_NAME" ? 409 : 400).json({ error: err.message });
      }
    } else if (folderId) {
      const folder = getFolder(folderId);
      if (!folder) return res.status(400).json({ error: "folder_id not found" });
      if (!canAccessFolder(req.cred, folder)) return res.status(403).json({ error: "forbidden" });
    }

    const results = await processFiles(files, { uploadedBy: req.cred.id, visibility, folderId });
    res.status(201).json({ results });
  } catch (err) {
    next(err);
  }
});

// Multer errors (e.g. file too large) -> clean JSON.
router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const code = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(code).json({ error: err.message });
  }
  next(err);
});

export default router;
