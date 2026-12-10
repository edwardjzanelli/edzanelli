/* The Voice lab's engine, on a voice synthesized here (no audio files in the repository), measured by the same
   metric code the page uses: measureVoice from voice-health-browser.js and the analysis pieces from
   voice-lab-analysis.js, both built into a temporary folder from vendor/seniorminder by the same build functions
   npm run build:voice uses (so the test needs build:voice's esbuild installed, as the build does).

     (a) every slider at "as recorded": the resynthesis reproduces the source's readings;
     (b) each slider at its top stop moves its own reading the stated way, by the stated amount;
     (c) a 60 s recording renders inside the page's bound;
     (d) the reading fixture (test/fixtures/voice-live, a 20 s reading), played once (READ_SECONDS, the read the page
         asks for) by Chromium's fake microphone (Playwright) and recorded through the page's capture
         (voice-lab-capture.js) into the page's word counter (voice-lab-words.js) with the page's Whisper workers, one
         chunk at a time; then Stop, with module workers, on this machine, in the page's order: Whisper paused, the
         recording measured and every tuned slider's Hear-it step answered on the whole recording
         (voice-lab-prepare.js), then Whisper resumed for the word count (at the earlier of every Hear-it step in and
         READY_BOUND_MS after Stop), then every other step. As the sliders show (the recording measured and
         analyzed), a visitor reaches a step not tuned yet (REACH_KEY step REACH_STOP), as moving the slider there
         does. The recording is as long as the reading (within RECORDED_SLACK_S), every Hear-it step is in within
         READY_BOUND_MS of Stop, no Whisper call starts before then, the reached step's measured number within
         REACH_BOUND_MS of the reach, the word count within WORDS_BOUND_MS of Stop and every step within
         EVERY_STEP_BOUND_MS; each time is printed, from Stop, on its own line. Then, in Node, on that recording,
         every tuned slider's example step, rendered with the page's answers and measured as the page measures it,
         lands within one displayed step of its target as the lab page shows it (the Hear-it rule, HEAR_SHOWN at
         SHOWN_DIGITS); each tuned slider's top stop is its last measurable step (that slider alone, its render loses
         no reading the recording has; the next step does, or does not reach its target); and loudness variation,
         shown to 0.01 dB, rises at every step up to its top and lands within tolerance there. It runs first, before the
         rest of the file keeps a core busy. Whisper's runtime and model come from jsDelivr and Hugging Face: the
         first run needs the network and downloads about 90 MB into a Chromium profile kept in the system temp folder
         (voice-lab-test-whisper), which later runs reuse; the reading starts once Whisper has loaded, as for a
         visitor who has the model already.
     (g) the quality gate (gateChecks) names the right reason: a short read is told it is short, whatever else it
         fails, and REAL_MIC (the failing check's values from a real microphone, as numbers: no audio in the
         repository) passes; a second peak in one cycle of every six is not marked as a cycle, and the read passes.

   "Within tolerance" is SeniorMinder's own: the tolerance each reading's reliability floor was derived at
   (vendor/seniorminder/packages/voice/src/ReliabilityFloors.js, FLOORS), the spread inside which two measurements
   of the same voice count as the same reading. Run with: node --test test/voice-lab.test.mjs */

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFile, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as E from "../src/js/voice-lab-engine.js";

const SITE = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(path.join(os.tmpdir(), "voice-lab-test-"));
writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }\n');
// Nothing in this file keeps a file of the folder open (round 12: Node imported voice-logic.js from here and never
// let it go, so Windows could not finish removing the folder): a folder that cannot be removed fails the run.
after(() => rmSync(dir, { recursive: true, force: true }));
const { buildVoiceBrowser } = await import(pathToFileURL(path.join(SITE, "vendor", "seniorminder", "scripts", "build-voice-browser.mjs")).href);
const { buildVoiceLab } = await import(pathToFileURL(path.join(SITE, "scripts", "build-voice-lab.mjs")).href);
// The folder is laid out as website/js is: the lab's modules, and the bundles under vendor/.
mkdirSync(path.join(dir, "vendor"));
await buildVoiceBrowser({ out: path.join(dir, "vendor", "voice-health-browser.js") });
await buildVoiceLab({ out: path.join(dir, "vendor", "voice-lab-analysis.js") });
for (const name of ["voice-lab-capture.js", "voice-lab-engine.js", "voice-lab-prepare.js", "voice-lab-worker.js", "voice-lab-words.js", "voice-logic.js", "voice-site-floors.js", "voice-whisper-worker.js"]) copyFileSync(path.join(SITE, "src", "js", name), path.join(dir, name));
const { measureVoice: measureVoiceVendored } = await import(pathToFileURL(path.join(dir, "vendor", "voice-health-browser.js")).href);
// As the pages measure: SeniorMinder's measurement with the site's own jitter and shimmer floors on top.
const { SITE_FLOORS, withSiteFloors, withSiteMeasure } = await import(pathToFileURL(path.join(dir, "voice-site-floors.js")).href);
const measureVoice = withSiteMeasure(measureVoiceVendored);
const lab = await import(pathToFileURL(path.join(dir, "vendor", "voice-lab-analysis.js")).href);
const tools = { ...lab, measureVoice };
const { wordsIn } = lab;

const READING = path.join(SITE, "test", "fixtures", "voice-live", "dickens-ttc-ch01-20s.wav");
const READ_SECONDS = E.READ_SECONDS;
const RECORDED_SLACK_S = 0.1;

/* (d), measured now: that folder served over http (on a fixed port, so the profile's cached model is found again) to
   Chromium with its fake microphone playing the reading, and a page that does what voice-lab.js does: loads Whisper
   at Start (a pool of two workers, the second once the first has loaded, one call at a time), records through
   openCapture into the word counter for READ_SECONDS, and at Stop pauses Whisper, takes the recording (every sample
   up to the press), resamples it to 16 kHz, starts prepare() and the counter's last call, and resumes Whisper at
   hearReady; timed in the page from Stop. Returns every answer prepare() gives and the recording, for the renders. */
