/* Voice lab. The visitor records up to two minutes, exactly as on the Voice page, and then distorts their own recording
   with sliders and hears it, with the same voice-health code measuring what they hear.

   The recorder is the Voice page's: the same constraints (echo cancellation, noise suppression and automatic gain
   off), meter, dead-input guard, microphone picker, two-minute limit, 16 kHz resample and Whisper worker, from the
   same voice-logic.js. It records from the track itself where the browser can (voice-lab-capture.js), so the
   recording drops nothing; elsewhere through the Voice page's capture worklet. Whisper starts loading at Start and
   transcribes the recording in chunks while you read, one chunk at a time (voice-lab-words.js). From Stop, in this
   order (voice-lab-prepare.js): the recording is measured once by measureVoice, exactly as the Voice page measures
   it, and analysed for resynthesis (voice-lab-engine.js), and a recording the engine cannot rebuild cleanly is
   refused with the reason the gate names (gateChecks: too short, clipped, too quiet, too noisy, too little voicing);
   every tuned slider's Hear-it step is tuned on the whole recording within READY_BOUND_MS (10 s) of Stop, with
   Whisper paused; then Whisper's last call, from the earlier of every Hear-it step in and READY_BOUND_MS after Stop,
   counts the words within WORDS_BOUND_MS (35 s) of Stop, and they are added to the measurement as measureVoice adds
   them (withWords); then every other step is tuned, and where each tuned slider ends on this recording is found,
   within EVERY_STEP_BOUND_MS (65 s) of Stop. A step the visitor reaches before it is tuned jumps all of that, and
   shows its measured number within REACH_BOUND_MS (10 s). The read is about READ_SECONDS (20 s): at least
   MIN_READ_SECONDS, and it stops itself at MAX_READ_SECONDS. Then:
     render     a slider released renders the whole recording again with every slider applied (one worker), bounded:
                RENDER_BOUND_MS for a 60 s recording; past it the last good render stays and the worker is replaced.
     measure    every render is measured again by measureVoice (a second worker; a newer render takes it over), and
                the table, each slider's label, its line under Hear it and its Played sentence show what it read:
                the number beside a moved slider is always a measurement, never a target.
     tune       a step is played only once it is tuned (a render waits for it, and it goes first on its worker), and
                once played it never changes: the whole-recording pass that runs in the background afterwards only
                refines steps not yet played.
   Playback is Web Audio buffers on the main thread; the A/B switch restarts the other version at the same moment of
   speech, through the render's time warp.

   Nothing is uploaded, scored or stored. The network traffic is Whisper's model, once, from Hugging Face and
   jsDelivr, as on the Voice page. */

import {
  METRICS,
  QUALITY,
  WATCH_MS,
  countdown,
  createInputGuard,
  createMeter,
  deadInputMessage,
  levelFraction,
  qualityCards,
  resampleTo16k,
  resultCards,
  stalled,
  trackFault,
} from "./voice-logic.js";
import {
  RENDER_BOUND_MS,
  SLIDERS,
  SR,
  addedText,
  changedKeys,
  changedText,
  hearLine,
  hearPlan,
  measuredText,
  readingText,
  resetStop,
  stopLabel,
  gateMessage,
  gateChecks,
  gateVerdict,
  MAX_READ_SECONDS,
  guessTuning,
  neutralStops,
  sliderByKey,
  tableRows,
  targetsOf,
  shownText,
  SPREAD_DIGITS,
  toInput,
  toOutput,
  withWords,
} from "./voice-lab-engine.js";
import * as labTools from "./vendor/voice-lab-analysis.js";
import { REACH_BOUND_MS, READY_BOUND_MS, TUNED, prepare } from "./voice-lab-prepare.js";
import { createWordCounter, whisperPool, WORDS_BOUND_MS } from "./voice-lab-words.js";
import { createRecording, openCapture } from "./voice-lab-capture.js";

const MODEL_BYTES = 79041253;   // as on the Voice page (voice.js)
const RUNTIME_BYTES = 10912612;
const WORKER_GIVE_UP_MS = 15000;         // a render this late means the worker is stuck: it is replaced

const $ = (id) => document.getElementById(id);
const el = {
  record: $("record"), countdown: $("countdown"), meter: $("meter"), levelFill: $("level-fill"), speaking: $("speaking"),
  tooQuiet: $("too-quiet"), tooLoud: $("too-loud"), model: $("model"), modelBar: $("model-bar"), modelText: $("model-text"),
  status: $("status"), micChoice: $("mic-choice"), mic: $("mic"),
  lab: $("lab"), playOriginal: $("play-original"), playDistorted: $("play-distorted"), stopPlay: $("stop-play"), ab: $("ab"),
  whole: $("whole"), changed: $("changed"), reset: $("reset"), renderProgress: $("render-progress"), renderBar: $("render-bar"),
  renderText: $("render-text"), renderStatus: $("render-status"), tuningStatus: $("tuning-status"), sliders: $("sliders"),
  tableBody: $("table-body"), wordsNote: $("words-note"), tuneBar: $("tune-bar"),
};

const mb = (bytes) => `${(bytes / 1e6).toFixed(0)} MB`;
el.modelText.textContent = `Whisper is about ${mb(MODEL_BYTES + RUNTIME_BYTES)} the first time.`;
const setStatus = (text) => { el.status.textContent = text; };

/* ---------- the stage ---------- */

// idle | opening | recording | preparing | lab
let stage = "idle";
/* The lab records only where it can read the microphone's track itself (MediaStreamTrackProcessor: Chrome and Edge).
   Elsewhere a recording can come out shorter than the read without anything saying so (round 6), so Start stays off
   and the page says why, before anything is pressed. */
const CAN_RECORD = !!globalThis.MediaStreamTrackProcessor;
const NEEDS_CHROME = "This lab needs Chrome or Edge on a computer. They are the browsers that let me read your microphone directly, so your recording keeps every moment you read; in this browser it could come out short without either of us knowing.";

function syncStart() {
  el.record.disabled = !CAN_RECORD || !(stage === "idle" || stage === "recording" || stage === "lab");
  el.record.textContent = stage === "recording" ? "Stop" : stage === "lab" ? "Record again" : "Start";
  el.mic.disabled = !(stage === "idle" || stage === "lab");
}

/* ---------- recording (as on the Voice page) ---------- */

let rec = null;
let chosenMic = "";

function micConstraints() {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
  if (chosenMic) audio.deviceId = { exact: chosenMic };
  return { audio };
}

async function listMics(inUse) {
  const md = navigator.mediaDevices;
  if (!md || !md.enumerateDevices) return;
  let mics;
  try {
    mics = (await md.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId);
  } catch {
    return;
  }
  if (mics.length === 0 || mics.every((d) => !d.label)) { el.micChoice.hidden = true; return; }
  el.mic.replaceChildren(...mics.map((d, i) => {
    const o = document.createElement("option");
    o.value = d.deviceId;
    o.textContent = d.label || `Microphone ${i + 1}`;
    return o;
  }));
  const want = inUse || chosenMic;
  if (want && mics.some((d) => d.deviceId === want)) el.mic.value = want;
  el.micChoice.hidden = false;
}

function micMessage(err) {
  if (err && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
    return "The microphone was not allowed, so there is nothing to play with. To try again, allow the microphone for this page in your browser and press Start.";
  }
  if (err && (err.name === "NotFoundError" || err.name === "OverconstrainedError" || err.name === "NotReadableError")) {
    return "I could not find a microphone I can use. Connect one, or close whatever else is using it, and press Start.";
  }
  return "The microphone could not be opened in this browser.";
}

