/* Voice. The visitor records up to two minutes of speech and the page measures it with SeniorMinder's voice-health
   code, on the visitor's own device.

   The microphone is opened with echo cancellation, noise suppression and automatic gain off, because each of them
   reshapes the very levels and pauses being measured. Capture runs in an AudioWorklet; on Stop the samples are
   resampled to 16 kHz with an OfflineAudioContext, transcribed by Whisper in one worker and measured by
   measureVoice in another, so the page never freezes. The meter is drawn from the same samples as they arrive and
   is display only: nothing it computes reaches the measurement.

   A dead input guard runs while recording (voice-logic.js, createInputGuard and trackFault): a muted, ended or
   switched-off track, the first 3 s of capture all exact digital silence, or no samples for 3 s stops the
   recording at once, says why, and offers the microphone picker. It never judges level, so a quiet voice records.

   The recording is never uploaded or stored. The audio lives in this page's memory until Measure again or the page
   closes. The network traffic is downloading Whisper, once, after the first Stop, and, only while the visitor has
   ticked the sentiment box, the words Whisper heard, posted to the token Lambda, which scores them with
   SeniorMinder's sentiment prompt and model at OpenAI. */

import {
  GROUP_NOTES,
  MAX_SECONDS,
  NO_SPEECH_MESSAGE,
  WATCH_MS,
  countdown,
  createFlow,
  createInputGuard,
  createMeter,
  deadInputMessage,
  noSpeech,
  stalled,
  trackFault,
  fileName,
  levelFraction,
  resampleTo16k,
  qualityCards,
  resultCards,
  resultsFile,
  spanText,
  wavFileName,
  sentimentCards,
  sentimentFromResponse,
  sentimentText,
} from "./voice-logic.js";
import { TOKEN_URL } from "./token-url.js";

// What the browser downloads for Whisper the first time (Hugging Face and jsDelivr, file sizes as published for
// Xenova/whisper-base.en and @xenova/transformers 2.17.2): the quantized encoder and merged decoder, the tokenizer
// and four small configs; then the ONNX runtime's wasm and the library itself.
const MODEL_BYTES = 79041253;
const RUNTIME_BYTES = 10912612;

const el = {
  record: document.getElementById("record"),
  countdown: document.getElementById("countdown"),
  meter: document.getElementById("meter"),
  levelFill: document.getElementById("level-fill"),
  speaking: document.getElementById("speaking"),
  tooQuiet: document.getElementById("too-quiet"),
  tooLoud: document.getElementById("too-loud"),
  model: document.getElementById("model"),
  modelBar: document.getElementById("model-bar"),
  modelText: document.getElementById("model-text"),
  status: document.getElementById("status"),
  results: document.getElementById("results"),
  cards: document.getElementById("cards"),
  heard: document.getElementById("heard"),
  heardText: document.getElementById("heard-text"),
  again: document.getElementById("again"),
  download: document.getElementById("download"),
  downloadWav: document.getElementById("download-wav"),
  span: document.getElementById("span"),
  consent: document.getElementById("sentiment-consent"),
  sentimentCards: document.getElementById("sentiment-cards"),
  micChoice: document.getElementById("mic-choice"),
  mic: document.getElementById("mic"),
};

/* Where the page is, which decides what Start does, and the measurement on show (flow.shown: { result, transcript,
   taken, sentiment }), kept for the download and for scoring sentiment after the fact. Measure again, and Start once
   the cards are up, drop it; either bumps the ticket a sentiment request carries, so a late reply is ignored. */
const flow = createFlow();

function syncStart() {
  el.record.disabled = !flow.startEnabled();
  el.record.textContent = flow.startLabel();
  el.mic.disabled = !(flow.stage === "idle" || flow.stage === "results");   // the choice applies from the next Start
}

const mb = (bytes) => `${(bytes / 1e6).toFixed(0)} MB`;
el.modelText.textContent = `Whisper is about ${mb(MODEL_BYTES + RUNTIME_BYTES)} the first time.`;

function setStatus(text) { el.status.textContent = text; }

// ---------- recording ----------

let rec = null;     // { stream, track, ctx, node, chunks, frames, rate, meter, guard, lastSampleAt, watch }