const PORT = 8417;
// The step a visitor reaches as the sliders show: not a Hear-it step, so nothing has tuned it yet.
const REACH_KEY = "jitter", REACH_STOP = 9;
async function readInChromium() {
  const { chromium } = await import("playwright");
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://lab").pathname;
    if (url === "/") { res.writeHead(200, { "content-type": "text/html" }); res.end("<!DOCTYPE html><title>bound</title>"); return; }
    readFile(path.join(dir, url), (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(buf);
    });
  });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  const context = await chromium.launchPersistentContext(path.join(os.tmpdir(), "voice-lab-test-whisper"), {
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${READING}`],
  });
  try {
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${PORT}/`);
    const out = await page.evaluate(async ({ seconds, reachKey, reachStop }) => {
      const { prepare, TUNED: tunedKeys } = await import("/voice-lab-prepare.js");
      const { guessTuning } = await import("/voice-lab-engine.js");
      const { createWordCounter, whisperPool, WORDS_BOUND_MS } = await import("/voice-lab-words.js");
      const { createRecording, openCapture } = await import("/voice-lab-capture.js");
      const { resampleTo16k } = await import("/voice-logic.js");
      const calls = [];   // when each Whisper call started, on the page's clock
      const load = () => new Promise((resolve, reject) => {
        const w = new Worker("/voice-whisper-worker.js", { type: "module" });
        w.onmessage = ({ data }) => { if (data.type === "loaded") resolve(w); else if (data.type === "error") reject(new Error(data.error)); };
        w.onerror = (e) => reject(new Error(e.message || "the Whisper worker failed"));
        w.postMessage({ type: "load" });
        const post = w.postMessage.bind(w);
        w.postMessage = (m, t) => { if (m && m.type === "transcribe") calls.push(performance.now()); post(m, t); };
      });
      const first = load();
      const pool = whisperPool([first], { respawn: load, limit: 1 });
      await first;
      pool.add(load());
      // Start: the microphone (Chromium's fake one, playing the reading), recorded as the page records it.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const capture = await openCapture(stream, { worklet: "/voice-capture-worklet.js" });
      const rate = capture.rate;
      const counter = createWordCounter({ rate, resample: resampleTo16k, transcribe: (x) => pool.call(x) });
      const recording = createRecording(rate, resampleTo16k);
      const newWorker = () => new Worker("/voice-lab-worker.js", { type: "module" });
      const started = performance.now();
      capture.start((block) => { recording.push(block); counter.push(block); });
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      // Stop.
      const t0 = performance.now();
      pool.pause();
      await capture.stop(t0);
      stream.getTracks().forEach((t) => t.stop());
      const read = (t0 - started) / 1000;
      const frames = recording.frames;
      const pcm = await recording.to16k();
      const words = counter.stop().then((text) => ({ text, ms: performance.now() - t0 }));
      const answers = [], checked = [], tops = {}, examples = {};
      const prep = prepare(pcm, {
        newWorker,
        guess: guessTuning(15),
        hold: Promise.race([words, new Promise((resolve) => setTimeout(resolve, WORDS_BOUND_MS))]),
        onStop: (key, stop, a) => answers.push({ key, stop, ...a, at: performance.now() - t0 }),
        onChecked: (key, stop, c) => checked.push({ key, stop, lost: c.lost, scale: c.scale, at: performance.now() - t0 }),
        onTop: (key, t) => { tops[key] = { top: t.top, final: t.final, at: performance.now() - t0 }; },
      });
      for (const k of tunedKeys) prep.exampleOf(k).then((s) => { examples[k] = s; });
      // As the sliders show, the visitor moves one to a step not tuned yet: reach resolves once that step's measured
      // number is in (or once it is known to be past the slider's end).
      const reached = Promise.all([prep.measured, prep.analyzed]).then(() => {
        const at = performance.now() - t0;
        return prep.reach(reachKey, reachStop).then((offered) => ({ at, ms: performance.now() - t0 - at, offered }));
      });
      // As the page: Whisper resumes at the earlier of every Hear-it step in and READY_BOUND_MS after Stop.
      const { READY_BOUND_MS } = await import("/voice-lab-prepare.js");
      let resumedAt = null;
      Promise.race([prep.hearReady, new Promise((resolve) => setTimeout(resolve, Math.max(0, READY_BOUND_MS - (performance.now() - t0))))])
        .then(() => { resumedAt = performance.now() - t0; pool.setLimit(Infinity); pool.resume(); });
      const measuredMs = await prep.measured.then(() => performance.now() - t0);
      const hear = await prep.hearReady;
      const said = await words;
      const reach = await reached;
      const ready = await prep.ready;
      const readyAt = performance.now() - t0;
      prep.terminate();
      pool.terminate();
      const afterStop = calls.filter((c) => c >= t0).map((c) => c - t0);
      // The recording back to Node, as base64 of its float32 bytes.
      const b64 = (x) => {
        const bytes = new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(bin);
      };
      return {
        via: capture.via, rate, read, recorded: frames / rate, measuredMs, hearMs: hear.ms, wordsMs: said.ms, text: said.text,
        readyMs: readyAt, ok: ready.ok, answers, checked, tops, examples, reach, resumedMs: resumedAt, firstWhisperMs: afterStop.length ? Math.min(...afterStop) : null, pcm: b64(pcm),
      };
    }, { seconds: READ_SECONDS, reachKey: REACH_KEY, reachStop: REACH_STOP });
    const f32 = (b64) => { const buf = Buffer.from(b64, "base64"); return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4); };
    out.pcm = f32(out.pcm);
    return out;
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
const { READY_BOUND_MS, REACH_BOUND_MS, EVERY_STEP_BOUND_MS, TUNED } = await import(pathToFileURL(path.join(dir, "voice-lab-prepare.js")).href);
const { WORDS_BOUND_MS } = await import(pathToFileURL(path.join(dir, "voice-lab-words.js")).href);
const bound = await readInChromium();
const reading = bound.pcm;
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;

/* Each tuned slider's Hear-it step: its first answer, timed from Stop. */
const firsts = TUNED.map((key) => bound.answers.find((a) => a.key === key && a.stop === E.sliderByKey[key].hear)).filter(Boolean).sort((a, b) => a.at - b.at);
const hearAt = firsts.length === TUNED.length ? Math.max(...firsts.map((a) => a.at)) : Infinity;
const at = (ms) => `${secs(ms)} after Stop`;