async function start() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !(window.MediaStreamTrackProcessor || window.AudioWorkletNode)) {
    setStatus("This browser cannot record from a microphone here, so there is nothing to play with.");
    return;
  }
  stopPlayback();
  closeLab();
  stage = "opening";
  syncStart();
  setStatus("Opening the microphone…");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(micConstraints());
  } catch (err) {
    if (chosenMic && err && err.name === "OverconstrainedError") chosenMic = "";
    setStatus(micMessage(err));
    stage = "idle";
    syncStart();
    listMics();
    return;
  }
  const track = stream.getAudioTracks()[0];
  listMics(track && track.getSettings ? track.getSettings().deviceId : undefined);
  // The recording: the track's own frames where the browser can read them, so it drops nothing (voice-lab-capture.js).
  let capture;
  try {
    capture = await openCapture(stream);
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    setStatus("The microphone opened, but this browser could not record from it.");
    stage = "idle";
    syncStart();
    return;
  }
  const rate = capture.rate;
  rec = {
    stream, track, capture, recording: createRecording(rate, resampleTo16k), rate, meter: createMeter(rate),
    guard: createInputGuard(rate), lastSampleAt: performance.now(), watch: null,
    words: createWordCounter({ rate, resample: resampleTo16k, transcribe: (x) => whisperCall(x) }),
  };
  const r = rec;
  capture.start((block) => onBlock(r, block));
  stage = "recording";
  syncStart();
  el.meter.hidden = false;
  el.countdown.textContent = countdown(MAX_READ_SECONDS);
  setStatus("Recording. Read the passage, or talk about anything, then press Stop.");
  // Whisper loads while you read, and transcribes each chunk as it is cut (voice-lab-words.js).
  startWhisper();
  rec.onTrack = () => watchInput();
  track.addEventListener("mute", rec.onTrack);
  track.addEventListener("ended", rec.onTrack);
  rec.watch = setInterval(watchInput, WATCH_MS);
  watchInput();
}

function watchInput() {
  if (!rec) return;
  const fault = trackFault(rec.track) || (stalled(rec.lastSampleAt, performance.now()) ? "stalled" : null);
  if (fault) deadInput(fault);
}

/* Stops watching the microphone; the recording itself is ended by stop() (every sample up to Stop) or dropped. */
function unwatch(r) {
  clearInterval(r.watch);
  if (r.onTrack) {
    r.track.removeEventListener("mute", r.onTrack);
    r.track.removeEventListener("ended", r.onTrack);
  }
}

function release(r) {
  r.dropped = true;
  unwatch(r);
  r.capture.close();
  r.stream.getTracks().forEach((t) => t.stop());
}

function deadInput(reason) {
  if (!rec) return;
  const r = rec;
  rec = null;
  release(r);
  el.meter.hidden = true;
  stage = "idle";
  syncStart();
  el.countdown.textContent = countdown(MAX_READ_SECONDS);
  setStatus(deadInputMessage(reason));
  listMics();
}

/* A block of the recording. After Stop the blocks still waiting (captured before the press) are kept, and only kept. */
function onBlock(r, block) {
  if (r.dropped) return;
  r.lastSampleAt = performance.now();
  const cap = MAX_READ_SECONDS * r.rate;
  const keep = block.length <= cap - r.recording.frames ? block : block.subarray(0, cap - r.recording.frames);
  if (!keep.length) return;
  r.recording.push(keep);
  r.words.push(keep);
  if (rec !== r) return;
  const fault = trackFault(r.track) || r.guard.step(keep);
  if (fault) { deadInput(fault); return; }
  const m = r.meter.step(keep);
  el.levelFill.style.width = `${(levelFraction(m.level) * 100).toFixed(1)}%`;
  el.speaking.classList.toggle("on", m.speaking);
  el.tooQuiet.hidden = !m.tooQuiet;
  el.tooLoud.hidden = !m.tooLoud;
  el.countdown.textContent = countdown(MAX_READ_SECONDS - r.recording.frames / r.rate);
  if (r.recording.frames >= cap) stop();
}

async function stop() {
  if (!rec) return;
  const pressed = performance.now();
  // Whisper gives way: nothing of it runs until every Hear-it step is tuned (resumed below, or at the next Start).
  if (pool) pool.pause();
  const r = rec;
  rec = null;
  stage = "preparing";
  syncStart();
  unwatch(r);
  el.meter.hidden = true;
  // Every sample captured before the press, however many the browser still held.
  await r.capture.stop(pressed);
  r.stream.getTracks().forEach((t) => t.stop());
  if (r.recording.frames === 0) { finish(deadInputMessage("stalled")); listMics(); return; }

  setStatus("Preparing the recording…");
  let pcm;
  try {
    pcm = await r.recording.to16k();
  } catch {
    finish("This browser could not prepare the recording.");
    return;
  }
  r.recording.clear();
  // The words: only what was said since the counter's last cut is left to transcribe, and it starts now.
  const transcript = r.words.stop().then((text) => { if (text === null) pool = null; return text; });
  // The Hear-it steps first; then Whisper's last call (the pool resumes at hearReady); then every other step, once the
  // words are counted (or WORDS_BOUND_MS has passed, when Whisper is still downloading on a first visit).
  const hold = Promise.race([transcript, new Promise((resolve) => setTimeout(resolve, WORDS_BOUND_MS))]);
  // The measurement, the analysis, and the tuning as soon as the analysis lands, all at once.
  setStatus("Measuring your recording and marking every vibration of your voice…");
  const tune = {
    scales: guessTuning(15),
    states: Object.fromEntries(TUNED.map((k) => [k, Array.from({ length: 11 }, (_, i) => (i === 0 ? "tuned" : "guess"))])),
    reached: Object.fromEntries(TUNED.map((k) => [k, []])),
    locked: Object.fromEntries(TUNED.map((k) => [k, new Set([0])])),
    top: Object.fromEntries(TUNED.map((k) => [k, { top: 10, final: false }])),   // the last step offered (onTop)
    checked: Object.fromEntries(TUNED.map((k) => [k, {}])),                      // stop -> { result, volumeStd }: that step alone, measured
    exampleStop: {},                                                              // key -> the step Hear it plays, once known
    hearMs: null, readyMs: null,
  };
  let prep;
  try {
    prep = prepare(pcm, {
      newWorker, guess: tune.scales, hold,
      onStop: (key, stop, answer) => onTuned(tune, key, stop, answer),
      onChecked: (key, stop, c) => onChecked(tune, key, stop, c),
      onTop: (key, t) => onTop(tune, key, t),
      onProgress: (p) => showTuning(tune, p),
    });
    for (const k of TUNED) prep.exampleOf(k).then((stop) => { tune.exampleStop[k] = stop; if (lab && lab.tune === tune) updateSlider(k); });
  } catch (err) {
    if (pool) pool.resume();
    finish(`The analysis could not run in this browser (${err.message}).`);
    return;
  }
  // Whisper resumes at the earlier of every Hear-it step in and READY_BOUND_MS after Stop, so a slow Hear-it step can
  // never push the word count past WORDS_BOUND_MS.
  const whisper = pool;
  const resumeAt = new Promise((resolve) => setTimeout(resolve, Math.max(0, READY_BOUND_MS - (performance.now() - pressed))));
  Promise.race([prep.hearReady, resumeAt]).then(() => { if (whisper) { whisper.setLimit(Infinity); whisper.resume(); } });
  tune.prep = prep;
  let result, analysis;
  try {
    [result, analysis] = await Promise.all([prep.measured, prep.analyzed]);
  } catch (err) {
    prep.terminate();
    finish(`The analysis could not run in this browser (${err.message}).`);
    return;
  }
  // The gate: every check, in order; the first that fails is the reason given. The verdict, with every input, goes
  // out as an event on the page (nothing listens in the published page; the development server's save does).
  const checks = gateChecks(pcm.length, result, analysis);
  const refused = gateVerdict(checks);
  window.dispatchEvent(new CustomEvent("voicelab:judged", { detail: { pcm, rate: SR, captureRate: r.rate, result, gate: analysis.gate || null, analysisReason: analysis.ok ? null : analysis.reason, checks, verdict: refused } }));
  if (refused) { prep.terminate(); finish(gateMessage(refused)); return; }
  prep.hearReady.then((r) => { tune.hearMs = r.ms; showTuning(tune); });
  prep.ready.then((r) => { tune.readyMs = r.ms; showTuning(tune); }).catch(() => {});
  openLab(pcm, result, analysis, tune, transcript);
}

