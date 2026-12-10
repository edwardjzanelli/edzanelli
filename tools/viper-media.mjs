// Media for the Viper listing (edzanelli.com/viper). Outside the served tree: nothing here is built or deployed.
//
//   node tools\viper-media.mjs [--images DIR] [--videos DIR] [--carfax DIR] [--out DIR] [--manifest FILE]
//
// Reads the source folders in place (never writes to them) and writes web-ready copies to --out:
//   photos/<id>.jpg         2000 px long edge, q82          photos/<id>-thumb.jpg   480 px long edge, q75
//   videos/<id>.mp4         H.264 1080p max, CRF 23, AAC    videos/<id>-poster.jpg  the frame at 2 s
//   videos/<id>-thumb.jpg   480 px long edge of the poster  carfax/<clean name>.pdf the Carfax, Info metadata blanked
// Every photo is auto-rotated from its EXIF orientation and then written with NO metadata (no EXIF, no GPS, no XMP);
// every video is written with -map_metadata -1 (no location, no phone model). Both are checked after writing.
//
// Then it writes the page's manifest (src/data/viper-media.json). The first run orders photos, then videos, each by
// capture time (EXIF DateTimeOriginal, video creation_time, else the filename), with empty captions; the first item
// is the page's hero. A re-run keeps the manifest's order and captions as edited by hand: new sources are appended
// at the end, entries whose source is gone (or is listed in "exclude") are dropped. "exclude" holds source file
// names that are never processed; it starts as DEFAULT_EXCLUDE. Output files the manifest no longer uses (a dropped
// or excluded source) are deleted from --out, so they cannot be uploaded.
//
// Safe to re-run: a file whose outputs are all newer than its source is skipped. ffmpeg and ffprobe must be on PATH;
// without them it prints the winget command and stops before doing anything.

import { readdirSync, statSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join, extname, dirname, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const S3_BASE = "https://edzanelli-media.s3.us-west-1.amazonaws.com/viper/";

// Registration.jpg shows the registered owner's name and home street address: never processed, never uploaded.
export const DEFAULT_EXCLUDE = ["Registration.jpg"];

const DEFAULTS = {
  images: "C:\\personal\\Ed\\Viper\\images",
  videos: "C:\\personal\\Ed\\Viper\\videos\\raw",
  carfax: "C:\\personal\\Ed\\Viper\\carfax",
  out: "C:\\personal\\Ed\\Viper\\web",
  manifest: join(dirname(fileURLToPath(import.meta.url)), "..", "src", "data", "viper-media.json"),
};

const PHOTO_EXT = new Set([".jpg", ".jpeg", ".png", ".heic", ".heif"]);
const VIDEO_EXT = new Set([".mp4", ".mov"]);

// Wall-time model, measured on mimma (8 threads): a photo's two sizes take about 1.2 s; libx264 veryfast takes
// about 1.0 s per second of 4K footage scaled to 1080p; a poster and its thumb about 0.6 s.
const PHOTO_SEC = 1.2;
const VIDEO_SEC_PER_SEC = 1.0;
const POSTER_SEC = 0.6;

const FULL_EDGE = 2000, FULL_Q = 82, THUMB_EDGE = 480, THUMB_Q = 75, POSTER_AT = 2;

// ---------------------------------------------------------------- pure helpers (unit-tested)

// A stable id from a source file name: lower case, letters, digits and dashes. "PXL_1.MP.jpg" -> "pxl-1-mp".
export function slugId(fileName) {
  const stem = fileName.slice(0, fileName.length - extname(fileName).length);
  return stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "item";
}

// DateTimeOriginal (tag 0x9003 in the Exif sub-IFD) from the raw EXIF block sharp returns ("Exif\0\0" + TIFF).
// Returns "YYYY-MM-DDTHH:MM:SS" (camera local time) or null.
export function exifDateTimeOriginal(exif) {
  if (!exif || exif.length < 14) return null;
  let t = 0;
  if (exif.toString("latin1", 0, 6) === "Exif\0\0") t = 6;
  const order = exif.toString("latin1", t, t + 2);
  if (order !== "II" && order !== "MM") return null;
  const le = order === "II";
  const u16 = (o) => (le ? exif.readUInt16LE(t + o) : exif.readUInt16BE(t + o));
  const u32 = (o) => (le ? exif.readUInt32LE(t + o) : exif.readUInt32BE(t + o));
  const inRange = (o, n) => o >= 0 && t + o + n <= exif.length;
  const findTag = (ifd, tag) => {
    if (!inRange(ifd, 2)) return null;
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (!inRange(e, 12)) return null;
      if (u16(e) === tag) return e;
    }
    return null;
  };
  const exifPtr = findTag(u32(4), 0x8769);
  if (exifPtr === null) return null;
  const dto = findTag(u32(exifPtr + 8), 0x9003);
  if (dto === null) return null;
  const count = u32(dto + 4);
  const at = count > 4 ? u32(dto + 8) : dto + 8;
  if (!inRange(at, Math.min(count, 19))) return null;
  const s = exif.toString("latin1", t + at, t + at + 19);
  const m = s.match(/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : null;
}

// First-run order: photos, then videos; each by capture time, files without one after those with, then by name.
export function orderForFirstRun(entries) {
  const key = (e) => [e.type === "photo" ? 0 : 1, e.captured ? 0 : 1, e.captured || "", e.source];
  return [...entries].sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
    return 0;
  });
}