test(`(d) the reading, ${READ_SECONDS} s: recorded whole, every Hear-it step in its bound, then the words, then every step, each in its bound`, (t) => {
  t.diagnostic(`recorded length: ${bound.recorded.toFixed(3)} s of ${bound.read.toFixed(3)} s read (through the ${bound.via}, ${bound.rate} Hz)`);
  t.diagnostic(`every Hear-it step: ${at(hearAt)} (bound ${secs(READY_BOUND_MS)}); the recording measured at ${secs(bound.measuredMs)}`);
  t.diagnostic(`Whisper after Stop: resumed at ${secs(bound.resumedMs)}, first call at ${bound.firstWhisperMs === null ? "none" : secs(bound.firstWhisperMs)}`);
  t.diagnostic(`word count: ${bound.text === null ? "no" : wordsIn(bound.text)} words, ${secs(bound.wordsMs)} after Stop (bound ${secs(WORDS_BOUND_MS)})`);
  t.diagnostic(`every step: ${secs(bound.readyMs)} after Stop (bound ${secs(EVERY_STEP_BOUND_MS)})`);
  t.diagnostic(`where each tuned slider ends: ${TUNED.map((k) => `${k} ${bound.tops[k] ? `${bound.tops[k].top}${bound.tops[k].final ? "" : " (not final)"}` : "?"}`).join(", ")}; examples: ${TUNED.map((k) => `${k} ${bound.examples[k]}`).join(", ")}`);
  for (const a of firsts) t.diagnostic(`Hear-it, ${a.key}: ${at(a.at)}${a.reads ? `, ${a.reads} reads` : ""}${a.readMs ? ` (${a.readMs.map((ms) => secs(ms)).join(", ")}; as recorded and start ${secs(a.startMs)})` : ""}`);
  assert.ok(Math.abs(bound.recorded - bound.read) <= RECORDED_SLACK_S, `recorded ${bound.recorded.toFixed(3)} s of a ${bound.read.toFixed(3)} s reading`);
  assert.equal(bound.ok, true, "the analysis refused the recording");
  assert.deepEqual(bound.answers.filter((a) => a.failed).map((a) => `${a.key} step ${a.stop}`), [], "a step had no answer from its worker");
  assert.deepEqual(TUNED.filter((k) => !(bound.tops[k] && bound.tops[k].final)), [], "a slider's end was not settled");
  assert.ok(hearAt <= READY_BOUND_MS, `every Hear-it step answered ${at(hearAt)}; the bound is ${secs(READY_BOUND_MS)}`);
  const resumeBy = Math.min(hearAt, READY_BOUND_MS);
  assert.ok(bound.firstWhisperMs === null || bound.firstWhisperMs >= resumeBy - 50, `a Whisper call started ${secs(bound.firstWhisperMs)} after Stop, before the Hear-it steps were in or ${secs(READY_BOUND_MS)} had passed`);
  assert.ok(typeof bound.text === "string" && wordsIn(bound.text) > 0, "Whisper gave no words");
  assert.ok(bound.wordsMs <= WORDS_BOUND_MS, `the word count was in ${secs(bound.wordsMs)} after Stop; the bound is ${secs(WORDS_BOUND_MS)}`);
  assert.ok(bound.readyMs <= EVERY_STEP_BOUND_MS, `every step was in ${secs(bound.readyMs)} after Stop; the bound is ${secs(EVERY_STEP_BOUND_MS)}`);
});

test(`(d) the reading: a step reached before it is tuned (${REACH_KEY} step ${REACH_STOP}, as the sliders show) has its measured number within its bound`, (t) => {
  const r = bound.reach;
  const first = bound.answers.find((a) => a.key === REACH_KEY && a.stop === REACH_STOP);
  const check = bound.checked.find((c) => c.key === REACH_KEY && c.stop === REACH_STOP);
  t.diagnostic(`reached ${at(r.at)}; answered ${secs(r.ms)} later (bound ${secs(REACH_BOUND_MS)}): ${r.offered ? "offered" : "past the slider's end, not offered"}`);
  if (first) t.diagnostic(`its first answer ${secs(first.at - r.at)} after the reach${first.reads ? `, ${first.reads} reads` : ""}${first.timedOut ? ", the closest reading in time (tuned again with the rest)" : ""}`);
  if (check) t.diagnostic(`its measurement (the card's number) ${secs(check.at - r.at)} after the reach${check.lost.length ? `, lost ${check.lost.join(", ")}` : ""}`);
  assert.ok(r.ms <= REACH_BOUND_MS, `the reached step was answered ${secs(r.ms)} after the reach; the bound is ${secs(REACH_BOUND_MS)}`);
  if (r.offered) assert.ok(check && check.at - r.at <= REACH_BOUND_MS, "the reached step is offered but its measured number did not come within the bound");
});

/* The page's tuning: the guesses, overwritten by every answer in the order the page heard them. The Hear-it step's
   answer is its first one: the page plays that one and keeps it. */
const pageTuning = (() => {
  const t = E.guessTuning(15);
  const kept = new Set();
  for (const a of bound.answers) {
    const id = `${a.key} ${a.stop}`;
    if (kept.has(id)) continue;
    t[a.key][a.stop] = a.scale;
    if (a.stop === E.sliderByKey[a.key].hear && !a.failed) kept.add(id);
  }
  return t;
})();
const readingAnalysis = E.analyze(reading, tools);
const readingRecorded = measureVoice(reading, { transcript: bound.text || "" });
const readingAudio = (stops) => E.render(reading, readingAnalysis, E.settingsOf(stops, pageTuning)).audio;

test("(d) the reading: the quality gate passes it", (tc) => {
  const checks = E.gateChecks(reading.length, readingRecorded, readingAnalysis);
  for (const c of checks) tc.diagnostic(`${c.id}: ${c.value} ${c.op} ${c.threshold}: ${c.pass ? "pass" : "FAIL"}`);
  assert.equal(E.gateVerdict(checks), null);
});

/* The reading the lab page shows for a render: measureVoice's, except loudness variation, from the metric's own
   unrounded reading (volumeStdOf). The Hear-it rule compares it as the page writes it (shownUnits). */
const shownAt = (stops, metric) => {
  const audio = readingAudio(stops);
  if (metric === "volume.std_dev") return E.roundTo(E.volumeStdOf(audio, tools), E.SPREAD_DIGITS);
  return read(measureVoice(audio, { transcript: bound.text || "" }), metric);
};