function finish(message) {
  stage = "idle";
  syncStart();
  setStatus(message);
  el.countdown.textContent = countdown(MAX_READ_SECONDS);
}

/* ---------- Whisper (as on the Voice page) ---------- */

/* Two Whisper workers: the first transcribes the chunks as they are cut; the second loads once the first has (from the
   browser's cache, so the model is downloaded once), and the stretch left at Stop goes to whichever is free, so it
   never waits behind a chunk. */
let pool = null;

function startWhisper() {
  if (pool) { pool.setLimit(1); pool.resume(); return; }
  const first = loadWhisper();
  // One chunk at a time while you read; every worker after Stop (stop() lifts the limit).
  pool = whisperPool([first], { respawn: () => loadWhisper(true), limit: 1 });
  const mine = pool;
  first.then(() => { if (pool === mine) mine.add(loadWhisper(true)); }, () => {});
}

const whisperCall = (pcm) => (pool ? pool.call(pcm) : Promise.reject(new Error("Whisper is not running")));

/* A loaded Whisper worker; the first one shows its download. */
function loadWhisper(second = false) {
  if (!second) { el.model.hidden = false; el.modelBar.value = 0; }
  const worker = new Worker("js/voice-whisper-worker.js", { type: "module" });
  const files = new Map();
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (data.type === "progress" && !second) {
        files.set(data.file, { loaded: data.loaded || 0, total: data.total || 0 });
        let loaded = 0, total = 0;
        for (const f of files.values()) { loaded += f.loaded; total += f.total; }
        const of = Math.max(total, MODEL_BYTES);
        el.modelBar.value = loaded / of;
        el.modelText.textContent = `Downloading Whisper: ${mb(loaded)} of ${mb(of)} for the model, then ${mb(RUNTIME_BYTES)} for the runtime it runs on.`;
      } else if (data.type === "loaded") {
        if (!second) el.model.hidden = true;
        resolve(worker);
      } else if (data.type === "error") {
        worker.terminate();
        reject(new Error(data.error));
      }
    };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || "the worker failed")); };
    worker.postMessage({ type: "load" });
  });
}


/* ---------- workers ---------- */

const newWorker = () => new Worker("js/voice-lab-worker.js", { type: "module" });

/* One request, one answer, on a worker that does one thing at a time: resolves on the answer of type `expect`
   (and, when the request has an id, that id), ignoring anything else the worker says, such as "ready". */
function ask(worker, message, expect, transfer = [], onProgress = null) {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (message.id !== undefined && data.id !== undefined && data.id !== message.id) return;
      if (data.type === "progress") { if (onProgress) onProgress(data.fraction); return; }
      if (data.type === "error") reject(new Error(data.error));
      else if (data.type === expect) resolve(data);
    };
    worker.onerror = (e) => reject(new Error(e.message || "the worker failed"));
    worker.postMessage(message, transfer);
  });
}

/* ---------- the lab ---------- */

let lab = null;   // everything about the recording on show; null when there is none

function openLab(pcm, result, analysis, tune, transcript) {
  if (player.ctx) player.forget();
  const stops = neutralStops();
  lab = {
    pcm, result, analysis, stops, tune, prep: tune.prep,
    transcript: undefined,   // undefined while Whisper counts; then the words, or null when it could not run
    transcriptIn: transcript,   // the promise of them
    tuning: tune.scales, tuned: tune.states, tuneReached: tune.reached, locked: tune.locked,
    top: tune.top, checked: tune.checked, exampleStop: tune.exampleStop,
    tuneWaiters: [],
    renderWorker: null, measureWorker: null, exampleWorker: null,
    rendered: null,          // { audio, warp, stops } the last good render
    renderSeq: 0, pending: null, rendering: false, renderingStops: null,
    examples: {},            // key -> { audio, warp, stop }: the slider's example step, rendered once (its steps are locked)
    exampleMeasured: {},     // key -> { result, volumeStd }: that example measured (the tuned sliders' come from their check)
    played: null,            // { key } after Hear it, until a slider moves: the card's Played sentence
    exampleJobs: [],         // examples waiting for the render worker, ahead of the version on show
    measured: null,          // { result, stops } for the render on show, or null while it is being measured
    measureSeq: 0, measuring: false, measureNext: null,
  };
  const mine = lab;
  lab.renderWorker = startWorker();
  lab.measureWorker = newWorker();
  buildSliders();
  stage = "lab";
  syncStart();
  el.lab.hidden = false;
  showWords();
  transcript.then((text) => {
    if (lab !== mine) return;
    mine.transcript = text;
    showWords();
    showTuning(mine.tune);
    if (text === null) { el.model.hidden = true; renderTable(); SLIDERS.forEach((s) => updateSlider(s.key)); return; }
    // The words added to the recording's measurement, as measureVoice adds them: only the word rate changes. Then
    // the version on show is measured again with them.
    mine.result = withWords(mine.result, text, mine.analysis, labTools);
    renderTable();
    SLIDERS.forEach((s) => updateSlider(s.key));
    if (mine.rendered) measureRender(mine.rendered);
    // The examples of the sliders that are not tuned, measured one after another now the words are in (a Hear it
    // pressed before then measures its own at once).
    measureExamples(mine);
  });
  setStatus(`Ready. Your recording is ${(pcm.length / SR).toFixed(0)} s long. Press Hear it on any slider below, or move one.`);
  updateChanged();
  renderTable();
  showTuning(tune);
  // The first build (every slider as recorded) waits for the Hear-it steps, so it takes no core from them; Hear it or
  // a slider moved before then builds at once, as always.
  tune.prep.hearReady.then(() => { if (lab === mine && !mine.rendered && !mine.rendering && !mine.pending) requestRender(); });
  el.lab.scrollIntoView({ behavior: "smooth", block: "start" });
}

function showWords() {
  el.wordsNote.textContent = lab.transcript === undefined
    ? "Whisper is still counting your words, so the word rate’s number shows in a moment. Every slider plays now, Word rate included."
    : lab.transcript === null
      ? "Whisper could not run in this browser, so the word rate is not available. Everything else still works."
      : "The word rate of every version is counted from the words Whisper heard in your recording: none of the sliders changes your words, only how they sound.";
}

function closeLab() {
  if (!lab) return;
  lab.renderWorker.terminate();
  lab.measureWorker.terminate();
  if (lab.exampleWorker) lab.exampleWorker.terminate();
  lab.prep.terminate();
  lab = null;
  el.lab.hidden = true;
  el.sliders.replaceChildren();
  el.tableBody.replaceChildren();
  el.tuningStatus.textContent = "";
  el.renderStatus.textContent = "";
}

/* A render worker holding this recording and its analysis. */
function startWorker() {
  const w = newWorker();
  w.postMessage({ type: "init", pcm: lab.pcm, analysis: lab.analysis });
  return w;
}

/* ---------- tuning ---------- */

/* Each tuned slider's step is in one state: "guess" (not tuned yet: it is never played), "tuned" (tuned on the whole
   recording), "unreachable" (the
   measurement stops following there) or "untuned" (its tuning failed: it plays the guess). A step that has been
   played is locked: no later answer changes it, so a reading on show never changes under the visitor. */