// The manifest entry for a scanned source (its derived fields: paths, size, duration).
export function itemFor(e) {
  return {
    id: e.id,
    source: e.source,
    type: e.type,
    caption: "",
    full: e.full,
    thumb: e.thumb,
    poster: e.poster ?? null,
    width: e.width,
    height: e.height,
    duration: e.duration ?? null,
  };
}

// The manifest after a run. `existing` is the manifest on disk (or null); `scanned` is every source processed this
// run. Existing entries keep their place and caption, and take this run's derived fields; entries whose source is
// gone or excluded are dropped; new sources are appended at the end in first-run order.
export function mergeManifest(existing, scanned, { base = S3_BASE, carfax = null, exclude = DEFAULT_EXCLUDE } = {}) {
  const bySource = new Map(scanned.map((e) => [e.source, e]));
  const excluded = new Set(existing?.exclude ?? exclude);
  const items = [];
  const kept = new Set();
  for (const old of existing?.items ?? []) {
    const e = bySource.get(old.source);
    if (!e || excluded.has(old.source) || kept.has(old.source)) continue;
    kept.add(old.source);
    items.push({ ...itemFor(e), caption: typeof old.caption === "string" ? old.caption : "" });
  }
  const fresh = orderForFirstRun(scanned.filter((e) => !kept.has(e.source) && !excluded.has(e.source)));
  items.push(...fresh.map(itemFor));
  return {
    base,
    carfax: carfax ?? existing?.carfax ?? null,
    exclude: [...excluded],
    items,
  };
}

// Outputs are fresh when every one exists and is newer than the source.
// The output files ("photos/x.jpg", ...) the manifest does not use: left over from a source that was dropped or
// excluded, or from an interrupted write. main() deletes them so they can never be uploaded.
export function staleOutputs(manifest, outputs) {
  const used = new Set([manifest.carfax, ...manifest.items.flatMap((i) => [i.full, i.thumb, i.poster])].filter(Boolean));
  return outputs.filter((p) => !used.has(p));
}

export function isFresh(sourceMtimeMs, outputMtimesMs) {
  return outputMtimesMs.length > 0 && outputMtimesMs.every((m) => m !== null && m > sourceMtimeMs);
}

// "CARFAX Vehicle History Report for this 1994 DODGE VIPER RT_10_ 1B3BR65E7RV101768.pdf" -> "carfax-1B3BR65E7RV101768.pdf"
export function cleanCarfaxName(fileName) {
  const vin = fileName.toUpperCase().match(/\b[A-HJ-NPR-Z0-9]{17}\b/);
  return vin ? `carfax-${vin[0]}.pdf` : `carfax-${slugId(fileName)}.pdf`;
}

