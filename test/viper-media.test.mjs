// tools/viper-media.mjs: the manifest logic (first-run order, re-run caption and order preservation, exclusion),
// the EXIF date reader, freshness and the Carfax helpers. Pure functions only: no ffmpeg, no sharp, no files.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  slugId, exifDateTimeOriginal, orderForFirstRun, mergeManifest, isFresh, cleanCarfaxName, blankPdfInfo,
  estimateSeconds, clock, parseArgs, staleOutputs, S3_BASE, DEFAULT_EXCLUDE,
} from "../tools/viper-media.mjs";

const photo = (source, captured, extra = {}) => ({
  type: "photo", source, id: slugId(source), captured, full: `photos/${slugId(source)}.jpg`,
  thumb: `photos/${slugId(source)}-thumb.jpg`, width: 2000, height: 1500, ...extra,
});
const video = (source, captured, extra = {}) => ({
  type: "video", source, id: slugId(source), captured, full: `videos/${slugId(source)}.mp4`,
  poster: `videos/${slugId(source)}-poster.jpg`, thumb: `videos/${slugId(source)}-thumb.jpg`,
  width: 1080, height: 1920, duration: 7.4, ...extra,
});
const sources = (m) => m.items.map((i) => i.source);

test("slugId: lower case, dashes, the motion-photo suffix kept", () => {
  assert.equal(slugId("PXL_20250830_001633165.MP.jpg"), "pxl-20250830-001633165-mp");
  assert.equal(slugId("PXL_20260718_200941924.LONG_EXPOSURE-01.COVER.jpg"), "pxl-20260718-200941924-long-exposure-01-cover");
  assert.equal(slugId("Smog Certification.JPG"), "smog-certification");
});

test("first run: photos before videos, each by capture time, then files without one by name", () => {
  const scanned = [
    video("b.mp4", "2026-03-18T19:20:00Z"),
    photo("z.jpg", null),
    photo("late.jpg", "2026-07-18T20:00:00"),
    video("a.mp4", "2026-03-18T19:15:00Z"),
    photo("early.jpg", "2025-08-30T00:16:05"),
    photo("a-no-date.jpg", null),
  ];
  const m = mergeManifest(null, scanned);
  assert.deepEqual(sources(m), ["early.jpg", "late.jpg", "a-no-date.jpg", "z.jpg", "a.mp4", "b.mp4"]);
  assert.ok(m.items.every((i) => i.caption === ""), "captions start empty");
  assert.equal(m.base, S3_BASE);
  assert.deepEqual(m.exclude, DEFAULT_EXCLUDE);
});

test("first run: the manifest item carries exactly the page's fields", () => {
  const m = mergeManifest(null, [photo("p.jpg", null), video("v.mp4", null)]);
  assert.deepEqual(Object.keys(m.items[0]), ["id", "source", "type", "caption", "full", "thumb", "poster", "width", "height", "duration"]);
  assert.equal(m.items[0].poster, null);
  assert.equal(m.items[0].duration, null);
  assert.equal(m.items[1].poster, "videos/v-poster.jpg");
  assert.equal(m.items[1].duration, 7.4);
});

test("re-run: hand order and captions are kept, new files appended in first-run order", () => {
  const first = mergeManifest(null, [photo("a.jpg", "2025-01-01T00:00:00"), photo("b.jpg", "2025-01-02T00:00:00"), video("v.mp4", "2026-01-01T00:00:00Z")]);
  // Ed moves the video to the front and captions two items.
  const edited = structuredClone(first);
  edited.items = [edited.items[2], edited.items[1], edited.items[0]];
  edited.items[0].caption = "Cold start";
  edited.items[2].caption = "Driver's side";
  const again = mergeManifest(edited, [
    photo("a.jpg", "2025-01-01T00:00:00"), photo("b.jpg", "2025-01-02T00:00:00"), video("v.mp4", "2026-01-01T00:00:00Z"),
    video("new2.mp4", "2026-05-01T00:00:00Z"), photo("new1.jpg", "2026-09-01T00:00:00"),
  ]);
  assert.deepEqual(sources(again), ["v.mp4", "b.jpg", "a.jpg", "new1.jpg", "new2.mp4"]);
  assert.equal(again.items[0].caption, "Cold start");
  assert.equal(again.items[1].caption, "");
  assert.equal(again.items[2].caption, "Driver's side");
  assert.equal(again.items[3].caption, "");
});