function onTuned(tune, key, stop, answer) {
  if (tune.locked[key].has(stop)) return;
  tune.scales[key][stop] = answer.scale;
  tune.reached[key][stop] = answer.reached;
  tune.states[key][stop] = answer.failed ? "untuned" : !answer.reachable ? "unreachable" : "tuned";
  if (lab && lab.tune === tune) { settleWaiters(); updateSlider(key); }
}

/* A step measured alone (prepare's check): its card can show that measurement for it. */
function onChecked(tune, key, stop, c) {
  tune.checked[key][stop] = { result: c.result, volumeStd: c.volumeStd, scale: c.scale };
  if (lab && lab.tune === tune) updateSlider(key);
}

/* WHERE A TUNED SLIDER ENDS on this recording: steps the measurement cannot follow are not offered. The slider stops
   at its last step, and a slider sitting past it comes back to it (and that step is reached, as any step moved to). */
function onTop(tune, key, t) {
  tune.top[key] = { top: t.top, final: t.final };
  if (!lab || lab.tune !== tune) return;
  const ex = lab.examples[key];
  if (ex && ex.stop > t.top) delete lab.examples[key];
  if (lab.stops[key] > t.top) {
    setStops({ ...lab.stops, [key]: t.top });
    requestRender();
  } else updateSlider(key);
}
const topOf = (key) => (TUNED.includes(key) && lab ? lab.top[key].top : 10);
/* The step a slider's Hear it plays: its Hear-it step, or on a tuned slider, the step prepare settles on (null until
   then). */
const exampleStopOf = (key) => (TUNED.includes(key) ? (lab.exampleStop[key] ?? null) : sliderByKey[key].hear);

function showTuning(tune, p = tune.prep ? tune.prep.progress() : { done: 0, total: 1 }) {
  if (!lab || lab.tune !== tune) return;
  el.tuneBar.hidden = tune.readyMs !== null;
  el.tuneBar.value = p.done / p.total;
  el.tuningStatus.textContent = tune.readyMs === null
    ? tune.hearMs === null
      ? `Tuning the sliders to your voice, Hear it first: ${p.done} of ${p.total} steps.`
      : lab.transcript === undefined
        ? "Every Hear it is tuned to your voice, on your whole recording. The other steps follow once Whisper has counted your words."
        : `Every Hear it is tuned to your voice, on your whole recording. Tuning the other steps: ${p.done} of ${p.total}.`
    : "Every slider is tuned to your voice, on your whole recording.";
}

/* A step's first answer. */
function whenTuned(key, stop) {
  if (!TUNED.includes(key) || lab.tuned[key][stop] !== "guess") return Promise.resolve();
  return new Promise((resolve) => lab.tuneWaiters.push({ key, stop, resolve }));
}
function settleWaiters(finished = null) {
  if (!lab) return;
  lab.tuneWaiters = lab.tuneWaiters.filter((w) => {
    if (w.key === finished || lab.tuned[w.key][w.stop] !== "guess") { w.resolve(); return false; }
    return true;
  });
}

/* ---------- rendering ---------- */

/* Asks for a render of the current stops. A step not tuned yet goes first on its worker, and the render waits for it
   (never longer than the bound); then every step in the render is locked. Requests made while one runs are folded
   into the next. */
async function requestRender() {
  if (!lab) return;
  const mine = lab;
  // Every tuned slider's step is reached: one not tuned yet is solved now, on a worker of its own, and checked.
  for (const k of TUNED) if (mine.stops[k] > 0) mine.prep.reach(k, mine.stops[k]);
  const waiting = TUNED.filter((k) => mine.tuned[k][mine.stops[k]] === "guess");
  if (waiting.length) {
    el.renderStatus.textContent = `Tuning ${waiting.map((k) => sliderByKey[k].title.toLowerCase()).join(" and ")} to your voice first…`;
    await Promise.race([Promise.all(waiting.map((k) => whenTuned(k, mine.stops[k]))), new Promise((r) => setTimeout(r, REACH_BOUND_MS))]);
    if (lab !== mine) return;
    el.renderStatus.textContent = "";
    untunedIfStillGuess(mine, mine.stops);
  }
  for (const k of TUNED) mine.locked[k].add(mine.stops[k]);
  lab.pending = { stops: { ...lab.stops }, tuning: structuredClone(lab.tuning) };
  if (!lab.rendering) runRender();
  return new Promise((resolve) => { (lab.renderWaiters = lab.renderWaiters || []).push(resolve); });
}

async function runRender() {
  const mine = lab;
  if (!mine || (!mine.pending && !mine.exampleJobs.length)) return;
  const example = mine.exampleJobs.shift() || null;
  const job = example || mine.pending;
  if (!example) mine.pending = null;
  mine.rendering = true;
  mine.renderingStops = example ? null : job.stops;
  const id = ++mine.renderSeq;
  const bound = RENDER_BOUND_MS * Math.max(1, mine.pcm.length / SR / 60);
  const t0 = performance.now();
  el.renderProgress.hidden = false;
  el.renderBar.value = 0;
  el.renderText.textContent = example ? "Building the example…" : "Building the changed version…";
  let outcome;
  const worker = mine.renderWorker;
  const giveUp = new Promise((resolve) => setTimeout(() => resolve({ late: true }), WORKER_GIVE_UP_MS));
  const overBound = setTimeout(() => {
    if (lab === mine && mine.renderSeq === id && !example) {
      el.renderStatus.textContent = "That change is taking longer to build than it should on this device, so you are still hearing the last version. I will keep trying.";
    }
  }, bound);
  try {
    outcome = await Promise.race([
      ask(worker, { type: "render", id, stops: job.stops, tuning: job.tuning }, "rendered", [], (f) => { if (lab === mine) el.renderBar.value = f; }),
      giveUp,
    ]);
  } catch (err) {
    outcome = { error: err.message };
  }
  clearTimeout(overBound);
  if (lab !== mine) { if (example) example.resolve(null); return; }
  const took = performance.now() - t0;
  if (example) {
    if (outcome.late || outcome.error) {
      if (outcome.late) { worker.terminate(); mine.renderWorker = startWorker(); }
      el.renderStatus.textContent = "That example could not be built on this device. Move the slider instead to hear a step.";
      example.resolve(null);
    } else example.resolve({ audio: outcome.audio, warp: outcome.warp, stops: job.stops });
  } else if (outcome.late || outcome.error) {
    // Never hang: the stuck worker is replaced, the last good render stays.
    worker.terminate();
    mine.renderWorker = startWorker();
    el.renderStatus.textContent = outcome.late
      ? "That change could not be built in time on this device, so you are still hearing the last version. Try a smaller change, or a shorter recording."
      : `That change could not be built (${outcome.error}), so you are still hearing the last version.`;
  } else if (took > bound) {
    el.renderStatus.textContent = `That change took ${(took / 1000).toFixed(1)} s to build, longer than the ${(bound / 1000).toFixed(1)} s I allow, so I kept the last version you heard. Move the slider again to retry.`;
  } else {
    el.renderStatus.textContent = "";
    const swapping = player.which === "distorted" && player.source;
    const at = swapping ? player.position() : null;
    mine.rendered = { audio: outcome.audio, warp: outcome.warp, stops: job.stops, tuning: job.tuning };
    player.setDistorted(outcome.audio, outcome.warp);
    if (swapping) player.seekDistorted(at);
    measureRender(mine.rendered);
  }
  el.renderProgress.hidden = true;
  mine.rendering = false;
  mine.renderingStops = null;
  if (mine.pending || mine.exampleJobs.length) runRender();
  else { (mine.renderWaiters || []).forEach((r) => r()); mine.renderWaiters = []; }
}

/* ---------- measuring each render ---------- */