test("(d) the reading: every tuned slider's example step, as the page tuned it, lands within one displayed step of its target", (tc) => {
  const off = [];
  for (const key of TUNED) {
    const slider = E.sliderByKey[key];
    const ex = bound.examples[key];
    if (ex === 0) { tc.diagnostic(`${slider.title}: no step of it can be measured on this recording, so it has no example`); continue; }
    if (ex !== slider.hear) tc.diagnostic(`${slider.title}: its Hear-it step ${slider.hear} is past its end, so the example is its end, step ${ex}`);
    const stops = { ...E.neutralStops(), [key]: ex };
    const t = E.targetsOf(readingRecorded.metrics, readingAnalysis, stops, tools, pageTuning)[slider.metric];
    const m = shownAt(stops, slider.metric);
    const ok = Number.isFinite(t) && Number.isFinite(m);
    const steps = ok ? Math.abs(E.shownUnits(key, m) - E.shownUnits(key, t, false)) : null;
    tc.diagnostic(`${slider.title} step ${ex}: target ${ok ? E.shownText(key, t) : t}, measured ${ok ? E.shownText(key, E.roundTo(m, E.METRIC_DIGITS[key])) : m}, ${steps} displayed step(s) apart (rule: 1 step of ${E.HEAR_SHOWN[key]})`);
    if (!ok || steps > 1) off.push(`${slider.title} step ${ex}: target ${t}, measured ${m}, ${steps} displayed steps apart`);
  }
  assert.deepEqual(off, []);
});

/* What the page's checks measure: the recording and one slider's step alone, by measureVoice without the words. */
const readingFloored = measureVoice(reading, {}).floored.map((f) => f.metric);
const lastAnswer = (key, stop) => bound.answers.filter((a) => a.key === key && a.stop === stop).at(-1) || null;
const lostAt = (key, scale) => E.lostReadings(readingFloored, measureVoice(E.render(reading, readingAnalysis, E.stepSettings(key, scale)).audio, {}));

test("(d) the reading: each tuned slider's top stop is its last measurable step", (tc) => {
  const off = [];
  for (const key of TUNED) {
    const top = bound.tops[key].top;
    if (top > 0) {
      const a = lastAnswer(key, top);
      const lost = a ? lostAt(key, a.scale) : null;
      tc.diagnostic(`${key}: top stop ${top}: ${a ? `reached ${a.reached}, ${a.reachable ? "within reach" : "out of reach"}, loses ${lost.length ? lost.join(", ") : "nothing"}` : "no answer"}`);
      if (!a || a.failed || !a.reachable || lost.length) off.push(`${key} ends at step ${top}, which the measurement does not follow`);
    } else tc.diagnostic(`${key}: no step offered`);
    if (top < 10) {
      const a = lastAnswer(key, top + 1);
      const lost = a && !a.failed && a.reachable ? lostAt(key, a.scale) : [];
      tc.diagnostic(`${key}: step ${top + 1}: ${!a ? "no answer" : a.failed ? "failed" : !a.reachable ? `out of reach (reached ${a.reached})` : `loses ${lost.join(", ") || "nothing"}`}`);
      if (a && !a.failed && a.reachable && !lost.length) off.push(`${key} ends at step ${top}, but step ${top + 1} is followed too`);
      if (!a) off.push(`${key}: step ${top + 1}, past its end, was never judged`);
    }
  }
  assert.deepEqual(off, []);
});

test("(d) the reading: loudness variation, as the page tuned and shows it (0.01 dB), rises at every step up to its top and lands within tolerance at each", (tc) => {
  const slider = E.sliderByKey.gainVar;
  let prev = shownAt(E.neutralStops(), slider.metric);
  tc.diagnostic(`step 0: shown ${prev}; top stop ${bound.tops.gainVar.top}`);
  const off = [];
  for (let q = 1; q <= bound.tops.gainVar.top; q++) {
    const stops = { ...E.neutralStops(), gainVar: q };
    const t = E.targetsOf(readingRecorded.metrics, readingAnalysis, stops, tools, pageTuning)[slider.metric];
    const m = shownAt(stops, slider.metric);
    tc.diagnostic(`step ${q}: target ${t.toFixed(2)}, shown ${m.toFixed(2)}`);
    if (!(m > prev)) off.push(`step ${q}: shows ${m}, not above step ${q - 1}'s ${prev}`);
    if (!Number.isFinite(t) || !TOLERANCE[slider.metric].ok(m, t)) off.push(`step ${q}: ${m}, target ${t}`);
    prev = m;
  }
  assert.deepEqual(off, []);
});

/* ---------- the synthesized voice ---------- */

/* Phrases of 2.4 to 4 s separated by pauses of 0.35 to 0.8 s; each phrase a run of syllables, each syllable a vowel:
   a glottal pulse train (F0 115-130 Hz, an accent per syllable, a rise and fall inside it, natural jitter 0.4 % and
   shimmer 2 %) through three formant resonators, with a little breath, on a room floor 60 dB down. Seeded. */
function synthVoice({ seconds, sr = E.SR, seed = 7 }) {
  let a = seed >>> 0;
  const u = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const g = () => { let x = 0; for (let i = 0; i < 6; i++) x += u(); return (x - 3) * Math.SQRT2; };
  const n = Math.round(seconds * sr);
  const src = new Float32Array(n), env = new Float32Array(n), vowelOf = new Int8Array(n).fill(-1);
  const VOWELS = [[700, 1220, 2600], [300, 2300, 3000], [500, 1000, 2500], [400, 1900, 2550], [600, 1700, 2450]];
  let t = Math.round(0.5 * sr), words = 0;
  const end = n - Math.round(0.6 * sr);
  while (t < end - sr) {
    const phraseEnd = Math.min(end, t + Math.round((2.4 + 1.6 * u()) * sr));
    const base = 115 + 15 * u();
    let syl = 0;
    while (t < phraseEnd - 0.15 * sr) {
      const len = Math.round((0.18 + 0.1 * u()) * sr), gap = Math.round((0.03 + 0.04 * u()) * sr);
      const vowel = Math.floor(u() * VOWELS.length), accent = 2 ** ((2.5 * g()) / 12), loud = 0.6 + 0.4 * u();
      const ramp = 0.03 * sr;
      for (let i = 0; i < len && t + i < n; i++) { env[t + i] = loud * Math.min(1, i / ramp, (len - i) / ramp) ** 2; vowelOf[t + i] = vowel; }
      for (let p = t; p < t + len;) {
        const f0 = base * accent * (1 + 0.06 * Math.sin((Math.PI * (p - t)) / len)) * (1 - 0.08 * (syl / 20));
        const amp = 1 + 0.02 * g(), ip = Math.floor(p), fr = p - ip;
        if (ip + 1 < n) { src[ip] += amp * (1 - fr); src[ip + 1] += amp * fr; }
        p += (sr / f0) * (1 + 0.004 * g());
      }
      t += len + gap;
      syl++;
      if (syl % 2 === 0) words++;
    }
    t = phraseEnd + Math.round((0.35 + 0.45 * u()) * sr);
  }
  const out = new Float32Array(n), st = [[0, 0], [0, 0], [0, 0]];
  let lastV = 0, peak = 0;
  for (let i = 0; i < n; i++) {
    const v = vowelOf[i] >= 0 ? vowelOf[i] : lastV;
    lastV = v;
    const x = src[i] * 0.5 + 0.004 * g() * env[i];
    let y = 0;
    for (let k = 0; k < 3; k++) {
      const F = VOWELS[v][k], B = [80, 100, 140][k];
      const r = Math.exp((-Math.PI * B) / sr), c = 2 * r * Math.cos((2 * Math.PI * F) / sr);
      const yk = (1 - r) * x + c * st[k][0] - r * r * st[k][1];
      st[k][1] = st[k][0]; st[k][0] = yk;
      y += yk * [1, 0.6, 0.3][k];
    }
    out[i] = y * env[i];
    peak = Math.max(peak, Math.abs(out[i]));
  }
  for (let i = 0; i < n; i++) out[i] = (out[i] / peak) * 0.4 + 0.0003 * g();
  const transcript = Array.from({ length: words }, (_, i) => ["it", "was", "the", "best", "of", "times"][i % 6]).join(" ");
  return { pcm: out, transcript };
}

