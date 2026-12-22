/* The Voice page's controller, voice.js, run for real against a fake browser: a DOM of plain objects, a microphone
   that delivers one block of samples, Whisper and measureVoice workers that answer with fixed text and a fixed
   result, and a fetch that records every request and answers it as the test says. Nothing here is a copy of the
   page's logic; each test imports voice.js afresh and drives it the way a visitor would. Run with: npm test */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { measuredWav } from "../vendor/seniorminder/packages/voice/src/MeasuredWav.js";

const RATE = 16000;   // the fake AudioContext's rate, so the resampler passes the samples straight through

const MEASUREMENT = {
  metrics: {
    speechStart: 0.125, speechEnd: 0.875,
    cadence: { wpm: 152, pause_duration_avg: 0.33, speech_rate_variability_windowed: 0.21, speaking_time_ratio: 0.733 },
    pitch: { mean_hz: 120.4, variation_st: 1.6, p5_hz: 108.2, p95_hz: 131.9, p5_p95_range_hz: 23.7 },
    volume: { mean_db: -23.9, std_dev: 4.3, p5_db: -34.3, p95_db: -21.2, p5_p95_range_db: 13.1 },
    voiceQuality: { harmonic_to_noise: 32.7, spectral_centroid: 678, jitter: 0.0123, shimmer: 0.027 },
    inflection: 0.093,
  },
  floored: [],
  evidence: { spanFound: true, spanSeconds: 19.98, words: 16, rateWindows: 9, voicedFrames: 3000 },
};

class FakeElement {
  constructor(id) {
    this.id = id;
    this.textContent = "";
    this.disabled = false;
    this.hidden = false;
    this.checked = false;
    this.value = 0;
    this.style = {};
    this.dataset = { commit: "f4d29b75806a4170698f5d79906d29cbf2a07eb7" };
    this.classList = { toggle() {} };
    this.children = [];
    this.listeners = {};
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type) { for (const fn of this.listeners[type] || []) fn({ type, target: this }); }
  click() { this.dispatch("click"); }
  replaceChildren(...kids) { this.children = kids; }
  append(...kids) { this.children.push(...kids); }
  remove() {}
  scrollIntoView() {}
  get text() {   // everything rendered inside, as one string, for reading a card
    const parts = [];
    const walk = (n) => { if (typeof n === "string") parts.push(n); else { if (n.textContent) parts.push(n.textContent); n.children.forEach(walk); } };
    walk(this);
    return parts.join(" ");
  }
}

/* The microphone's one audio track, as getUserMedia hands it over: live, unmuted and enabled until a test says
   otherwise. fire() stands for the browser firing one of its events. */
function fakeTrack() {
  const listeners = {};
  return {
    readyState: "live", muted: false, enabled: true, stopped: false,
    addEventListener(type, fn) { (listeners[type] ||= new Set()).add(fn); },
    removeEventListener(type, fn) { listeners[type]?.delete(fn); },
    fire(type) { for (const fn of listeners[type] || []) fn({ type }); },
    listening: () => Object.values(listeners).reduce((n, s) => n + s.size, 0),
    stop() { this.stopped = true; this.readyState = "ended"; },
    getSettings: () => ({ deviceId: "mic-a" }),
  };
}

/* A fresh fake browser and a fresh copy of voice.js. whisperText is what Whisper hears; answer(body) is the token
   Lambda: it returns { status, json }, or throws to stand for the network failing. measurement is what measureVoice
   returns. */