/* One measurement at a time on the measuring worker; a render that arrives meanwhile waits, and only the latest
   waiting one is measured. A measurement is shown only while its render is the one on show. The version built
   as recorded when the lab opens is measured once the words are counted, not before: a measurement takes a core
   for seconds, and until then Whisper's last call and the Hear-it steps need every core (a version you ask for is
   measured at once). */
function measureRender(rendered) {
  const mine = lab;
  mine.measured = null;
  renderTable();
  SLIDERS.forEach((s) => updateSlider(s.key));
  if (mine.transcript === undefined && sameStops(rendered.stops, neutralStops())) return;   // transcript.then measures it
  // One tuned slider moved alone: that step's check measures exactly this render (prepare reaches it, the same
  // settings, the same scale), so it is not measured twice; the words go in as measureVoice adds them (withWords).
  const moved = changedKeys(rendered.stops);
  const k = moved.length === 1 && TUNED.includes(moved[0]) ? moved[0] : null;
  if (k && rendered.tuning[k][rendered.stops[k]] === (mine.checked[k][rendered.stops[k]] || { scale: rendered.tuning[k][rendered.stops[k]] }).scale) {
    const stop = rendered.stops[k];
    mine.prep.reach(k, stop).then(() => {
      if (lab !== mine || mine.rendered !== rendered) return;
      const c = mine.checked[k][stop];
      if (!c || c.scale !== rendered.tuning[k][stop]) { measureByWorker(mine, rendered); return; }
      const result = typeof mine.transcript === "string" ? withWords(c.result, mine.transcript, mine.analysis, labTools) : c.result;
      mine.measured = { result, stops: rendered.stops, volumeStd: c.volumeStd };
      renderTable();
      SLIDERS.forEach((s) => updateSlider(s.key));
    });
    return;
  }
  measureByWorker(mine, rendered);
}

function measureByWorker(mine, rendered) {
  mine.measureNext = rendered;
  // The newest render is the one on show: a measurement of an older one still running is dropped, worker and all,
  // so the number beside a slider just reached is never queued behind one nobody will see.
  if (mine.measuring) {
    mine.measureWorker.terminate();
    mine.measureWorker = newWorker();
    mine.measuring = false;
  }
  runMeasure(mine);
}

async function runMeasure(mine) {
  const rendered = mine.measureNext;
  mine.measureNext = null;
  if (!rendered) return;
  mine.measuring = true;
  const id = ++mine.measureSeq;
  const worker = mine.measureWorker;
  let data = null;
  try {
    // A copy goes to the measuring worker; the player keeps its own.
    data = await ask(worker, { type: "measure", id, audio: rendered.audio.slice(), transcript: mine.transcript }, "measured");
  } catch (err) {
    if (lab === mine && mine.rendered === rendered) el.renderStatus.textContent = `The measurement of this version could not run (${err.message}).`;
  }
  if (mine.measureWorker !== worker) return;   // dropped for a newer render
  mine.measuring = false;
  if (lab !== mine) return;
  if (data && mine.rendered === rendered) {
    mine.measured = { result: data.result, stops: rendered.stops, volumeStd: data.volumeStd };
    renderTable();
    SLIDERS.forEach((s) => updateSlider(s.key));
  }
  if (mine.measureNext) runMeasure(mine);
}

/* ---------- sliders ---------- */

/* The lab's precision, where it differs from the Voice page's: jitter to 0.1 % (shownText), where the Voice page
   shows 0.01 %. The table, the slider cards and the notes all show it so; voice.html is unchanged. */
const LAB_FORMAT = { "voiceQuality.jitter": (v) => shownText("jitter", v) };
const LAB_METRICS = METRICS.map((m) => (LAB_FORMAT[m.key] ? { ...m, format: LAB_FORMAT[m.key] } : m));
const valueAt = (result, m) => m.path.reduce((o, k) => (o == null ? o : o[k]), result.metrics);
function labCards(result, words) {
  return resultCards(result, words).map((c, i) => {
    const m = LAB_METRICS[i];
    const v = LAB_FORMAT[m.key] && c.state === "value" ? valueAt(result, m) : null;
    return Number.isFinite(v) ? { ...c, value: m.format(v) } : c;
  });
}
const metricOf = (key) => LAB_METRICS.find((m) => m.key === key);

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
}

function buildSliders() {
  el.sliders.replaceChildren();
  for (const s of SLIDERS) {
    const m = metricOf(s.metric);
    const card = node("article", "card lab-slider");
    card.dataset.key = s.key;
    card.append(node("h3", null, s.title));
    card.append(node("p", "lab-plain", s.plain));
    const measures = node("p", "lab-measures");
    measures.append(node("strong", null, "What it measures. "), s.measures);
    card.append(measures);
    const listen = node("p", "lab-listen");
    listen.append(node("strong", null, "Listen for. "), s.listen);
    card.append(listen);

    const id = `slider-${s.key}`;
    const input = node("input");
    Object.assign(input, { type: "range", id, min: "0", max: "10", step: "1", value: String(s.neutral) });
    input.setAttribute("list", "lab-stops");
    input.setAttribute("aria-describedby", `${id}-stop`);
    const label = node("label", "lab-slider-label");
    label.htmlFor = id;
    label.textContent = `${s.title}, step`;
    label.className = "visually-hidden";
    const stop = node("p", "lab-stop");
    stop.id = `${id}-stop`;
    stop.setAttribute("aria-live", "polite");
    const ends = node("p", "lab-ends");
    ends.append(node("span", "lab-end-0"), node("span", "lab-end-10"));
    card.append(label, input, ends, stop);
    card.append(node("p", "lab-measured"));
    card.append(node("p", "lab-tune-note"));

    const hear = node("button", "btn lab-hear", "Hear it");
    hear.type = "button";
    hear.addEventListener("click", () => hearIt(s.key));
    // Reset: this slider back to as recorded, the others left where they are.
    const reset = node("button", "btn lab-hear lab-reset-one", "Reset");
    reset.type = "button";
    reset.setAttribute("aria-label", `Reset ${s.title.toLowerCase()} to as recorded`);
    reset.addEventListener("click", () => resetOne(s.key));
    const actions = node("div", "lab-card-actions");
    actions.append(hear, reset);
    card.append(actions);
    // What Hear it will play, as two readings; the half playing is highlighted (syncPlayer).
    const line = node("p", "lab-transform");
    line.append(node("span", "lab-yours"), " → ", node("span", "lab-changed-half"));
    card.append(line);
    // Where this slider ends on this recording, and why, when that is short of step 10.
    card.append(node("p", "lab-end-note"));
    // What Hear it played, in plain words.
    const played = node("p", "lab-played");
    played.setAttribute("aria-live", "polite");
    card.append(played);

    const more = node("details", "lab-more");
    more.append(node("summary", null, "From the Voice page"));
    more.append(node("p", null, m.definition));
    const why = node("p");
    why.append(node("strong", null, "Why it matters. "), m.why);
    more.append(why);
    card.append(more);

    input.addEventListener("input", () => { lab.stops[s.key] = Number(input.value); clearPlayed(); updateSlider(s.key); updateChanged(); });
    input.addEventListener("change", () => { lab.stops[s.key] = Number(input.value); clearPlayed(); updateSlider(s.key); updateChanged(); renderTable(); requestRender(); });
    el.sliders.append(card);
    updateSlider(s.key);
  }
  if (!document.getElementById("lab-stops")) {
    const list = node("datalist");
    list.id = "lab-stops";
    for (let i = 0; i <= 10; i++) { const o = node("option"); o.value = String(i); list.append(o); }
    document.body.append(list);
  }
}

const COUNTING = "counting your words…";
const MEASURING = "measuring…";