/* ---------- tolerances: SeniorMinder's (ReliabilityFloors FLOORS) ---------- */

const st = (a, b) => Math.abs(12 * Math.log2(a / b));
const TOLERANCE = {
  "cadence.wpm": { text: "±15 % of the rate", ok: (m, t) => Math.abs(m - t) <= 0.15 * t },
  "cadence.pause_duration_avg": { text: "±0.10 s", ok: (m, t) => Math.abs(m - t) <= 0.1 },
  "cadence.speaking_time_ratio": { text: "±0.10", ok: (m, t) => Math.abs(m - t) <= 0.1 },
  "cadence.speech_rate_variability_windowed": { text: "±0.10 CV", ok: (m, t) => Math.abs(m - t) <= 0.1 },
  "pitch.mean_hz": { text: "±1 semitone", ok: (m, t) => st(m, t) <= 1 },
  "pitch.variation_st": { text: "±35 %", ok: (m, t) => Math.abs(m - t) <= 0.35 * Math.max(t, 0.5) },
  "pitch.p5_hz": { text: "±2 semitones", ok: (m, t) => st(m, t) <= 2 },
  "pitch.p95_hz": { text: "±2 semitones", ok: (m, t) => st(m, t) <= 2 },
  "pitch.p5_p95_range_hz": { text: "±35 %", ok: (m, t) => Math.abs(m - t) <= 0.35 * t },
  "volume.mean_db": { text: "±3 dB", ok: (m, t) => Math.abs(m - t) <= 3 },
  "volume.std_dev": { text: "±1.5 dB", ok: (m, t) => Math.abs(m - t) <= 1.5 },
  "volume.p5_db": { text: "±4 dB", ok: (m, t) => Math.abs(m - t) <= 4 },
  "volume.p95_db": { text: "±3 dB", ok: (m, t) => Math.abs(m - t) <= 3 },
  "volume.p5_p95_range_db": { text: "±4 dB", ok: (m, t) => Math.abs(m - t) <= 4 },
  "voiceQuality.harmonic_to_noise": { text: "±2 dB", ok: (m, t) => Math.abs(m - t) <= 2 },
  "voiceQuality.spectral_centroid": { text: "±15 %", ok: (m, t) => Math.abs(m - t) <= 0.15 * t },
  "voiceQuality.jitter": { text: "±0.01", ok: (m, t) => Math.abs(m - t) <= 0.01 },
  "voiceQuality.shimmer": { text: "±0.03", ok: (m, t) => Math.abs(m - t) <= 0.03 },
  inflection: { text: "±1 on 0-10", ok: (m, t) => Math.abs(m - t) <= 1 },
};
const read = (result, key) => key.split(".").reduce((v, k) => (v == null ? undefined : v[k]), result.metrics);

/* ---------- the recording ---------- */

const voice = synthVoice({ seconds: 40 });
const recorded = measureVoice(voice.pcm, { transcript: voice.transcript });
const analysis = E.analyze(voice.pcm, tools);

test("the synthesized voice is a recording the lab accepts, with every reading measured", () => {
  assert.equal(analysis.ok, true, `the quality gate refused it: ${analysis.reason}`);
  assert.deepEqual(recorded.floored.map((f) => f.metric), [], "a reading was floored on the source");
});

/* The tuned sliders' scales, as the page tunes them: a first pass, then the whole recording. Jitter, shimmer,
   harmonics to noise and loudness variation are checked at their top stop only, so only that stop is tuned. */
const tuning = E.guessTuning(recorded.metrics.voiceQuality.harmonic_to_noise);
const tuned = {};
for (const key of ["jitter", "shimmer", "hnr", "gainVar"]) {
  const order = [10];
  const first = E.tune(voice.pcm, analysis, key, tools, { guess: tuning[key], order });
  tuned[key] = E.tune(voice.pcm, analysis, key, tools, { guess: first.scales, whole: true, order });
  tuning[key] = tuned[key].scales;
}

const renderAndMeasure = (stops) => {
  const { audio } = E.render(voice.pcm, analysis, E.settingsOf(stops, tuning));
  return measureVoice(audio, { transcript: voice.transcript });
};

test("(a) every slider as recorded: the resynthesis reads as the source does, every reading within tolerance", () => {
  const out = renderAndMeasure(E.neutralStops());
  const off = [];
  for (const [key, tol] of Object.entries(TOLERANCE)) {
    const r = read(recorded, key), m = read(out, key);
    assert.ok(Number.isFinite(r), `${key}: the source has no reading`);
    if (!Number.isFinite(m) || !tol.ok(m, r)) off.push(`${key}: source ${r}, resynthesis ${m} (tolerance ${tol.text})`);
  }
  assert.deepEqual(off, []);
});