async function page({ whisperText, answer, measurement = MEASUREMENT }) {
  const els = new Map();
  const byId = (id) => { if (!els.has(id)) els.set(id, new FakeElement(id)); return els.get(id); };
  const posts = [];
  const measured = [];   // the samples each measurement was handed
  let worklet = null;
  const track = fakeTrack();

  globalThis.document = { getElementById: byId, createElement: (tag) => new FakeElement(tag), body: new FakeElement("body") };
  globalThis.window = globalThis;
  // Defined, not assigned: Node 21+ (24 since node24-a) has its own navigator as a getter with no setter, and an
  // assignment to it throws. Each page() defines a fresh one; Node 20, which has none, takes the same definition.
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } } });
  globalThis.AudioWorkletNode = class { constructor() { this.port = {}; worklet = this; } connect(n) { return n; } };
  globalThis.AudioContext = class {
    constructor() { this.sampleRate = RATE; this.state = "running"; this.audioWorklet = { addModule: async () => {} }; this.destination = {}; }
    createMediaStreamSource() { return { connect: (n) => n }; }
    createGain() { return { gain: {}, connect: (n) => n }; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  };
  globalThis.Worker = class {
    constructor(url) { this.url = String(url); }
    postMessage(msg) {
      setTimeout(() => {
        if (this.url.includes("whisper")) {
          if (msg.type === "load") this.onmessage({ data: { type: "loaded" } });
          else this.onmessage({ data: { type: "text", text: whisperText } });
        } else {
          measured.push(msg.pcm);
          this.onmessage({ data: { ok: true, result: structuredClone(measurement), wav: measuredWav(msg.pcm) } });
        }
      }, 0);
    }
    terminate() {}
  };
  globalThis.URL.createObjectURL = () => "blob:fake";
  globalThis.URL.revokeObjectURL = () => {};
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url: String(url), body });
    const { status = 200, json } = await answer(body);
    return { ok: status < 400, status, json: async () => (json === undefined ? Promise.reject(new SyntaxError("not JSON")) : json) };
  };

  await import(`../src/js/voice.js?case=${Math.random()}`);
  const el = (id) => byId(id);

  const settle = async (cond, what) => {
    for (let i = 0; i < 500; i++) { if (cond()) return; await new Promise((r) => setTimeout(r, 0)); }
    assert.fail(`timed out waiting for ${what}`);
  };

  return {
    el,
    posts,
    measured,
    track,
    // Start, and wait until the microphone is open and the capture node is listening.
    async start() {
      el("record").click();
      await settle(() => worklet && worklet.port.onmessage, "the microphone");
    },
    // One block from the capture node, as the worklet posts it.
    send(block) { if (worklet.port.onmessage) worklet.port.onmessage({ data: block }); },
    async stopAndWait() {
      el("record").click();
      await settle(() => !el("results").hidden && el("status").textContent.startsWith("Done"), "the results");
    },
    // The recording Download the recording would save: its bytes and type, read back.
    downloadWav() {
      let saved = null;
      const realBlob = globalThis.Blob;
      globalThis.Blob = class { constructor([b], opts) { saved = { bytes: b, type: opts.type }; } };
      try { el("download-wav").click(); } finally { globalThis.Blob = realBlob; }
      return saved;
    },
    // Start, one second of speech, Stop, and wait for the cards.
    async record() {
      el("record").click();
      await settle(() => worklet && worklet.port.onmessage, "the microphone");
      worklet.port.onmessage({ data: new Float32Array(RATE).fill(0.1) });
      el("record").click();
      await settle(() => !el("results").hidden && el("status").textContent.startsWith("Done"), "the results");
    },
    async tick(on = true) { el("sentiment-consent").checked = on; el("sentiment-consent").dispatch("change"); },
    settle,
    sentimentText: () => el("sentiment-cards").text,
    // The file Download would save, read back.
    download() {
      let saved = null;
      const realBlob = globalThis.Blob;
      globalThis.Blob = class { constructor([s]) { saved = JSON.parse(s); } };
      try { el("download").click(); } finally { globalThis.Blob = realBlob; }
      return saved;
    },
  };
}

const SCORES = { polarity_score: -0.4, subjectivity_score: 0.7, magnitude: 0.5, dominant_emotion: "sadness" };
// Whisper's own output starts with a space; the page must send it as heard, as the ticked-before path does.
const HEARD = " It was the best of times, it was the worst of times, it was the age of wisdom.";

test("late tick: ticking after the results sends exactly the transcript the ticked-before path sends", async () => {
  const before = await page({ whisperText: HEARD, answer: () => ({ json: SCORES }) });
  await before.tick();
  await before.record();
  await before.settle(() => before.posts.length === 1 && /sadness/.test(before.sentimentText()), "the score");

  const late = await page({ whisperText: HEARD, answer: () => ({ json: SCORES }) });
  await late.record();
  assert.equal(late.posts.length, 0, "unticked: nothing is sent");
  assert.match(late.sentimentText(), /Sentiment scoring is off/);
  await late.tick();
  await late.settle(() => late.posts.length === 1 && /sadness/.test(late.sentimentText()), "the late score");

  console.log("ticked before sends:", JSON.stringify(before.posts[0].body));
  console.log("ticked late sends:  ", JSON.stringify(late.posts[0].body));
  assert.deepEqual(late.posts[0].body, before.posts[0].body);
  assert.deepEqual(late.posts[0].body, { action: "sentiment", transcript: HEARD });
  assert.deepEqual(late.download().sentiment, before.download().sentiment);
  assert.deepEqual(late.download().sentiment, { ...SCORES, truncated: false });
});

