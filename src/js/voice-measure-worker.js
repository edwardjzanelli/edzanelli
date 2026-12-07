/* Voice: measureVoice off the main thread. It takes about 3.5 s on 45 s of speech, which would freeze the page.
   vendor/voice-health-browser.js is SeniorMinder's measurement, built by npm run build:voice. */

import { measureVoice, measuredWav } from "./vendor/voice-health-browser.js";

/* The result, and the exact samples it measured as a 16 kHz mono 32-bit float WAV (SeniorMinder's measuredWav), for
   the "Download the recording" button. Built here, kept in the page's memory only, never sent anywhere. */
self.onmessage = ({ data }) => {
  try {
    const opts = typeof data.transcript === "string" ? { transcript: data.transcript, transcriptSource: "whisper" } : {};
    const result = measureVoice(data.pcm, opts);
    const wav = measuredWav(data.pcm);
    self.postMessage({ ok: true, result, wav }, [wav.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, error: err.message });
  }
};