test("(d) the reading as recorded: the rebuild reads as the recording does, every reading within tolerance", () => {
  const out = measureVoice(readingAudio(E.neutralStops()), { transcript: bound.text || "" });
  const off = [];
  for (const [key, tol] of Object.entries(TOLERANCE)) {
    const r = read(readingRecorded, key), m = read(out, key);
    if (!Number.isFinite(r)) continue;   // a reading a 20 s read does not give (the floors table)
    if (!Number.isFinite(m) || !tol.ok(m, r)) off.push(`${key}: recording ${r}, rebuild ${m} (tolerance ${tol.text})`);
  }
  assert.deepEqual(off, []);
});

/* What each top stop states: its reading, and the target the page shows for it. Brightness states a tilt in dB of
   treble, not a centroid in Hz, so it states only a direction: up, and by more than the centroid's own tolerance. */
const MAX_CASES = E.SLIDERS.map((s) => ({ slider: s, stops: { ...E.neutralStops(), [s.key]: 10 } }));

for (const { slider, stops } of MAX_CASES) {
  test(`(b) ${slider.title} at its top stop (${slider.format(E.stopValue(slider, 10))}) moves ${slider.metric} the stated way, by the stated amount`, () => {
    const out = renderAndMeasure(stops);
    const r = read(recorded, slider.metric), m = read(out, slider.metric);
    const targets = E.targetsOf(recorded.metrics, analysis, stops, tools, tuning);
    const t = targets[slider.metric];
    assert.ok(Number.isFinite(m), `${slider.metric}: no reading at the top stop (${JSON.stringify(out.floored)})`);
    if (slider.key === "tilt") {
      assert.ok(m > r * 1.15, `brightness: source ${r} Hz, top stop ${m} Hz, not more than 15 % up`);
      return;
    }
    assert.ok(Number.isFinite(t), `${slider.metric}: no target`);
    assert.equal(Math.sign(m - r), Math.sign(t - r), `${slider.metric}: source ${r}, target ${t}, measured ${m}: the wrong way`);
    assert.ok(TOLERANCE[slider.metric].ok(m, t), `${slider.metric}: source ${r}, target ${t.toFixed(4)}, measured ${m} (tolerance ${TOLERANCE[slider.metric].text})`);
  });
}

test("(c) a 60 s recording renders inside the bound, with every slider at its top stop at once", () => {
  const long = synthVoice({ seconds: 60, seed: 11 });
  const rec = measureVoice(long.pcm, { transcript: long.transcript });
  const an = E.analyze(long.pcm, tools);
  assert.equal(an.ok, true);
  const all = Object.fromEntries(E.SLIDERS.map((s) => [s.key, 10]));
  const settings = E.settingsOf(all, E.guessTuning(rec.metrics.voiceQuality.harmonic_to_noise));
  const t0 = performance.now();   // the first render, cold, as the page's first one is
  const { audio } = E.render(long.pcm, an, settings);
  const ms = performance.now() - t0;
  assert.ok(audio.length > 0);
  assert.ok(ms < E.RENDER_BOUND_MS, `rendered 60 s in ${ms.toFixed(0)} ms; the bound is ${E.RENDER_BOUND_MS} ms`);
});

test("the same settings always render the same audio", () => {
  const stops = { ...E.neutralStops(), rate: 8, jitter: 7, shimmer: 5, hnr: 3, gainVar: 6 };
  const a = E.render(voice.pcm, analysis, E.settingsOf(stops, tuning)).audio;
  const b = E.render(voice.pcm, analysis, E.settingsOf(stops, tuning)).audio;
  assert.equal(a.length, b.length);
  assert.ok(a.every((v, i) => v === b[i]));
});

/* ---------- (g) the quality gate's reasons ---------- */

/* A gate input as numbers: measureVoice's result and analyze's gate, only the fields gateChecks reads. */
const gateInput = ({ seconds, snrDb = 30, levelDb = -27, clipped = 0, span = seconds - 1, periods = 900, voicedShare = 0.6, agreement = 0.95 }) => ({
  length: Math.round(seconds * E.SR),
  result: { metrics: { speechStart: 0.5, volume: { mean_db: levelDb } }, evidence: { spanFound: true, clippedFraction: clipped, snrDb } },
  analysis: { gate: { spanSeconds: span, periods, voicedShare, agreement } },
});
const verdictOf = (x) => E.gateVerdict(E.gateChecks(x.length, x.result, x.analysis));

test("(g) a short read is told it is short, whatever else it fails; it is never sent to find a quieter room", () => {
  assert.equal(verdictOf(gateInput({ seconds: 8 })), "short");
  assert.equal(verdictOf(gateInput({ seconds: 12, snrDb: 15 })), "short");
  assert.equal(verdictOf(gateInput({ seconds: 14.9, snrDb: 15, agreement: 0.5, periods: 100 })), "short");
  assert.doesNotMatch(E.gateMessage("short"), /quiet|room|microphone/i);
  assert.match(E.gateMessage("short"), /at least 15 seconds/);
});

test("(g) every other reason names its own cause", () => {
  assert.equal(verdictOf(gateInput({ seconds: 20 })), null);
  assert.equal(verdictOf(gateInput({ seconds: 20, clipped: 0.02 })), "clipped");
  assert.equal(verdictOf(gateInput({ seconds: 20, snrDb: 15, levelDb: -48 })), "quiet");
  assert.equal(verdictOf(gateInput({ seconds: 20, snrDb: 15, levelDb: -25 })), "noisy");
  assert.equal(verdictOf(gateInput({ seconds: 20, voicedShare: 0.1 })), "voicing");
  for (const reason of ["short", "clipped", "quiet", "noisy", "voicing", "marks"]) assert.ok(E.gateMessage(reason).length > 40, reason);
});

/* A REAL MICROPHONE'S TWO PEAKS PER CYCLE, synthesized (no audio in the repository). On Ed's real-microphone read
   (2026-12-09, 17.05 s) SeniorMinder's marker (MetricsCalculator.periodMarks, vendored) put a second mark inside about
   one cycle in six where the waveform had two comparable peaks: 374 of 1336 marked periods at half the pitch track's
   period, and the gate refused with agreement 0.700 against 0.85 until the lab merged them. Since SeniorMinder r326-a
   the marker marks a voiced run at its sub-cycles only when nearly all its cycles call for it, so it no longer makes
   those marks and the lab has nothing to merge. Here: 4 s of glottal pulses every 128 samples (125 Hz), each exciting
   one decaying response, and in every sixth cycle a second pulse of 0.9 the amplitude 0.45 of a period after the
   first. No marked period is at half the track's, and the read is accepted. */