test("re-run: an entry whose source is gone is dropped; the others keep order and captions", () => {
  const m = mergeManifest(null, [photo("a.jpg", null), photo("b.jpg", null), photo("c.jpg", null)]);
  m.items[2].caption = "Engine bay";
  const again = mergeManifest(m, [photo("a.jpg", null), photo("c.jpg", null)]);
  assert.deepEqual(sources(again), ["a.jpg", "c.jpg"]);
  assert.equal(again.items[1].caption, "Engine bay");
});

test("re-run: derived fields follow the new output, the caption never does", () => {
  const m = mergeManifest(null, [photo("a.jpg", null)]);
  m.items[0].caption = "Keep me";
  m.items[0].width = 1;
  const again = mergeManifest(m, [photo("a.jpg", null, { width: 1999, height: 1333 })]);
  assert.equal(again.items[0].caption, "Keep me");
  assert.equal(again.items[0].width, 1999);
  assert.equal(again.items[0].height, 1333);
});

test("re-run: an identical scan returns the manifest unchanged", () => {
  const scan = [photo("a.jpg", "2025-01-01T00:00:00"), video("v.mp4", null)];
  const m = mergeManifest(null, scan, { carfax: "carfax/carfax-X.pdf" });
  m.items[1].caption = "Walkaround";
  assert.deepEqual(mergeManifest(structuredClone(m), scan, { carfax: "carfax/carfax-X.pdf" }), m);
});

test("exclude: listed sources never enter, and adding one later drops it; the list is kept", () => {
  const m = mergeManifest(null, [photo("Registration.jpg", null), photo("a.jpg", null)]);
  assert.deepEqual(sources(m), ["a.jpg"]);
  m.exclude.push("a.jpg");
  const again = mergeManifest(m, [photo("Registration.jpg", null), photo("a.jpg", null), photo("b.jpg", null)]);
  assert.deepEqual(sources(again), ["b.jpg"]);
  assert.deepEqual(again.exclude, ["Registration.jpg", "a.jpg"]);
});

test("re-run: a hand-duplicated entry is kept once; a missing caption becomes empty", () => {
  const m = mergeManifest(null, [photo("a.jpg", null), photo("b.jpg", null)]);
  m.items.push(structuredClone(m.items[0]));
  delete m.items[1].caption;
  const again = mergeManifest(m, [photo("a.jpg", null), photo("b.jpg", null)]);
  assert.deepEqual(sources(again), ["a.jpg", "b.jpg"]);
  assert.equal(again.items[1].caption, "");
});

test("staleOutputs: an excluded or dropped source's outputs are stale; used ones and the Carfax are not", () => {
  const m = mergeManifest(null, [photo("a.jpg", null), photo("Smog.jpg", null), video("v.mp4", null), photo("gone.jpg", null)],
    { carfax: "carfax/carfax-X.pdf" });
  m.exclude.push("Smog.jpg");
  const again = mergeManifest(m, [photo("a.jpg", null), photo("Smog.jpg", null), video("v.mp4", null)], { carfax: "carfax/carfax-X.pdf" });
  const outputs = [
    "photos/a.jpg", "photos/a-thumb.jpg", "photos/smog.jpg", "photos/smog-thumb.jpg", "photos/gone.jpg", "photos/gone-thumb.jpg",
    "videos/v.mp4", "videos/v-poster.jpg", "videos/v-thumb.jpg", "videos/v.part.mp4",
    "carfax/carfax-X.pdf", "carfax/carfax-old.pdf",
  ];
  assert.deepEqual(staleOutputs(again, outputs), [
    "photos/smog.jpg", "photos/smog-thumb.jpg", "photos/gone.jpg", "photos/gone-thumb.jpg", "videos/v.part.mp4", "carfax/carfax-old.pdf",
  ]);
  assert.deepEqual(staleOutputs(again, ["photos/a.jpg", "videos/v.mp4"]), [], "nothing used is ever stale");
});

test("carfax path: kept from the manifest when this run has none", () => {
  const m = mergeManifest(null, [photo("a.jpg", null)], { carfax: "carfax/carfax-1.pdf" });
  assert.equal(mergeManifest(m, [photo("a.jpg", null)]).carfax, "carfax/carfax-1.pdf");
});