/* The microphone the visitor picked, by deviceId; "" until they pick one, and then the browser's own default is
   opened. The picker appears once the browser will name its microphones (after the first time one is allowed), and
   shows the one actually in use. */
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
  if (mics.length === 0 || mics.every((d) => !d.label)) { el.micChoice.hidden = true; return; }   // not yet allowed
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
    return "The microphone was not allowed, so there is nothing to measure. To try again, allow the microphone for this page in your browser and press Start.";
  }
  if (err && (err.name === "NotFoundError" || err.name === "OverconstrainedError" || err.name === "NotReadableError")) {
    return "I could not find a microphone I can use. Connect one, or close whatever else is using it, and press Start.";
  }
  return "The microphone could not be opened in this browser.";
}

async function start() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.AudioWorkletNode) {
    setStatus("This browser cannot record from a microphone here, so there is nothing to measure.");
    return;
  }
  flow.to("opening");
  syncStart();
  setStatus("Opening the microphone…");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(micConstraints());
  } catch (err) {
    if (chosenMic && err && err.name === "OverconstrainedError") chosenMic = "";   // the picked one is gone
    setStatus(micMessage(err));
    flow.to("idle");
    syncStart();
    listMics();
    return;
  }
  const track = stream.getAudioTracks()[0];
  listMics(track && track.getSettings ? track.getSettings().deviceId : undefined);
  let ctx = null;
  try {
    ctx = new AudioContext();
    await ctx.audioWorklet.addModule("js/voice-capture-worklet.js");
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "voice-capture");
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node).connect(mute).connect(ctx.destination);
    /* Asked, never awaited: a browser that will not start the context leaves resume() pending for good, which used
       to hold the page at "Opening the microphone" with Start off. Now the recording begins either way, and a
       context that never runs delivers no samples, which the guard's stall rule catches within STALL_SECONDS. */
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    rec = {
      stream, track, ctx, node, chunks: [], frames: 0, rate: ctx.sampleRate, meter: createMeter(ctx.sampleRate),
      guard: createInputGuard(ctx.sampleRate), lastSampleAt: performance.now(), watch: null,
    };
    node.port.onmessage = ({ data }) => onBlock(data);
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    if (ctx) ctx.close().catch(() => {});
    setStatus("The microphone opened, but this browser could not record from it.");
    flow.to("idle");
    syncStart();
    return;
  }
  flow.to("recording");
  syncStart();
  el.meter.hidden = false;
  el.countdown.textContent = countdown(MAX_SECONDS);
  setStatus("Recording. Read the passage, or talk about anything, then press Stop.");
  // The track's own events, and a watch between blocks for what has no event (enabled false) or no blocks (a stall).
  rec.onTrack = () => watchInput();
  track.addEventListener("mute", rec.onTrack);
  track.addEventListener("ended", rec.onTrack);
  rec.watch = setInterval(watchInput, WATCH_MS);
  watchInput();   // a track can be muted or ended before the first block, and fires no event for it
}

/* The guard, between blocks: a dead track, or no samples for STALL_SECONDS. */
function watchInput() {
  if (!rec) return;
  const fault = trackFault(rec.track) || (stalled(rec.lastSampleAt, performance.now()) ? "stalled" : null);
  if (fault) deadInput(fault);
}

/* Lets go of the microphone and the audio graph, for a stop of either kind. */
function release(r) {
  r.node.port.onmessage = null;
  clearInterval(r.watch);
  if (r.onTrack) {
    r.track.removeEventListener("mute", r.onTrack);
    r.track.removeEventListener("ended", r.onTrack);
  }
  r.stream.getTracks().forEach((t) => t.stop());
  r.ctx.close().catch(() => {});
}

/* The guard has tripped: the recording is stopped and dropped, never measured, and the visitor is told why and
   offered the microphone picker. */
function deadInput(reason) {
  if (!rec) return;
  const r = rec;
  rec = null;
  release(r);
  el.meter.hidden = true;
  flow.to("idle");
  syncStart();
  el.countdown.textContent = countdown(MAX_SECONDS);
  setStatus(deadInputMessage(reason));
  listMics();
}

function onBlock(block) {
  if (!rec) return;
  rec.lastSampleAt = performance.now();
  const cap = MAX_SECONDS * rec.rate;
  const keep = block.length <= cap - rec.frames ? block : block.subarray(0, cap - rec.frames);
  rec.chunks.push(keep);
  rec.frames += keep.length;
  const fault = trackFault(rec.track) || rec.guard.step(keep);
  if (fault) { deadInput(fault); return; }
  const m = rec.meter.step(keep);
  el.levelFill.style.width = `${(levelFraction(m.level) * 100).toFixed(1)}%`;
  el.speaking.classList.toggle("on", m.speaking);
  el.tooQuiet.hidden = !m.tooQuiet;
  el.tooLoud.hidden = !m.tooLoud;
  el.countdown.textContent = countdown(MAX_SECONDS - rec.frames / rec.rate);
  if (rec.frames >= cap) stop();
}