test("(g) a second peak in one cycle of every six, as on Ed's real microphone, is not marked as a cycle, and the read is accepted", () => {
  // 1 s of quiet room (−70 dBFS) either side: the speech span is found against the room, as on a real read.
  const SR = 16000, T = 128, n = 4 * SR, L = 400, pad = SR;
  const x = new Float32Array(n + 2 * pad);
  const h = (t) => (t < 0 || t >= L ? 0 : Math.exp(-t / 30) * (Math.sin(2 * Math.PI * 500 * t / SR) + 0.5 * Math.sin(2 * Math.PI * 1500 * t / SR)));
  const add = (t0, amp) => { for (let i = Math.ceil(t0); i < Math.min(pad + n, t0 + L); i++) x[i] += amp * h(i - t0); };
  for (let k = 0, t = pad + 10; t < pad + n; k++, t += T) { add(t, 1); if (k % 6 === 0) add(t + 0.45 * T, 0.9); }
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  let seed = 1;
  const room = () => 10 ** (-70 / 20) * (((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5);
  const pcm = x.map((v) => v * 10 ** (-12 / 20) / peak + room());
  const an = E.analyze(pcm, tools);
  assert.equal(an.ok, true, `refused: ${an.reason} (agreement ${an.gate && an.gate.agreement})`);
  assert.equal(an.gate.disagreeing.half, 0, `${an.gate.disagreeing.half} of ${an.gate.periods} periods at half the track's`);
  assert.ok(an.gate.agreement >= 0.99, `agreement ${an.gate.agreement}`);
});

/* ---------- the site's own jitter and shimmer floors (voice-site-floors.js) ---------- */

test("(h) the site floors are 431 and 600 glottal periods, above SeniorMinder's own, which stay as vendored", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(SITE_FLOORS).map(([m, f]) => [m, [f.evidence, f.min]])),
    { "voiceQuality.jitter": ["glottalPeriods", 431], "voiceQuality.shimmer": ["glottalPeriods", 600] });
  for (const [m, f] of Object.entries(SITE_FLOORS)) {
    assert.equal(lab.FLOORS[m].evidence, f.evidence, m);
    assert.ok(lab.FLOORS[m].min < f.min, `${m}: SeniorMinder's ${lab.FLOORS[m].min} is under the site's ${f.min}`);
  }
});

test("(h) the 20 s reading reports jitter and shimmer under the site floors", (tc) => {
  const raw = measureVoiceVendored(reading, {});
  tc.diagnostic(`the reading: ${raw.evidence.glottalPeriods} glottal periods`);
  const out = measureVoice(reading, {});
  for (const m of Object.keys(SITE_FLOORS)) {
    assert.ok(Number.isFinite(read(out, m)), `${m} is reported`);
    assert.ok(!out.floored.some((f) => f.metric === m), `${m} is not floored`);
  }
});

test("(h) the first 15 s of the reading's speech reports shimmer under the site floor", (tc) => {
  const start = measureVoiceVendored(reading, {}).metrics.speechStart;
  const cut = reading.subarray(0, Math.min(reading.length, Math.round((start + 15 + 0.3) * 16000)));
  const out = measureVoice(cut, {});
  tc.diagnostic(`first 15 s of speech: ${out.evidence.glottalPeriods} glottal periods`);
  assert.ok(Number.isFinite(read(out, "voiceQuality.shimmer")), "shimmer is reported");
  assert.ok(out.evidence.glottalPeriods >= SITE_FLOORS["voiceQuality.shimmer"].min);
});

test("(h) under a site floor the reading is null with a floored entry in measureVoice's shape; between the two floors only shimmer is", () => {
  const base = measureVoiceVendored(reading, {});
  const at = (n) => withSiteFloors({ ...base, evidence: { ...base.evidence, glottalPeriods: n } });
  const mid = at(500);
  assert.ok(Number.isFinite(mid.metrics.voiceQuality.jitter), "jitter at 500 periods");
  assert.equal(mid.metrics.voiceQuality.shimmer, null, "shimmer at 500 periods");
  assert.deepEqual(mid.floored.filter((f) => f.metric.startsWith("voiceQuality.")), [{ metric: "voiceQuality.shimmer", evidence: "glottalPeriods", have: 500, need: 600 }]);
  const low = at(300);
  assert.equal(low.metrics.voiceQuality.jitter, null);
  assert.deepEqual(low.floored.find((f) => f.metric === "voiceQuality.jitter"), { metric: "voiceQuality.jitter", evidence: "glottalPeriods", have: 300, need: 431 });
  assert.ok(Number.isFinite(base.metrics.voiceQuality.shimmer), "the result passed in is not changed");
  const full = { ...base, evidence: { ...base.evidence, glottalPeriods: 600 } };
  assert.equal(withSiteFloors(full), full, "at both floors the result is returned as it is");
});

/* ---------- a card's Reset ---------- */

test("a card's Reset puts that slider back as recorded, leaves the others where they are, and the Changed line lists only them", () => {
  const moved = { ...E.neutralStops(), pitch: 8, jitter: 5 };
  assert.equal(E.changedText(moved), "Changed: average pitch, jitter.");
  const after = E.resetStop(moved, "pitch");
  assert.equal(after.pitch, E.sliderByKey.pitch.neutral, "pitch is back at its as-recorded stop");
  assert.equal(after.jitter, 5, "jitter is where it was");
  for (const s of E.SLIDERS) if (s.key !== "pitch" && s.key !== "jitter") assert.equal(after[s.key], s.neutral, s.key);
  assert.deepEqual(E.changedKeys(after), ["jitter"]);
  assert.equal(E.changedText(after), "Changed: jitter.");
  assert.equal(moved.pitch, 8, "the stops it was given are left as they were");
  assert.equal(E.changedText(E.resetStop(after, "jitter")), "Changed: nothing yet, everything is as recorded.");
});

/* ---------- Hear it never moves a slider; every stop says its reading ---------- */

/* A reading as a slider card writes it (the label, the line under Hear it, the Played sentence). */
const shownReading = (metricKey, v) => E.readingText(metricKey, v);