// Blank the values of the PDF's document-information keys in place, byte for byte, so every xref offset stays
// valid: (Skia/PDF m149) becomes (              ). Returns the keys blanked. Literal and hex strings both.
const INFO_KEYS = ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"];
export function blankPdfInfo(buf) {
  const s = buf.toString("latin1");
  const blanked = [];
  const re = new RegExp(`/(${INFO_KEYS.join("|")})\\s*([(<])`, "g");
  let m;
  while ((m = re.exec(s))) {
    const open = m.index + m[0].length - 1;
    let end = -1;
    if (m[2] === "<") {
      if (s[open + 1] === "<") continue; // a dictionary, not a hex string
      end = s.indexOf(">", open);
      if (end < 0) continue;
      for (let i = open + 1; i < end; i++) buf[i] = 0x30; // "0"
    } else {
      let depth = 0;
      for (let i = open; i < s.length; i++) {
        const c = s[i];
        if (c === "\\") { i++; continue; }
        if (c === "(") depth++;
        else if (c === ")" && --depth === 0) { end = i; break; }
      }
      if (end < 0) continue;
      for (let i = open + 1; i < end; i++) buf[i] = 0x20;
    }
    if (!blanked.includes(m[1])) blanked.push(m[1]);
    re.lastIndex = end + 1;
  }
  return blanked;
}

export function estimateSeconds({ photos = 0, videoSeconds = 0, videos = 0 }) {
  return photos * PHOTO_SEC + videoSeconds * VIDEO_SEC_PER_SEC + videos * POSTER_SEC;
}

export function clock(sec) {
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, "");
    if (!(k in DEFAULTS) || !argv[i].startsWith("--")) throw new Error(`unknown argument ${argv[i]}`);
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`);
    opts[k] = argv[++i];
  }
  return opts;
}

// ---------------------------------------------------------------- the run

function hasTool(name) {
  const r = spawnSync(name, ["-version"], { stdio: "ignore", windowsHide: true });
  return !r.error && r.status === 0;
}

function probe(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`ffprobe failed on ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