test("late tick: unticking and ticking again sends the same transcript again", async () => {
  const p = await page({ whisperText: HEARD, answer: () => ({ json: SCORES }) });
  await p.record();
  await p.tick();
  await p.settle(() => p.posts.length === 1 && /sadness/.test(p.sentimentText()), "the first score");
  await p.tick(false);
  assert.match(p.sentimentText(), /Sentiment scoring is off/);
  assert.equal(p.download().sentiment, null);
  await p.tick();
  await p.settle(() => p.posts.length === 2 && /sadness/.test(p.sentimentText()), "the second score");
  assert.deepEqual(p.posts[1].body, p.posts[0].body);
});

/* Every way scoring can fail. Each must show the card's couldn't-score text and export null, never a number. */
const FAILURES = [
  ["the Lambda answers 502", () => ({ status: 502, json: { error: "sentiment unavailable" } })],
  ["the Lambda answers 403", () => ({ status: 403, json: { error: "origin not allowed" } })],
  ["the Lambda answers 200 with no JSON", () => ({ status: 200 })],
  ["the Lambda answers 200 with an empty object", () => ({ json: {} })],
  ["the Lambda answers 200 with every field null", () => ({ json: { polarity_score: null, subjectivity_score: null, magnitude: null, dominant_emotion: null } })],
  ["the Lambda answers 200 with numbers as strings", () => ({ json: { polarity_score: "0", subjectivity_score: "0", magnitude: "0", dominant_emotion: "neutral" } })],
  ["the Lambda answers 200 with an emotion outside the five", () => ({ json: { ...SCORES, dominant_emotion: "boredom" } })],
  ["the Lambda answers 200 with a score out of range", () => ({ json: { ...SCORES, polarity_score: 4 } })],
  ["the network fails", () => { throw new TypeError("Failed to fetch"); }],
];