test("Hear it at as recorded: the slider and the Changed line stay, and it renders that slider's example step", () => {
  const stops = E.neutralStops();
  const before = JSON.stringify(stops), changed = E.changedText(stops);
  for (const s of E.SLIDERS) {
    const plan = E.hearPlan(stops, s.key);
    assert.equal(plan.example, true, s.key);
    assert.deepEqual(plan.stops, { ...E.neutralStops(), [s.key]: s.hear }, `${s.key}: the example step, only that slider changed`);
  }
  assert.equal(JSON.stringify(stops), before, "no slider moved");
  assert.equal(E.changedText(stops), changed, "the Changed line is as it was");
  // What it renders is that slider's example step, sample for sample, and not the version as recorded (shimmer, as
  // the field finding). Whether a step lands on its target is (d)'s Hear-it rule.
  const plan = E.hearPlan(stops, "shimmer");
  const audio = (st) => E.render(voice.pcm, analysis, E.settingsOf(st, tuning)).audio;
  const example = audio(plan.stops), step = audio({ ...E.neutralStops(), shimmer: E.sliderByKey.shimmer.hear }), asRecorded = audio(stops);
  assert.ok(example.length === step.length && example.every((v, i) => v === step[i]), "the example is the slider's example step");
  assert.ok(example.length !== asRecorded.length || example.some((v, i) => v !== asRecorded[i]), "the example differs from as recorded");
});

test("Hear it after a move renders the current setting, every slider as set", () => {
  const moved = { ...E.neutralStops(), shimmer: 3, pitch: 8 };
  for (const key of ["shimmer", "pitch"]) {
    const plan = E.hearPlan(moved, key);
    assert.equal(plan.example, false, key);
    assert.deepEqual(plan.stops, moved, `${key}: the stops as set now`);
  }
  assert.deepEqual(moved, { ...E.neutralStops(), shimmer: 3, pitch: 8 }, "the stops given are not changed");
});

test("every slider's as-recorded label is the recording's reading, and no label's main text is an amount added", () => {
  const targetText = (s, stop) => {
    const t = E.targetsOf(recorded.metrics, analysis, { ...E.neutralStops(), [s.key]: stop }, tools, tuning)[s.metric];
    return Number.isFinite(t) ? shownReading(s.metric, t) : null;
  };
  const off = [];
  for (const s of E.SLIDERS) {
    const rec = shownReading(s.metric, read(recorded, s.metric));
    const at = E.stopLabel(s, s.neutral, { recorded: rec, reading: rec });
    if (at.main !== `${s.title} ${rec} (as recorded)`) off.push(`${s.key} as recorded: "${at.main}"`);
    if (at.added !== null) off.push(`${s.key} as recorded shows a change: "${at.added}"`);
    for (let stop = 0; stop <= 10; stop++) {
      if (stop === s.neutral) continue;
      const amount = s.format(E.stopValue(s, stop));
      // The reading a label is given is the measured one (brightness has no target: any reading in Hz stands in).
      const reading = targetText(s, stop) ?? "1234 Hz";
      const label = E.stopLabel(s, stop, { recorded: rec, reading });
      if (label.main !== `${s.title} ${reading}`) off.push(`${s.key} ${stop}: "${label.main}", not the reading ${reading}`);
      if (label.main.includes(amount)) off.push(`${s.key} ${stop}: the main text shows the amount ${amount}: "${label.main}"`);
      if (!label.added || !label.added.includes(amount)) off.push(`${s.key} ${stop}: the change is not beside it: "${label.added}"`);
    }
  }
  assert.deepEqual(off, []);
  const tuned = E.SLIDERS.filter((s) => s.tuned || s.key === "gainVar");
  assert.equal(tuned.length, 4);
  for (const s of tuned) assert.match(E.stopLabel(s, s.neutral, { recorded: shownReading(s.metric, read(recorded, s.metric)) }).main, /\(as recorded\)$/);
  // The field finding: shimmer's example step says the reading, with "+8.4 %" only beside it.
  const sh = E.sliderByKey.shimmer, shimmerAt8 = E.stopLabel(sh, 8, { reading: targetText(sh, 8) });
  assert.equal(shimmerAt8.added, "+8.4%");
  assert.ok(!shimmerAt8.main.includes("8.4%"), shimmerAt8.main);
});

test("the line under Hear it reads \"Yours: … → Changed: …\", untouched and moved, the second value the measured reading of the render that plays", () => {
  const cases = [
    { key: "pitch", stops: E.neutralStops() },                  // untouched: the example step
    { key: "gain", stops: { ...E.neutralStops(), gain: 2 } },    // moved: the setting
    { key: "tilt", stops: E.neutralStops() },
    { key: "tilt", stops: { ...E.neutralStops(), tilt: 8 } },
  ];
  for (const { key, stops } of cases) {
    const s = E.sliderByKey[key];
    const plan = E.hearPlan(stops, key);
    const rec = E.readingText(s.metric, read(recorded, s.metric));
    const measured = renderAndMeasure(plan.stops);
    const second = E.measuredText(s.metric, measured);
    assert.notEqual(second, null, `${key}: the render's reading is measured`);
    const line = E.hearLine(rec, second);
    // The same words untouched or moved: the Played sentence says which.
    assert.equal(line.yours, `Yours: ${rec}`, key);
    assert.equal(line.changed, `Changed: ${E.readingText(s.metric, read(measured, s.metric))}`, key);
    // The label says the same readings: the recording's at as recorded, the setting's measured reading once moved.
    assert.equal(E.stopLabel(s, s.neutral, { recorded: rec }).main, `${s.title} ${rec} (as recorded)`, key);
    if (!plan.example) assert.equal(E.stopLabel(s, stops[key], { recorded: rec, reading: second }).main, `${s.title} ${second}`, key);
  }
});

test("a moved word-rate slider: the second value is the render's measured word rate, never the target", (tc) => {
  const s = E.sliderByKey.rate;
  const stops = { ...E.neutralStops(), rate: 7 };
  const measured = renderAndMeasure(stops);
  const m = read(measured, s.metric);
  const target = E.targetsOf(recorded.metrics, analysis, stops, tools, tuning)[s.metric];
  tc.diagnostic(`word rate step 7: recorded ${E.readingText(s.metric, read(recorded, s.metric))}, target ${E.readingText(s.metric, target)}, measured ${E.readingText(s.metric, m)}`);
  const second = E.measuredText(s.metric, measured);
  assert.equal(second, E.readingText(s.metric, m));
  assert.equal(E.hearLine(E.readingText(s.metric, read(recorded, s.metric)), second).changed, `Changed: ${E.readingText(s.metric, m)}`);
  assert.equal(E.stopLabel(s, 7, { recorded: "x", reading: second }).main, `${s.title} ${E.readingText(s.metric, m)}`);
});