/* The readings for a slider's metric, as the Voice page's cards state them: { recorded, measured } strings. */
function readingsFor(metricKey) {
  const i = METRICS.findIndex((m) => m.key === metricKey);
  if (metricKey === "cadence.wpm" && lab.transcript === undefined) return { recorded: COUNTING, measured: COUNTING };
  const words = { wordsAvailable: lab.transcript !== null };
  const shown = (c) => (c.state === "value" ? `${c.value}${c.unit && !c.unit.startsWith("(") ? ` ${c.unit}` : ""}` : c.value);
  const measured = lab.measured && sameStops(lab.measured.stops, lab.stops) ? lab.measured : null;
  const recCard = labCards(lab.result, words)[i];
  const outCard = measured ? labCards(measured.result, words)[i] : null;
  return {
    recorded: fine(metricKey, recCard, lab.analysis.recorded.volumeStd) ?? shown(recCard),
    measured: outCard ? fine(metricKey, outCard, measured.volumeStd) ?? shown(outCard) : null,
  };
}

/* Loudness variation to 0.01 dB (SPREAD_DIGITS), from the metric's unrounded reading, where the Voice page shows 0.1:
   low on the slider its targets step by as little as 0.01 dB, so at 0.1 neighbouring steps showed the same number.
   null for every other reading, or when the card is not a value (floored, withheld). */
const SPREAD_KEY = "volume.std_dev";
const fineDb = (x) => `${x.toFixed(SPREAD_DIGITS)} dB`;
function fine(metricKey, card, unrounded) {
  return metricKey === SPREAD_KEY && card && card.state === "value" && Number.isFinite(unrounded) ? fineDb(unrounded) : null;
}

const sameStops = (a, b) => SLIDERS.every((s) => a[s.key] === b[s.key]);

function updateSlider(key) {
  if (!lab) return;
  const s = sliderByKey[key];
  const card = el.sliders.querySelector(`[data-key="${key}"]`);
  if (!card) return;
  const stop = lab.stops[key];
  const input = card.querySelector("input");
  const top = topOf(key);
  if (Number(input.max) !== top) input.max = String(top);
  if (Number(input.value) !== stop) input.value = String(stop);
  input.disabled = top === 0;
  const label = stopLabel(s, stop, { recorded: recordedReading(key), reading: stop === s.neutral ? null : settingReading(key) });
  const small = label.added ? `${label.added} · step ${stop} (as recorded is step ${s.neutral})` : `step ${stop}${stop === s.neutral ? "" : ` (as recorded is step ${s.neutral})`}`;
  card.querySelector(".lab-stop").replaceChildren(label.main, node("small", "lab-added", small));
  card.querySelector(".lab-end-0").textContent = `0: ${endText(key, 0)}`;
  card.querySelector(".lab-end-10").textContent = `${top}: ${endText(key, top)}`;
  card.querySelector(".lab-end-note").textContent = endNote(key);
  card.classList.toggle("lab-changed-card", stop !== s.neutral);
  card.querySelector(".lab-reset-one").disabled = stop === s.neutral;
  card.querySelector(".lab-hear:not(.lab-reset-one)").disabled = top === 0 && stop === s.neutral;
  const line = lineFor(key);
  card.querySelector(".lab-yours").textContent = line.yours;
  card.querySelector(".lab-changed-half").textContent = line.changed;
  card.querySelector(".lab-played").textContent = lab.played && lab.played.key === key ? playedText(key, line) : "";

  const r = readingsFor(s.metric);
  const out = card.querySelector(".lab-measured");
  out.replaceChildren();
  out.append(node("strong", null, "Measured: "));
  if (r.measured !== null) out.append(r.measured);
  else out.append(node("span", "lab-pending", lab.rendered ? "measuring…" : "waiting for the first build…"));
  out.append(node("span", "lab-was", ` (as recorded: ${r.recorded})`));

  const note = card.querySelector(".lab-tune-note");
  note.textContent = "";
  if (TUNED.includes(key) && stop > 0) {
    const state = lab.tuned[key][stop];
    if (state === "guess") note.textContent = "Tuning this step to your voice; it plays as soon as it is ready.";
    else if (state === "untuned") note.textContent = "I could not tune this step to your voice, so you hear my first guess, and the measurement says what it reads.";
  }
}

/* THE CARD'S READINGS: one source for the slider's label, the line under Hear it and the Played sentence. The first
   is the recording's own reading; the second is always the MEASURED reading of the render that plays: the visitor's
   setting (the render on show, measured; or that step alone, when it is the only slider moved, measured by its
   check, the same render), or the slider's example. "tuning…" while that step is not tuned, "measuring…" until the
   render is measured, never a target in its place. */
const TUNING = "tuning…";
const metricValue = (result, key) => key.split(".").reduce((o, k) => (o == null ? o : o[k]), result.metrics);
function recordedReading(key) {
  const s = sliderByKey[key];
  if (s.metric === "cadence.wpm" && lab.transcript === undefined) return COUNTING;
  const v = metricValue(lab.result, s.metric);
  if (!Number.isFinite(v)) return readingsFor(s.metric).recorded;   // floored or withheld: the Voice page's words
  return readingText(s.metric, s.metric === SPREAD_KEY ? lab.analysis.recorded.volumeStd : v);
}
/* A measurement ({ result, volumeStd }) as the card writes it; where measureVoice withheld the reading, the Voice
   page's words for that. */
function measuredReading(key, m) {
  const s = sliderByKey[key];
  const text = measuredText(s.metric, m.result, m.volumeStd);
  if (text !== null) return text;
  const i = METRICS.findIndex((x) => x.key === s.metric);
  return labCards(m.result, { wordsAvailable: lab.transcript !== null })[i].value;
}
/* The visitor's setting, measured. */
function settingReading(key) {
  const stop = lab.stops[key];
  if (TUNED.includes(key)) {
    const state = lab.tuned[key][stop];
    if (state === "guess") return TUNING;
    if (state === "untuned") return "not tuned";
  }
  if (key === "rate" && lab.transcript === undefined) return COUNTING;
  if (lab.measured && sameStops(lab.measured.stops, lab.stops)) return measuredReading(key, lab.measured);
  if (TUNED.includes(key) && changedKeys(lab.stops).every((k) => k === key) && lab.checked[key][stop]) return measuredReading(key, lab.checked[key][stop]);
  return MEASURING;
}
/* The slider's example, measured. */
function exampleReading(key) {
  const stop = exampleStopOf(key);
  if (TUNED.includes(key)) {
    if (stop === null || lab.tuned[key][stop] === "guess") return TUNING;
    const c = lab.checked[key][stop];
    return c ? measuredReading(key, c) : MEASURING;
  }
  if (key === "rate" && lab.transcript === undefined) return COUNTING;
  const m = lab.exampleMeasured[key];
  return m ? measuredReading(key, m) : MEASURING;
}
/* A slider's ends: as recorded, or the change that end makes. Readings are the label's, once a step is set. */
const endText = (key, stop) => (stop === sliderByKey[key].neutral ? "as recorded" : addedText(sliderByKey[key], stop));
/* Why a tuned slider ends before step 10 on this recording. */
function endNote(key) {
  if (!TUNED.includes(key)) return "";
  const top = topOf(key);
  if (top >= 10) return "";
  if (top === 0) return "On your recording my measurement can’t follow this slider at any step, so I don’t offer it: a step I can’t measure would only be a guess.";
  return `On your recording this slider stops at step ${top}: past it, my measurement can no longer follow your voice, so I don’t offer steps I can’t measure.`;
}

/* The line under Hear it (hearLine): yours, the recording's reading; then changed, the measured reading of what plays
   after it: the example at as recorded, the visitor's setting once moved. */
function lineFor(key) {
  const s = sliderByKey[key];
  const example = lab.stops[key] === s.neutral;
  const yours = recordedReading(key);
  const changed = example ? exampleReading(key) : settingReading(key);
  return { ...hearLine(yours, changed), example, yoursValue: yours, changedValue: changed };
}