for (const [what, answer] of FAILURES) {
  test(`failure is never a score: ${what}`, async () => {
    const p = await page({ whisperText: HEARD, answer });
    await p.record();
    await p.tick();
    await p.settle(() => /Not available/.test(p.sentimentText()), "the failed card");
    assert.match(p.sentimentText(), /couldn't get a sentiment score/);
    assert.doesNotMatch(p.sentimentText(), /\b0\.00\b|neutral/);
    assert.equal(p.download().sentiment, null);
  });
}

test("too few words: nothing is scored, the card says so and the export has null", async () => {
  const p = await page({ whisperText: " Thank you.", answer: () => ({ json: { skipped: "fewer than 4 words" } }) });
  await p.record();
  await p.tick();
  await p.settle(() => /Too few words/.test(p.sentimentText()), "the too-few-words card");
  assert.equal(p.download().sentiment, null);
});

test("an empty transcript is never sent: the card says there were no words, the export has null", async () => {
  const p = await page({ whisperText: "", answer: () => ({ json: SCORES }) });
  await p.record();
  await p.tick();
  await p.settle(() => /Not available|Too few words/.test(p.sentimentText()), "the card");
  assert.equal(p.posts.length, 0, "nothing to score, so nothing is sent");
  assert.doesNotMatch(p.sentimentText(), /\b0\.00\b|neutral/);
  assert.equal(p.download().sentiment, null);
});

test("a genuine neutral score from the model still shows as a score", async () => {
  const neutral = { polarity_score: 0, subjectivity_score: 0.1, magnitude: 0, dominant_emotion: "neutral" };
  const p = await page({ whisperText: HEARD, answer: () => ({ json: neutral }) });
  await p.record();
  await p.tick();
  await p.settle(() => /neutral/.test(p.sentimentText()), "the score");
  assert.deepEqual(p.download().sentiment, { ...neutral, truncated: false });
});

test("the loudness cards render as two groups, each heading followed once by its line", async () => {
  const p = await page({ whisperText: HEARD, answer: () => ({ json: SCORES }) });
  await p.record();
  const kids = p.el("cards").children;
  const at = (title) => kids.findIndex((k) => k.className === "metric-group" && k.textContent === title);
  const notes = kids.filter((k) => k.className === "metric-group-note");
  assert.equal(at("Loudness"), -1);
  for (const [title, starts, cards] of [
    ["Overall loudness", "These mostly reflect how far you are from the microphone", ["Average loudness", "Quiet end of loudness", "Loud end of loudness"]],
    ["Loudness variation", "This is how much your loudness moves while you talk.", ["Loudness variation", "Loudness range"]],
  ]) {
    const i = at(title);
    assert.ok(i >= 0, title);
    assert.ok(kids[i + 1].className === "metric-group-note" && kids[i + 1].textContent.startsWith(starts), `${title}: its line`);
    assert.equal(notes.filter((n) => n.textContent.startsWith(starts)).length, 1, `${title}: the line appears once`);
    assert.equal(kids[i + 2].className, "metric-grid");
    assert.deepEqual(kids[i + 2].children.map((c) => c.children[0].textContent), cards, `${title}: its cards`);
  }
  // the recording-quality group comes last, its line first (how the page records), then its two cards
  const q = at("Recording quality");
  assert.ok(q > at("Loudness variation") && kids[q + 1].className === "metric-group-note" && kids[q + 1].textContent.startsWith("I record your microphone as raw samples"));
  assert.deepEqual(kids[q + 2].children.map((c) => c.children[0].textContent), ["Clipping", "Speech above the room"]);
  assert.equal(notes.length, 3, "no other group has a line");
});

// ---------- the measured recording ----------

test("recording: the WAV download is exactly the samples measured, made in the page, and the span is shown", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  assert.match(readFileSync(new URL("../src/pages/voice.html", import.meta.url), "utf8"), /id="download-wav" type="button" hidden>/, "no recording button before a measurement");
  await p.record();
  assert.equal(p.measured.length, 1);
  assert.equal(p.el("download-wav").hidden, false);
  const saved = p.downloadWav();
  assert.equal(saved.type, "audio/wav");
  const want = measuredWav(p.measured[0]);
  assert.equal(saved.bytes.length, want.length);
  assert.ok(saved.bytes.every((x, i) => x === want[i]), "byte for byte the measured samples");
  assert.equal(p.posts.length, 0, "saving the recording sends nothing");
  assert.match(p.el("span").textContent, /from 0\.13 s to 0\.88 s of the recording/);
});

// ---------- the dead-input guard ----------

const BLOCK = 2048;   // the capture worklet's block
const zeros = (n) => new Float32Array(n);

/* The fixture for the live demo that failed: a microphone that delivers exact digital silence while the countdown
   runs. Before the guard the page recorded it for the full two minutes and came back with every card saying no
   speech was found; now the guard stops it within its bound, 3 s of capture, and says why. */
test("all-zero capture: the guard stops the recording within 3 s of capture and says the microphone sends silence", async () => {
  const p = await page({ whisperText: "", answer: () => { throw new Error("no request expected"); } });
  await p.start();
  const bound = 3 * RATE;
  let sent = 0;
  while (sent + BLOCK < bound) { p.send(zeros(BLOCK)); sent += BLOCK; }
  assert.match(p.el("status").textContent, /^Recording/, `${sent} frames, under the bound: still recording`);
  assert.equal(p.track.stopped, false);
  p.send(zeros(BLOCK));
  sent += BLOCK;
  assert.match(p.el("status").textContent, /^Your microphone is sending me silence/, `tripped by ${sent} frames (${(sent / RATE).toFixed(3)} s)`);
  assert.match(p.el("status").textContent, /Check that the right microphone is selected and that it isn't muted, then try again\./);
  assert.ok(!p.el("status").textContent.includes("—"), "no em dash");
  assert.equal(p.track.stopped, true, "the microphone is released");
  assert.equal(p.track.listening(), 0, "no listener is left on the track");
  assert.equal(p.el("record").textContent, "Start");
  assert.equal(p.el("record").disabled, false, "Start is back on, to try again");
  assert.equal(p.el("meter").hidden, true);
  assert.equal(p.measured.length, 0, "nothing is measured");
  assert.equal(p.el("cards").children.length, 0, "no cards");
  assert.equal(p.el("countdown").textContent, "2:00");
});

test("a quiet but real voice is never stopped: one 16-bit step of signal in 3 s of capture, then a minute", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  await p.start();
  const first = zeros(BLOCK);
  first[BLOCK - 1] = 1 / 32768;
  p.send(first);
  for (let sent = BLOCK; sent < 60 * RATE; sent += BLOCK) p.send(zeros(BLOCK));
  assert.match(p.el("status").textContent, /^Recording/);
  assert.equal(p.track.stopped, false);
  await p.stopAndWait();
  assert.equal(p.measured.length, 1);
});