async function stop() {
  if (!rec) return;
  const r = rec;
  const { chunks, frames, rate } = r;
  rec = null;
  flow.to("stopping");
  syncStart();
  const taken = { measuredAt: new Date() };
  release(r);
  el.meter.hidden = true;

  if (frames === 0) {   // Stop before a single sample arrived: the context never ran
    finish(deadInputMessage("stalled"));
    listMics();
    return;
  }
  const captured = new Float32Array(frames);
  let at = 0;
  for (const c of chunks) { captured.set(c, at); at += c.length; }
  chunks.length = 0;

  setStatus("Preparing the recording…");
  let pcm;
  try {
    pcm = await resampleTo16k(captured, rate);
  } catch {
    finish("This browser could not prepare the recording for measuring.");
    return;
  }

  flow.to("whisper");
  const transcript = await words(pcm);
  flow.to("measuring");
  setStatus("Measuring…");
  let result, wav;
  try {
    ({ result, wav } = await measure(pcm, transcript));
  } catch (err) {
    finish(`The measurement could not run in this browser (${err.message}).`);
    return;
  }
  showResults(result, transcript, taken, wav);
}

function finish(message) {
  flow.to("idle");
  syncStart();
  setStatus(message);
  el.countdown.textContent = countdown(MAX_SECONDS);
}

// ---------- Whisper ----------

let whisper = null;   // a promise of the loaded worker, made on the first Stop

function loadWhisper() {
  el.model.hidden = false;
  el.modelBar.value = 0;
  setStatus("Loading Whisper, which turns your speech into words for the word rate…");
  const worker = new Worker("js/voice-whisper-worker.js", { type: "module" });
  const files = new Map();
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") {
        files.set(data.file, { loaded: data.loaded || 0, total: data.total || 0 });
        let loaded = 0, total = 0;
        for (const f of files.values()) { loaded += f.loaded; total += f.total; }
        const of = Math.max(total, MODEL_BYTES);
        el.modelBar.value = loaded / of;
        el.modelText.textContent = `Downloading Whisper: ${mb(loaded)} of ${mb(of)} for the model, then ${mb(RUNTIME_BYTES)} for the runtime it runs on.`;
      } else if (data.type === "loaded") {
        el.model.hidden = true;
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

/* The transcript, or null when Whisper could not load or run; then word rate is "not available" and every other
   reading still shows. */
async function words(pcm) {
  try {
    whisper = whisper || loadWhisper();
    const worker = await whisper;
    setStatus("Listening for words…");
    return await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.type === "text") resolve(data.text);
        else if (data.type === "error") reject(new Error(data.error));
      };
      worker.onerror = (e) => reject(new Error(e.message || "the worker failed"));
      worker.postMessage({ type: "transcribe", pcm });
    });
  } catch {
    whisper = null;   // try again on the next recording
    el.model.hidden = true;
    return null;
  }
}

// ---------- measuring ----------

function measure(pcm, transcript) {
  return new Promise((resolve, reject) => {
    const worker = new Worker("js/voice-measure-worker.js", { type: "module" });
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.ok) resolve({ result: data.result, wav: data.wav }); else reject(new Error(data.error));
    };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || "the worker failed")); };
    worker.postMessage({ pcm, transcript }, [pcm.buffer]);
  });
}

// ---------- results ----------

function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
}

function renderCards(container, cards) {
  container.replaceChildren();
  let group = null, grid = null;
  for (const c of cards) {
    if (c.group !== group) {
      group = c.group;
      container.append(node("h3", "metric-group", group));
      if (GROUP_NOTES[group]) container.append(node("p", "metric-group-note", GROUP_NOTES[group]));
      grid = node("div", "metric-grid");
      container.append(grid);
    }
    const card = node("article", `card metric metric-${c.state}`);
    card.append(node("h4", null, c.title));
    const value = node("p", "metric-value", c.value);
    if (c.state === "value" && c.unit) value.append(" ", node("span", "metric-unit", c.unit));
    card.append(value);
    if (c.detail) card.append(node("p", "metric-need", c.detail));
    card.append(node("p", null, c.definition));
    const why = node("p");
    why.append(node("strong", null, "Why it matters. "), c.why);
    card.append(why);
    const moves = node("p");
    moves.append(node("strong", null, "What moves it. "), c.moves);
    card.append(moves);
    if (c.note) card.append(node("p", "metric-note", c.note));
    grid.append(card);
  }
}

