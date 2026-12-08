/* The capture worklet, run in Node with the two globals an AudioWorkletGlobalScope gives it. It must hand over every
   render quantum as samples: a microphone's channels mixed to mono, and an input with no channels (Web Audio's
   silence from a source that is not actively processing, as Firefox delivers a track that carries nothing) as
   exact zeros, so the recording keeps real time and the dead-input guard sees the silence. Run with: npm test */

import test from "node:test";
import assert from "node:assert/strict";

let Processor = null;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { sent: [], postMessage(b) { this.sent.push(b); } }; } };
globalThis.registerProcessor = (name, cls) => { if (name === "voice-capture") Processor = cls; };
await import("../src/js/voice-capture-worklet.js");

const QUANTUM = 128;
const out = () => [[new Float32Array(QUANTUM)]];

test("an input with no channels is recorded as a quantum of exact zeros, in real time", () => {
  const p = new Processor();
  for (let q = 0; q < 16; q++) assert.equal(p.process([[]], out()), true);   // 16 x 128 = one 2048-frame block
  assert.equal(p.port.sent.length, 1);
  assert.equal(p.port.sent[0].length, 2048);
  assert.ok(p.port.sent[0].every((v) => v === 0));
});

test("no input at all, and no output to size the quantum by: still 128 frames of zeros", () => {
  const p = new Processor();
  for (let q = 0; q < 16; q++) p.process([], []);
  assert.equal(p.port.sent.length, 1);
  assert.ok(p.port.sent[0].every((v) => v === 0));
});

test("a stereo microphone is mixed to mono, untouched otherwise", () => {
  const p = new Processor();
  const l = new Float32Array(QUANTUM).fill(0.5), r = new Float32Array(QUANTUM).fill(0.25);
  for (let q = 0; q < 16; q++) p.process([[l, r]], out());
  assert.equal(p.port.sent.length, 1);
  assert.ok(p.port.sent[0].every((v) => v === 0.375));
});

test("silence between sound keeps its place: sound, an empty input, sound", () => {
  const p = new Processor();
  const s = new Float32Array(QUANTUM).fill(0.1);
  for (let q = 0; q < 16; q++) p.process(q === 7 ? [[]] : [[s]], out());
  const b = p.port.sent[0];
  assert.equal(b.length, 2048);
  assert.ok(b.subarray(7 * QUANTUM, 8 * QUANTUM).every((v) => v === 0), "the empty quantum is zeros, in place");
  assert.ok(Math.abs(b[0] - 0.1) < 1e-7 && Math.abs(b[2047] - 0.1) < 1e-7);
});