/* What Hear it played, in words, from the same readings as the line: whether the changed version was the example or
   the visitor's setting. */
function playedText(key, line) {
  const s = sliderByKey[key];
  if (line.example) return `Played: your recording (${line.yoursValue}), then the example (${line.changedValue}). Your slider has not moved.`;
  const changed = changedKeys(lab.stops).filter((k) => k !== key);
  const others = changed.length ? `, with ${changed.map((k) => sliderByKey[k].title.toLowerCase()).join(", ")} as you set ${changed.length > 1 ? "them" : "it"}` : "";
  return `Played: your recording (${line.yoursValue}), then your setting (${line.changedValue})${others}. ${s.title} is where you set it.`;
}
function showPlayed(key) {
  lab.played = { key };
  SLIDERS.forEach((s) => updateSlider(s.key));
}
function clearPlayed() {
  if (lab) lab.played = null;
  el.sliders.querySelectorAll(".lab-played").forEach((p) => { p.textContent = ""; });
}

/* A tuned step a render could not wait for any longer plays its guess: from then on it says "not tuned", never a
   number it may not reach. */
function untunedIfStillGuess(mine, stops) {
  for (const k of TUNED) {
    if (mine.tuned[k][stops[k]] === "guess") {
      mine.tuned[k][stops[k]] = "untuned";
      updateSlider(k);
    }
  }
}

/* The example of a slider that is not tuned, rendered and measured once, on a worker of its own (the tuned sliders'
   examples are measured by their check). The word rate's waits for the words. One at a time; a Hear it pressed
   asks for its own at once. */
const exampleMeasuring = new Map();
function exampleMeasure(key) {
  const mine = lab;
  if (TUNED.includes(key)) return Promise.resolve(null);
  if (mine.exampleMeasured[key]) return Promise.resolve(mine.exampleMeasured[key]);
  if (exampleMeasuring.has(mine) && exampleMeasuring.get(mine).has(key)) return exampleMeasuring.get(mine).get(key);
  if (!exampleMeasuring.has(mine)) exampleMeasuring.set(mine, new Map());
  const p = (async () => {
    const example = await renderExample(key, hearPlan(neutralStops(), key).stops);
    if (!example || lab !== mine) return null;
    if (key === "rate" && mine.transcript === undefined) await mine.transcriptIn;
    if (lab !== mine) return null;
    if (!mine.exampleWorker) mine.exampleWorker = newWorker();
    const w = mine.exampleWorker;
    const run = (mine.exampleChain || Promise.resolve()).then(() => ask(w, { type: "measure", id: ++mine.measureSeq, audio: example.audio.slice(), transcript: mine.transcript ?? null }, "measured"));
    mine.exampleChain = run.catch(() => null);
    try {
      const data = await run;
      if (lab === mine) { mine.exampleMeasured[key] = { result: data.result, volumeStd: data.volumeStd }; updateSlider(key); }
      return mine.exampleMeasured[key];
    } catch {
      return null;
    }
  })();
  exampleMeasuring.get(mine).set(key, p);
  return p;
}
function measureExamples(mine) {
  (async () => {
    for (const s of SLIDERS) {
      if (TUNED.includes(s.key)) continue;
      if (lab !== mine) return;
      await exampleMeasure(s.key);
    }
  })();
}

function updateChanged() {
  if (!lab) return;
  el.changed.textContent = changedText(lab.stops);
  el.reset.disabled = changedKeys(lab.stops).length === 0;
}

function setStops(stops) {
  lab.stops = { ...stops };
  clearPlayed();
  SLIDERS.forEach((s) => updateSlider(s.key));
  updateChanged();
  renderTable();   // new targets at once; the measured column waits ("…") for a measurement of these stops
}

/* HEAR IT NEVER MOVES A SLIDER (hearPlan). Away from as recorded: your recording, then the version as every slider is
   set now. At as recorded: your recording, then this slider's example step with only this slider changed, rendered
   on its own (renderExample) and said in words on the card. */
async function hearIt(key) {
  if (!lab) return;
  const mine = lab;
  const s = sliderByKey[key];
  stopPlayback();
  clearPlayed();
  let exampleStop = exampleStopOf(key);
  if (mine.stops[key] === s.neutral && exampleStop === null) {
    // Its example is not settled yet: its Hear-it step, reached now (solved first, then checked).
    mine.prep.reach(key, s.hear);
    exampleStop = await mine.prep.exampleOf(key);
    if (lab !== mine) return;
  }
  const plan = hearPlan(mine.stops, key, exampleStop ?? s.hear);
  if (plan.example) {
    if (exampleStop === 0) return;   // no step of it can be measured on this recording
    if (TUNED.includes(key)) mine.prep.reach(key, exampleStop);
    const example = await renderExample(key, plan.stops);
    if (!example || lab !== mine || mine.stops[key] !== s.neutral) return;   // failed, or the slider moved meanwhile
    player.playBoth(example, key);
    showPlayed(key);
    exampleMeasure(key);
    return;
  }
  if (!mine.rendered || !sameStops(mine.rendered.stops, plan.stops)) {
    if (mine.rendering && mine.renderingStops && sameStops(mine.renderingStops, plan.stops) && !mine.pending) {
      await new Promise((resolve) => { (mine.renderWaiters = mine.renderWaiters || []).push(resolve); });
    } else await requestRender();
  }
  if (lab !== mine || !mine.rendered || !sameStops(mine.rendered.stops, mine.stops)) return;   // failed, or moved meanwhile
  player.playBoth(null, key);
  showPlayed(key);
}

/* A slider's example step, rendered once: its tuned steps wait for their tuning as any render does, and are locked
   once played. Resolves with { audio, warp }, or null if it could not be built. */
async function renderExample(key, stops) {
  const mine = lab;
  if (mine.examples[key] && sameStops(mine.examples[key].stops, stops)) return mine.examples[key];
  const waiting = TUNED.filter((k) => mine.tuned[k][stops[k]] === "guess");
  if (waiting.length) {
    waiting.forEach((k) => mine.prep.reach(k, stops[k]));
    el.renderStatus.textContent = `Tuning ${waiting.map((k) => sliderByKey[k].title.toLowerCase()).join(" and ")} to your voice first…`;
    await Promise.race([Promise.all(waiting.map((k) => whenTuned(k, stops[k]))), new Promise((r) => setTimeout(r, REACH_BOUND_MS))]);
    if (lab !== mine) return null;
    el.renderStatus.textContent = "";
    untunedIfStillGuess(mine, stops);
  }
  for (const k of TUNED) mine.locked[k].add(stops[k]);
  const outcome = await new Promise((resolve) => {
    mine.exampleJobs.push({ stops: { ...stops }, tuning: structuredClone(mine.tuning), resolve });
    if (!mine.rendering) runRender();
  });
  if (outcome && lab === mine) mine.examples[key] = outcome;
  return outcome;
}

function resetAll() {
  if (!lab) return;
  setStops(neutralStops());
  requestRender();
}

/* One card's Reset: as when its slider is moved back by hand, so the label, the Changed line, the table and the
   render follow. */
function resetOne(key) {
  if (!lab) return;
  setStops(resetStop(lab.stops, key));
  requestRender();
}

/* ---------- the table ---------- */