function ffmpeg(args) {
  return new Promise((ok, fail) => {
    const p = spawn("ffmpeg", ["-hide_banner", "-v", "error", "-y", ...args], { windowsHide: true });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg exited ${code}: ${err.trim()}`))));
  });
}

const mtime = (p) => (existsSync(p) ? statSync(p).mtimeMs : null);
const listDir = (dir, exts) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => exts.has(extname(f).toLowerCase()) && statSync(join(dir, f)).isFile()).sort() : [];

async function writeJpeg(sharp, pipeline, file, quality) {
  const tmp = file + ".part";
  await pipeline.jpeg({ quality, mozjpeg: true }).toFile(tmp);
  const meta = await sharp(tmp).metadata();
  if (meta.exif || meta.xmp || meta.iptc) { rmSync(tmp, { force: true }); throw new Error(`${file}: metadata survived`); }
  renameSync(tmp, file);
  return meta;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // Before any work: the video tools.
  if (!hasTool("ffmpeg") || !hasTool("ffprobe")) {
    console.error("ffmpeg/ffprobe not found on PATH. Install it, open a new console, and run this again:");
    console.error("  winget install --id Gyan.FFmpeg -e");
    process.exit(2);
  }
  // A mistyped folder would look like every file was removed, and their outputs would be deleted: stop instead.
  for (const k of ["images", "videos", "carfax"]) {
    if (!existsSync(opts[k])) { console.error(`--${k} folder not found: ${opts[k]}`); process.exit(2); }
  }
  const { default: sharp } = await import("sharp");

  const existing = existsSync(opts.manifest) ? JSON.parse(readFileSync(opts.manifest, "utf8")) : null;
  const exclude = new Set(existing?.exclude ?? DEFAULT_EXCLUDE);

  const photoFiles = listDir(opts.images, PHOTO_EXT).filter((f) => !exclude.has(f));
  const videoFiles = listDir(opts.videos, VIDEO_EXT).filter((f) => !exclude.has(f));
  const carfaxFiles = listDir(opts.carfax, new Set([".pdf"]));

  for (const d of ["photos", "videos", "carfax"]) mkdirSync(join(opts.out, d), { recursive: true });

  // Plan: which files have work to do, and the estimate from real durations.
  const plan = [];
  for (const f of photoFiles) {
    const id = slugId(f), src = join(opts.images, f);
    const full = `photos/${id}.jpg`, thumb = `photos/${id}-thumb.jpg`;
    const fresh = isFresh(statSync(src).mtimeMs, [full, thumb].map((p) => mtime(join(opts.out, p))));
    plan.push({ type: "photo", source: f, src, id, full, thumb, fresh });
  }
  for (const f of videoFiles) {
    const id = slugId(f), src = join(opts.videos, f);
    const full = `videos/${id}.mp4`, poster = `videos/${id}-poster.jpg`, thumb = `videos/${id}-thumb.jpg`;
    const info = probe(src);
    const fresh = isFresh(statSync(src).mtimeMs, [full, poster, thumb].map((p) => mtime(join(opts.out, p))));
    plan.push({ type: "video", source: f, src, id, full, poster, thumb, fresh,
                srcDuration: Number(info.format.duration) || 0, captured: info.format.tags?.creation_time || null });
  }
  const todo = plan.filter((p) => !p.fresh);
  const est = estimateSeconds({
    photos: todo.filter((p) => p.type === "photo").length,
    videos: todo.filter((p) => p.type === "video").length,
    videoSeconds: todo.filter((p) => p.type === "video").reduce((s, p) => s + p.srcDuration, 0),
  });
  const videoSec = plan.filter((p) => p.type === "video").reduce((s, p) => s + p.srcDuration, 0);
  console.log(`photos: ${photoFiles.length}   videos: ${videoFiles.length} (${videoSec.toFixed(1)} s of footage)   carfax: ${carfaxFiles.length}`);
  if (exclude.size) console.log(`excluded (never processed): ${[...exclude].join(", ")}`);
  console.log(`to do: ${todo.length} of ${plan.length} (${plan.length - todo.length} up to date)   estimated wall time: ${clock(est)}`);
  console.log(`out: ${opts.out}`);

  const t0 = Date.now();
  const scanned = [];
  const skippedHeic = [];
  let n = 0;
  for (const p of plan) {
    n++;
    const t1 = Date.now();
    let note = "up to date";
    try {
      if (p.type === "photo") {
        const meta = await sharp(p.src).metadata();
        p.captured = exifDateTimeOriginal(meta.exif);
        if (!p.fresh) {
          const base = () => {
            let s = sharp(p.src).rotate();
            if (meta.hasAlpha) s = s.flatten({ background: "#ffffff" });
            return s;
          };
          await writeJpeg(sharp, base().resize(FULL_EDGE, FULL_EDGE, { fit: "inside", withoutEnlargement: true }), join(opts.out, p.full), FULL_Q);
          await writeJpeg(sharp, base().resize(THUMB_EDGE, THUMB_EDGE, { fit: "inside", withoutEnlargement: true }), join(opts.out, p.thumb), THUMB_Q);
          note = "done";
        }
        const out = await sharp(join(opts.out, p.full)).metadata();
        Object.assign(p, { width: out.width, height: out.height });
      } else {
        const fullPath = join(opts.out, p.full), posterPath = join(opts.out, p.poster);
        if (!p.fresh) {
          const tmp = fullPath.replace(/\.mp4$/, ".part.mp4");
          await ffmpeg(["-i", p.src, "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
            "-vf", "scale='min(iw,if(gte(iw,ih),1920,1080))':-2,format=yuv420p",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "160k",
            "-movflags", "+faststart", tmp]);
          const tags = { ...probe(tmp).format.tags };
          delete tags.major_brand; delete tags.minor_version; delete tags.compatible_brands; delete tags.encoder;
          if (Object.keys(tags).length) { rmSync(tmp, { force: true }); throw new Error(`metadata survived: ${Object.keys(tags).join(", ")}`); }
          renameSync(tmp, fullPath);
          const at = Math.min(POSTER_AT, Math.max(0, p.srcDuration / 2));
          const ptmp = posterPath.replace(/\.jpg$/, ".part.png");
          await ffmpeg(["-ss", String(at), "-i", fullPath, "-frames:v", "1", "-map_metadata", "-1", ptmp]);
          await writeJpeg(sharp, sharp(ptmp), posterPath, FULL_Q);
          await writeJpeg(sharp, sharp(ptmp).resize(THUMB_EDGE, THUMB_EDGE, { fit: "inside" }), join(opts.out, p.thumb), THUMB_Q);
          rmSync(ptmp, { force: true });
          note = "done";
        }
        const info = probe(fullPath);
        const v = info.streams.find((s) => s.codec_type === "video");
        Object.assign(p, { width: v.width, height: v.height, duration: Math.round(Number(info.format.duration) * 10) / 10 });
      }
      scanned.push(p);
    } catch (err) {
      if (/\.hei[cf]$/i.test(p.source)) { skippedHeic.push(p.source); note = "skipped (this sharp build cannot read HEIC)"; }
      else throw err;
    }
    const took = ((Date.now() - t1) / 1000).toFixed(1);
    console.log(`[${String(n).padStart(String(plan.length).length)}/${plan.length}] ${p.source}  ${p.type}  ${note}  ${took} s  (elapsed ${clock((Date.now() - t0) / 1000)})`);
  }

  // Carfax: the first PDF in the folder, under a clean name, its Info strings blanked.
  let carfax = null;
  if (carfaxFiles.length) {
    const f = carfaxFiles[0], src = join(opts.carfax, f);
    const name = cleanCarfaxName(f);
    const dest = join(opts.out, "carfax", name);
    carfax = `carfax/${name}`;
    if (isFresh(statSync(src).mtimeMs, [mtime(dest)])) {
      console.log(`carfax: ${f} -> ${carfax}  up to date`);
    } else {
      const buf = readFileSync(src);
      const blanked = blankPdfInfo(buf);
      const xmp = buf.includes("<x:xmpmeta") ? "  (an XMP stream is present and was left as is)" : "";
      writeFileSync(dest + ".part", buf);
      renameSync(dest + ".part", dest);
      console.log(`carfax: ${f} -> ${carfax}  metadata blanked: ${blanked.join(", ") || "none found"}${xmp}`);
    }
    if (carfaxFiles.length > 1) console.log(`carfax: ${carfaxFiles.length - 1} more PDF(s) in the folder ignored`);
  }

  const manifest = mergeManifest(existing, scanned, { base: S3_BASE, carfax, exclude: [...exclude] });
  mkdirSync(dirname(opts.manifest), { recursive: true });
  writeFileSync(opts.manifest, JSON.stringify(manifest, null, 2) + "\n");

  // Files in the output folder the manifest does not use (a dropped or excluded source): deleted.
  const outputs = ["photos", "videos", "carfax"].flatMap((d) => readdirSync(join(opts.out, d)).map((f) => `${d}/${f}`));
  const stale = staleOutputs(manifest, outputs);
  for (const p of stale) rmSync(join(opts.out, p), { force: true, recursive: true });

  const hero = manifest.items[0];
  console.log(`manifest: ${opts.manifest}  ${manifest.items.length} items (${manifest.items.filter((i) => i.type === "photo").length} photos, ${manifest.items.filter((i) => i.type === "video").length} videos)  hero: ${hero ? hero.source : "none"}`);
  if (skippedHeic.length) console.log(`HEIC skipped: ${skippedHeic.join(", ")} (convert to JPEG and run again)`);
  if (stale.length) console.log(`deleted from ${opts.out} (not in the manifest): ${stale.join(", ")}`);
  console.log(`wall time: ${clock((Date.now() - t0) / 1000)} (estimated ${clock(est)})`);
}

// Run only when invoked as a script (the tests import the helpers above). Windows paths compare case-blind.
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}
