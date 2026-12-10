/* Development only (scripts/voice-lab-dev.mjs injects it; it is never built into website/). After every Stop the
   lab announces what its quality gate judged ("voicelab:judged"); this adds a "Save this recording" button under the
   status line that sends the exact 16 kHz samples the gate judged (32-bit float WAV) and every gate input, threshold
   and verdict (JSON) to the development server, which writes them to C:\tmp\voice-lab\. */

import { GATE, gateMessage } from "/js/voice-lab-engine.js";

let judged = null;
const button = document.createElement("button");
button.type = "button";
button.className = "btn";
button.textContent = "Save this recording (development only)";
button.hidden = true;
const note = document.createElement("p");
note.className = "note";
const status = document.getElementById("status");
status.after(button, note);

window.addEventListener("voicelab:judged", ({ detail }) => {
  judged = { ...detail, at: new Date() };
  button.hidden = false;
  button.disabled = false;
  note.textContent = `Judged: ${detail.verdict ? `refused (${detail.verdict})` : "accepted"}. Not saved yet.`;
});

/* Mono 32-bit float WAV of the samples, exactly. */
function wav(pcm, rate) {
  const data = pcm.length * 4, buf = new ArrayBuffer(44 + data), v = new DataView(buf);
  const str = (o, x) => { for (let i = 0; i < x.length; i++) v.setUint8(o + i, x.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + data, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 3, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 32, true);
  str(36, "data"); v.setUint32(40, data, true);
  new Float32Array(buf, 44).set(pcm);
  return buf;
}

const post = async (name, body, type) => {
  const r = await fetch(`/__dev/save?name=${encodeURIComponent(name)}`, { method: "POST", body, headers: { "content-type": type } });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.text();
};

button.addEventListener("click", async () => {
  if (!judged) return;
  button.disabled = true;
  const stamp = judged.at.toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
  const { pcm, rate, captureRate, result, gate, analysisReason, checks, verdict } = judged;
  const report = {
    savedAt: new Date().toISOString(),
    recording: { file: `${stamp}-recording.wav`, rate, samples: pcm.length, seconds: pcm.length / rate, captureRate },
    verdict, message: verdict ? gateMessage(verdict) : null,
    checks, thresholds: GATE,
    analyze: { reason: analysisReason, gate },
    measureVoice: { evidence: result.evidence, metrics: result.metrics, floored: result.floored },
    userAgent: navigator.userAgent,
  };
  try {
    const a = await post(`${stamp}-recording.wav`, wav(pcm, rate), "audio/wav");
    const b = await post(`${stamp}-gate.json`, JSON.stringify(report, null, 2), "application/json");
    note.textContent = `Saved: ${a} and ${b}`;
  } catch (err) {
    note.textContent = `Could not save: ${err.message}`;
    button.disabled = false;
  }
});