function renderTable() {
  if (!lab) return;
  const words = { wordsAvailable: lab.transcript !== null };
  const shownMeasured = lab.measured && sameStops(lab.measured.stops, lab.stops) ? lab.measured.result : null;
  const targets = targetsOf(lab.result.metrics, lab.analysis, lab.stops, labTools, lab.tuning);
  const rows = tableRows(lab.result, shownMeasured, targets, LAB_METRICS, labCards, words);
  // Loudness variation to 0.01 dB (fine).
  const spread = rows.find((r) => r.key === SPREAD_KEY);
  const fineRow = readingsFor(SPREAD_KEY);
  spread.recorded = fineRow.recorded;
  if (spread.target !== "—" && Number.isFinite(targets[SPREAD_KEY])) spread.target = fineDb(targets[SPREAD_KEY]);
  if (shownMeasured) spread.measured = fineRow.measured ?? spread.measured;
  if (lab.transcript === undefined) {
    const wpm = rows.find((r) => r.key === "cadence.wpm");
    Object.assign(wpm, { recorded: COUNTING, target: "—", measured: COUNTING });
  }
  // The two recording-quality readings, as the Voice page's own cards state them; no slider aims at them.
  const q = (r) => (r ? qualityCards(r.evidence) : null);
  const recQ = q(lab.result), outQ = q(shownMeasured);
  QUALITY.forEach((m, i) => {
    const shown = (c) => (c.state === "value" ? `${c.value} ${c.unit}` : c.value);
    rows.push({ key: m.key, title: m.title, recorded: shown(recQ[i]), target: "—", measured: outQ ? shown(outQ[i]) : "…" });
  });
  el.tableBody.replaceChildren(...rows.map((r) => {
    const tr = node("tr");
    tr.append(node("th", null, r.title));
    tr.lastChild.scope = "row";
    const td = (label, text, cls) => { const c = node("td", cls, text); c.dataset.label = label; return c; };
    tr.append(td("As recorded", r.recorded), td("Target", r.target), td("Measured", r.measured === "…" ? (lab.rendered ? "measuring…" : "…") : r.measured, r.measured === "…" ? "lab-pending" : null));
    return tr;
  }));
}


/* ---------- playback ---------- */

const player = {
  ctx: null, gain: null, original: null, distorted: null, warp: null,
  example: null,         // { buffer, warp } while Hear it plays a slider's example step in place of the version on show
  which: null,           // "original" | "distorted" while playing
  source: null, startedAt: 0, offset: 0, endAt: 0, queue: [],

  ensure() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state !== "running") this.ctx.resume().catch(() => {});
  },
  buffer(samples) {
    const b = this.ctx.createBuffer(1, samples.length, SR);
    b.copyToChannel(samples, 0);
    return b;
  },
  setOriginal(pcm) { this.ensure(); this.original = this.buffer(pcm); },
  setDistorted(audio, warp) { this.ensure(); this.prevWarp = this.warp; this.distorted = this.buffer(audio); this.warp = warp; },
  forget() { this.stop(); this.original = null; this.distorted = null; this.warp = null; this.prevWarp = null; },

  /* The stretch to play, in seconds of each version: the first phrase, or the whole recording. */
  range(which) {
    const whole = el.whole.checked;
    const [a, b] = whole ? [0, lab.pcm.length] : lab.analysis.excerpt;
    if (which === "original") return [a / SR, b / SR];
    const { buffer, warp } = this.second();
    return [toOutput(warp, a) / SR, Math.min(buffer.length / SR, toOutput(warp, b) / SR)];
  },
  /* The changed half: the example Hear it is playing, or the version on show. */
  second() { return this.example || { buffer: this.distorted, warp: this.warp }; },
  /* Where the playing version is now, in seconds of that version. */
  position() { return this.offset + (this.ctx.currentTime - this.startedAt); },

  startAt(which, from, to, when = 0) {
    const buf = which === "original" ? this.original : this.second().buffer;
    if (!buf || to <= from) return;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    const at = Math.max(this.ctx.currentTime, when);
    src.start(at, from, to - from);
    src.onended = () => {
      if (this.source !== src) return;
      this.source = null;
      const next = this.queue.shift();
      if (next) this.play(next.which, next.gap);
      else this.idle();
    };
    this.source = src;
    this.which = which;
    this.startedAt = at;
    this.offset = from;
    this.endAt = to;
    syncPlayer();
  },
  play(which, gap = 0) {
    this.ensure();
    if (which === "original" && !this.original) this.setOriginal(lab.pcm);
    const [from, to] = this.range(which);
    this.startAt(which, from, to, this.ctx.currentTime + gap);
  },
  /* Original, then distorted: "Hear it". With example ({ audio, warp }), the second half is that, not the version on
     show, for this playing only. */
  playBoth(example = null, key = null) {
    this.stop();
    this.ensure();
    this.example = example ? { buffer: this.buffer(example.audio), warp: example.warp } : null;
    this.hearKey = key;   // the card whose line highlights the half playing
    this.queue = [{ which: "distorted", gap: 0.5 }];
    this.play("original");
  },
  /* The A/B switch: the other version, from the same moment of speech, at once. */
  flip() {
    if (!this.source) return;
    const now = this.position();
    const target = this.which === "original" ? "distorted" : "original";
    if (target === "distorted" && !this.second().buffer) return;
    if (target === "original" && !this.original) this.setOriginal(lab.pcm);
    const warp = this.second().warp;
    const inPos = this.which === "original" ? now * SR : toInput(warp, now * SR);
    const from = target === "original" ? inPos / SR : toOutput(warp, inPos) / SR;
    const [, to] = this.range(target);
    this.queue = [];
    const old = this.source;
    this.source = null;
    try { old.stop(); } catch { /* already ended */ }
    this.startAt(target, Math.max(0, from), to);
  },
  /* A new render while the distorted version plays: the old buffer's position goes through its own warp back to the
     recording, and from there into the new render, so playback carries on from the same moment of speech. */
  seekDistorted(oldPos) {
    if (!this.source || this.which !== "distorted" || !this.prevWarp || this.example) return;
    const inPos = toInput(this.prevWarp, oldPos * SR);
    const from = toOutput(this.warp, inPos) / SR;
    const [, to] = this.range("distorted");
    const old = this.source;
    this.source = null;
    try { old.stop(); } catch { /* ended */ }
    this.startAt("distorted", Math.max(0, from), to);
  },
  stop() {
    this.queue = [];
    if (this.source) { const s = this.source; this.source = null; try { s.stop(); } catch { /* ended */ } }
    this.idle();
  },
  idle() { this.which = null; this.example = null; this.hearKey = null; syncPlayer(); },
};

function stopPlayback() { if (player.ctx) player.stop(); }

function syncPlayer() {
  const playing = !!player.source;
  el.playDistorted.disabled = !player.distorted;
  el.stopPlay.disabled = !playing;
  el.ab.disabled = !playing;
  el.ab.setAttribute("aria-checked", String(player.which === "distorted"));
  el.ab.dataset.now = player.which || "";
  // The line under Hear it: the half playing is highlighted, on the card that played it.
  el.sliders.querySelectorAll(".lab-transform .lab-now").forEach((n) => n.classList.remove("lab-now"));
  if (player.hearKey && player.which) {
    const card = el.sliders.querySelector(`[data-key="${player.hearKey}"]`);
    const half = card && card.querySelector(player.which === "original" ? ".lab-yours" : ".lab-changed-half");
    if (half) half.classList.add("lab-now");
  }
}

/* ---------- wiring ---------- */

el.record.addEventListener("click", () => {
  if (stage === "recording") stop();
  else if (stage === "idle" || stage === "lab") start();
});
el.playOriginal.addEventListener("click", () => { if (lab) { player.stop(); player.play("original"); } });
el.playDistorted.addEventListener("click", () => { if (lab && player.distorted) { player.stop(); player.play("distorted"); } });
el.stopPlay.addEventListener("click", () => player.stop());
el.ab.addEventListener("click", () => player.flip());
el.reset.addEventListener("click", resetAll);
el.mic.addEventListener("change", () => { chosenMic = el.mic.value; });
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", () => listMics());
}
if (CAN_RECORD) listMics();
else setStatus(NEEDS_CHROME);
syncStart();
