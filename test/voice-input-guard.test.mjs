/* The Voice page's dead-input guard, pure: the exact-silence rule and its bound, the track rule, the stall rule and
   what the visitor is told. The guard stops a recording only on exact digital silence, a dead track or no samples;
   these pin the bounds, and that a quiet but real voice, down to one least significant bit of a 16-bit microphone,
   never trips it. Run with: npm test */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEAD_SILENCE_SECONDS,
  NO_SPEECH_MESSAGE,
  STALL_SECONDS,
  createInputGuard,
  deadInputMessage,
  noSpeech,
  stalled,
  trackFault,
} from "../src/js/voice-logic.js";

const RATE = 48000;
const BOUND = DEAD_SILENCE_SECONDS * RATE;

test("the bound: 3 s of capture, and the pin holds it there", () => {
  assert.equal(DEAD_SILENCE_SECONDS, 3);
  assert.equal(STALL_SECONDS, 3);
});

test("exact silence trips on the block that completes the bound, never one sample earlier", () => {
  const g = createInputGuard(RATE);
  assert.equal(g.step(new Float32Array(BOUND - 1)), null, "one sample short of 3 s: not yet");
  assert.equal(g.step(new Float32Array(1)), "silent", "the 3 s-th zero trips it");
  assert.equal(g.step(new Float32Array(10)), null, "it decides once");
});

test("exact silence in the browser's block size trips within one block of the bound", () => {
  const g = createInputGuard(RATE);
  const block = 2048;
  let frames = 0, tripped = null;
  while (!tripped) { tripped = g.step(new Float32Array(block)); frames += block; }
  assert.equal(tripped, "silent");
  assert.ok(frames >= BOUND && frames < BOUND + block, `tripped at ${frames} frames, bound ${BOUND}`);
});

test("one sample that is not exactly 0, however small, clears the silence rule for good", () => {
  const g = createInputGuard(RATE);
  const x = new Float32Array(BOUND);
  x[BOUND - 1] = 1e-30;
  assert.equal(g.step(x), null);
  assert.equal(g.heard, true);
  assert.equal(g.step(new Float32Array(BOUND)), null, "later silence never trips it");
});

test("a quiet but real voice never trips it: one LSB of a 16-bit microphone, a voice at -60 dBFS", () => {
  for (const amp of [1 / 32768, 0.001]) {
    const g = createInputGuard(RATE);
    const x = new Float32Array(BOUND);
    for (let i = 0; i < x.length; i++) x[i] = Math.fround(Math.round(amp * Math.sin(2 * Math.PI * 150 * i / RATE) * 32768) / 32768);
    for (let at = 0; at < x.length; at += 2048) assert.equal(g.step(x.subarray(at, at + 2048)), null, `amplitude ${amp}`);
  }
});

test("it reads no sample past the bound: a sound just after 3 s of zeros comes too late", () => {
  const g = createInputGuard(RATE);
  const x = new Float32Array(BOUND + 1);
  x[BOUND] = 0.5;
  assert.equal(g.step(x), "silent");
});

test("negative zero is exact digital silence too", () => {
  const g = createInputGuard(RATE);
  assert.equal(g.step(new Float32Array(BOUND).fill(-0)), "silent");
});

test("the track rule: ended, muted, switched off; a live track and no track are fine", () => {
  const live = { readyState: "live", muted: false, enabled: true };
  assert.equal(trackFault(live), null);
  assert.equal(trackFault(null), null);
  assert.equal(trackFault({ ...live, readyState: "ended" }), "ended");
  assert.equal(trackFault({ ...live, muted: true }), "muted");
  assert.equal(trackFault({ ...live, enabled: false }), "disabled");
  assert.equal(trackFault({ readyState: "ended", muted: true, enabled: false }), "ended", "ended wins: it cannot come back");
});

test("the stall rule: no samples for exactly 3 s of wall clock", () => {
  assert.equal(stalled(1000, 1000 + STALL_SECONDS * 1000 - 1), false);
  assert.equal(stalled(1000, 1000 + STALL_SECONDS * 1000), true);
});

test("what the visitor is told: first person, the check to make, no em dash", () => {
  for (const reason of ["silent", "muted", "disabled", "ended", "stalled", "other"]) {
    const m = deadInputMessage(reason);
    assert.ok(!m.includes("—"), `${reason}: no em dash`);
    assert.match(m, /\b(me|I)\b/, `${reason}: in the first person`);
    assert.match(m, /Check that the right microphone is selected/, `${reason}: says what to check`);
  }
  assert.match(deadInputMessage("silent"), /^Your microphone is sending me silence/);
  assert.ok(!NO_SPEECH_MESSAGE.includes("—"));
});

test("no speech is measureVoice's own verdict, spanFound false, and nothing else", () => {
  assert.equal(noSpeech({ evidence: { spanFound: false } }), true);
  assert.equal(noSpeech({ evidence: { spanFound: true } }), false);
  assert.equal(noSpeech({ evidence: {} }), false);
  assert.equal(noSpeech(null), false);
});