// A TIFF/EXIF block: IFD0 with one entry (ExifIFD pointer), the Exif IFD with DateTimeOriginal.
function exifBlock(le, date) {
  const b = Buffer.alloc(6 + 8 + 18 + 18 + 20);
  b.write("Exif\0\0", 0, "latin1");
  const t = 6;
  const w16 = (o, v) => (le ? b.writeUInt16LE(v, t + o) : b.writeUInt16BE(v, t + o));
  const w32 = (o, v) => (le ? b.writeUInt32LE(v, t + o) : b.writeUInt32BE(v, t + o));
  b.write(le ? "II" : "MM", t, "latin1");
  w16(2, 42); w32(4, 8);
  w16(8, 1); w16(10, 0x8769); w16(12, 4); w32(14, 1); w32(18, 26); w32(22, 0);
  w16(26, 1); w16(28, 0x9003); w16(30, 2); w32(32, 20); w32(36, 44); w32(40, 0);
  b.write(date + "\0", t + 44, "latin1");
  return b;
}

test("exifDateTimeOriginal: both byte orders; junk and absence give null", () => {
  assert.equal(exifDateTimeOriginal(exifBlock(true, "2025:08:30 00:16:05")), "2025-08-30T00:16:05");
  assert.equal(exifDateTimeOriginal(exifBlock(false, "2026:07:17 23:21:45")), "2026-07-17T23:21:45");
  assert.equal(exifDateTimeOriginal(undefined), null);
  assert.equal(exifDateTimeOriginal(Buffer.from("Exif\0\0XXjunkjunkjunk")), null);
  assert.equal(exifDateTimeOriginal(exifBlock(true, "not a date at all!!")), null);
});

test("isFresh: every output present and newer than the source", () => {
  assert.equal(isFresh(100, [200, 300]), true);
  assert.equal(isFresh(100, [200, 50]), false);
  assert.equal(isFresh(100, [200, null]), false);
  assert.equal(isFresh(100, []), false);
});

test("cleanCarfaxName: the VIN, else a slug", () => {
  assert.equal(cleanCarfaxName("CARFAX Vehicle History Report for this 1994 DODGE VIPER RT_10_ 1B3BR65E7RV101768.pdf"), "carfax-1B3BR65E7RV101768.pdf");
  assert.equal(cleanCarfaxName("My Report.pdf"), "carfax-my-report.pdf");
});

test("blankPdfInfo: values blanked byte for byte (offsets intact), escaped parens and hex strings handled", () => {
  const src = "1 0 obj\n<</Title (VIN 1B3)\n/Creator (Mozilla/5.0 \\(Windows\\) x)\n/Producer <536B6961>\n/CreationDate (D:2026)\n/Pages 2 0 R>>\nendobj\n";
  const buf = Buffer.from(src, "latin1");
  const keys = blankPdfInfo(buf);
  const out = buf.toString("latin1");
  assert.equal(out.length, src.length);
  assert.deepEqual(keys, ["Title", "Creator", "Producer", "CreationDate"]);
  assert.ok(!/VIN|Mozilla|Windows|D:2026/.test(out));
  assert.ok(out.includes("/Producer <00000000>"));
  assert.ok(out.includes("/Pages 2 0 R>>"), "what follows is untouched");
});

test("estimate and clock", () => {
  assert.equal(estimateSeconds({ photos: 10, videos: 2, videoSeconds: 30 }), 10 * 1.2 + 30 + 2 * 0.6);
  assert.equal(clock(329), "5:29");
  assert.equal(clock(7.4), "0:07");
});

test("parseArgs: the defaults are Ed's folders; flags override; unknown flags refused", () => {
  const d = parseArgs([]);
  assert.equal(d.images, "C:\\personal\\Ed\\Viper\\images");
  assert.equal(d.videos, "C:\\personal\\Ed\\Viper\\videos\\raw");
  assert.equal(d.carfax, "C:\\personal\\Ed\\Viper\\carfax");
  assert.equal(d.out, "C:\\personal\\Ed\\Viper\\web");
  assert.equal(parseArgs(["--out", "D:\\x"]).out, "D:\\x");
  assert.throws(() => parseArgs(["--bogus", "1"]), /unknown argument/);
  assert.throws(() => parseArgs(["--out"]), /needs a value/);
});