function showResults(result, transcript, taken, wav = null) {
  flow.show({ result, transcript, taken, wav, sentiment: { state: "off" } });
  const none = noSpeech(result);
  el.span.textContent = spanText(result.metrics);
  el.span.hidden = none;
  el.downloadWav.hidden = !wav;
  // No speech: one plain message in place of the card wall, every card of which would only say the same. The
  // downloads stay, so the recording that held nothing can still be saved and looked at.
  if (none) el.cards.replaceChildren(node("p", "no-speech", NO_SPEECH_MESSAGE));
  else renderCards(el.cards, [...resultCards(result, { wordsAvailable: transcript !== null }), ...qualityCards(result.evidence)]);
  el.heard.hidden = none || transcript === null;
  el.heardText.textContent = transcript === "" ? "(no words)" : transcript || "";
  el.results.hidden = false;
  syncStart();   // Start is back on now, even while sentiment is still pending
  setStatus(none ? "Done, but I found no speech in this recording." : "Done. Your reading is below.");
  el.results.scrollIntoView({ behavior: "smooth", block: "start" });
  updateSentiment();
}

// ---------- sentiment ----------

function showSentiment(sentiment) {
  flow.shown.sentiment = sentiment;
  renderCards(el.sentimentCards, sentimentCards(sentiment));
}

/* Brings the Sentiment card in line with the box: unticked, it is off and any score is dropped; ticked, the
   current result's words are scored, without recording again. */
async function updateSentiment() {
  const shown = flow.shown;
  if (!shown) return;
  if (noSpeech(shown.result)) { el.sentimentCards.replaceChildren(); return; }   // no words to score, and no card wall
  if (!el.consent.checked) { flow.ticket(); showSentiment({ state: "off" }); return; }
  if (shown.sentiment.state === "scored" || shown.sentiment.state === "pending") return;
  if (shown.transcript === null) {
    showSentiment({ state: "failed", why: "Whisper could not hear any words in this recording, so there were none to score." });
    return;
  }
  if (shown.transcript.trim() === "") {   // Whisper ran and heard nothing: there is nothing to send
    showSentiment({ state: "skipped", why: "no words" });
    return;
  }
  const mine = flow.ticket();
  showSentiment({ state: "pending" });
  const { text, truncated } = sentimentText(shown.transcript);
  let sentiment;
  try {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "sentiment", transcript: text }),
    });
    sentiment = sentimentFromResponse(res.ok, await res.json().catch(() => null), { truncated });
  } catch {
    sentiment = sentimentFromResponse(false, null);
  }
  if (flow.isCurrent(mine)) showSentiment(sentiment);   // never onto a newer result, or a new recording
}

/* Saves a file from the browser itself: a Blob and a download link, nothing sent anywhere. */
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function saveResults() {
  if (!flow.shown) return;
  const { result, transcript, taken, sentiment } = flow.shown;
  const file = resultsFile(result, { wordsAvailable: transcript !== null, commit: el.results.dataset.commit, ...taken, sentiment });
  saveBlob(new Blob([JSON.stringify(file, null, 2) + "\n"], { type: "application/json" }), fileName(taken.measuredAt));
}

/* The exact samples measured, as the worker built them: 16 kHz mono 32-bit float WAV, to open in Praat. */
function saveRecording() {
  if (!flow.shown || !flow.shown.wav) return;
  saveBlob(new Blob([flow.shown.wav], { type: "audio/wav" }), wavFileName(flow.shown.taken.measuredAt));
}

// Takes the dropped result off the page; flow.clear() or a Start press has already dropped it from the flow.
function clearResults() {
  el.cards.replaceChildren();
  el.sentimentCards.replaceChildren();
  el.heardText.textContent = "";
  el.results.hidden = true;
  el.countdown.textContent = countdown(MAX_SECONDS);
  syncStart();
  setStatus("");
}

function measureAgain() {
  flow.clear();
  clearResults();
  el.record.scrollIntoView({ behavior: "smooth", block: "center" });
}

el.record.addEventListener("click", () => {
  const action = flow.press();
  if (action === "stop") stop();
  else if (action === "start") start();
  else if (action === "restart") { clearResults(); start(); }   // Measure again, then record
});
el.again.addEventListener("click", measureAgain);
el.download.addEventListener("click", saveResults);
el.downloadWav.addEventListener("click", saveRecording);
el.consent.addEventListener("change", updateSentiment);
el.mic.addEventListener("change", () => { chosenMic = el.mic.value; });
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", () => listMics());
}
listMics();   // names show only once a microphone has been allowed here; until then the picker stays hidden
syncStart();