test("the track switched off mid-run (enabled false): the guard stops at the next block", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  await p.start();
  p.send(new Float32Array(RATE).fill(0.1));
  assert.match(p.el("status").textContent, /^Recording/);
  p.track.enabled = false;
  p.send(zeros(BLOCK));
  assert.match(p.el("status").textContent, /^Your microphone was switched off for this page, so it is sending me silence/);
  assert.equal(p.track.stopped, true);
  assert.equal(p.measured.length, 0);
});

test("the track switched off with no block after it: the watch catches it within its tick", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  await p.start();
  p.send(new Float32Array(RATE).fill(0.1));
  p.track.enabled = false;
  const t0 = Date.now();
  while (!/switched off/.test(p.el("status").textContent) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  assert.match(p.el("status").textContent, /switched off/, `after ${Date.now() - t0} ms`);
});

test("the track muted by the browser or the system: the mute event stops it at once", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  await p.start();
  p.send(new Float32Array(RATE).fill(0.1));
  p.track.muted = true;
  p.track.fire("mute");
  assert.match(p.el("status").textContent, /^Your microphone was muted/);
  assert.equal(p.track.stopped, true);
});

test("the track ended (unplugged, or taken by another app): the ended event stops it at once", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  await p.start();
  p.track.readyState = "ended";
  p.track.fire("ended");
  assert.match(p.el("status").textContent, /^Your microphone stopped sending me sound/);
});

test("a track already muted when it is handed over (no event will come): stopped before the first block", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  p.track.muted = true;
  p.el("record").click();
  await p.settle(() => /muted/.test(p.el("status").textContent), "the guard");
  assert.equal(p.track.stopped, true);
});

test("no samples at all (the audio context never runs): the stall rule stops it after 3 s", async () => {
  const p = await page({ whisperText: HEARD, answer: () => { throw new Error("no request expected"); } });
  await p.start();
  const t0 = Date.now();
  while (!/No sound is reaching me/.test(p.el("status").textContent) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 25));
  const took = Date.now() - t0;
  assert.match(p.el("status").textContent, /^No sound is reaching me from your microphone at all/);
  assert.ok(took >= 2900 && took < 3600, `stopped after ${took} ms`);
  assert.equal(p.track.stopped, true);
});

test("no speech in a finished recording: one plain message in place of the cards, the downloads stay", async () => {
  const empty = { metrics: { speechStart: null, speechEnd: null, cadence: {}, pitch: {}, volume: {}, voiceQuality: {}, inflection: null }, floored: [], evidence: { spanFound: false } };
  const p = await page({ whisperText: "", answer: () => { throw new Error("no request expected"); }, measurement: empty });
  await p.tick();
  await p.record();
  const kids = p.el("cards").children;
  assert.equal(kids.length, 1, "one message, no card wall");
  assert.equal(kids[0].className, "no-speech");
  assert.match(kids[0].textContent, /^I found no speech in this recording, so there is nothing to measure\./);
  assert.equal(p.el("sentiment-cards").children.length, 0, "no sentiment card either");
  assert.equal(p.posts.length, 0);
  assert.equal(p.el("download").hidden, false);
  assert.equal(p.el("download-wav").hidden, false);
  assert.equal(p.el("span").hidden, true);
  assert.equal(p.el("heard").hidden, true);
  assert.equal(p.downloadWav().type, "audio/wav");
  assert.match(p.el("status").textContent, /^Done, but I found no speech/);
});
