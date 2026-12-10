/* Voice lab: the words, counted while you read, so the word rate is ready within its bound (WORDS_BOUND_MS) of Stop
   however long the recording. No DOM: the page feeds it the microphone's blocks, and the targeted test feeds it the
   blocks it records from Chromium's fake microphone playing the reading fixture.

   The method is the Voice page's: Whisper's words over your speaking time, which measureVoice works out from the
   transcript. Only the transcribing is split. Whisper reads 30 s at a time and every call costs about as much as a
   full 30 s window, so the recording is cut into chunks while you read, each at the middle of a pause (no word is
   cut), and each chunk is transcribed as soon as it is cut. The chunks' texts, in order, joined by a space, are the
   transcript.

   THE JOIN AT STOP. Only the stretch since the last cut is left. Whisper given a few seconds alone hears less well
   than it does with the sentence around them: on the reading fixture a 5 s stretch alone gained an "and" the whole
   clip does not have. So a short stretch is never sent alone: it goes with the chunk before it, as one call, in place
   of that chunk's own (cancelled if it is still running). A longer one goes alone, to whichever Whisper worker is
   free, alongside any chunk still running. A stretch with no speech in it is not sent: Whisper given silence can
   invent a word or two.

   WHISPER GIVES WAY. While you read, one chunk is transcribed at a time (limit 1), so Whisper never takes more than a
   core from the recording; if it falls behind, its chunks wait and are transcribed after Stop. At Stop the page
   pauses the pool (pause): a chunk still being transcribed is stopped and put back at the head of the queue, and
   nothing of Whisper's runs until every Hear-it step is tuned (READY_BOUND_MS); then resume() starts the queue on
   every worker, and the word count is in within WORDS_BOUND_MS of Stop. */

// Ed's ruling after round 13: 35 s (was 30 s; throttled page runs read 26-31 s).
export const WORDS_BOUND_MS = 35000;

export const CHUNK = {
  minSeconds: 8,       // a chunk is cut at the first pause after this much
  maxSeconds: 14,      // and at the quietest moment of its last few seconds if no pause comes
  shortSeconds: 6,     // a stretch left at Stop under this goes with the chunk before it
  pauseSeconds: 0.3,   // a pause: this long under the quiet line
  quietDb: 30,         // the quiet line: this far under the loudest 20 ms frame so far
  frameSeconds: 0.02,
  searchSeconds: 4,    // where a chunk with no pause is cut: the quietest frame of its last this-many seconds
};

/* Whisper workers (each a Promise of a loaded voice-whisper-worker.js), one call at a time each. call(pcm) returns a
   Promise of the text, on whichever worker is free first, with cancel(): a waiting call is dropped, a running one's
   worker is stopped and replaced by respawn() once no call is running or waiting: loading a model takes a core for a
   second or two, and a cancel comes at Stop, when Whisper's last call needs every core it can get. */
export function whisperPool(loaded, { respawn = null, limit = Infinity } = {}) {
  const workers = [];
  const queue = [];
  let failed = null;
  let owed = 0;     // workers stopped by cancel(), to replace when the pool is idle
  let paused = false;
  let parked = 0;   // workers stopped by pause(), to replace at resume()
  const next = () => {
    if (failed) { for (const job of queue.splice(0)) job.reject(failed); return; }
    if (paused) return;
    if (owed && respawn && !queue.length && !workers.some((w) => w.busy)) { const n = owed; owed = 0; for (let i = 0; i < n; i++) add(respawn()); }
    for (const w of workers) {
      if (!queue.length) return;
      if (workers.filter((v) => v.busy).length >= limit) return;
      if (w.busy || !w.worker) continue;
      const job = queue.shift();
      w.busy = job;
      job.w = w;
      const done = () => { w.busy = null; job.w = null; next(); };
      w.worker.onmessage = ({ data }) => {
        if (data.type === "text") { done(); job.resolve(data.text); }
        else if (data.type === "error") { done(); job.reject(new Error(data.error)); }
      };
      w.worker.onerror = (e) => { done(); job.reject(new Error(e.message || "the worker failed")); };
      w.worker.postMessage({ type: "transcribe", pcm: job.pcm });
    }
  };
  const add = (promise) => {
    const w = { worker: null, busy: null };
    workers.push(w);
    promise.then((worker) => { w.worker = worker; next(); }, (err) => {
      workers.splice(workers.indexOf(w), 1);
      if (!workers.length) { failed = err; next(); }
    });
  };
  for (const p of loaded) add(p);
  return {
    add,
    /* At most n calls at once. */
    setLimit(n) { limit = n; next(); },
    /* Nothing runs until resume(): a running call's worker is stopped, and the call goes back to the head of the queue. */
    pause() {
      paused = true;
      const back = [];
      for (const w of workers.slice()) {
        if (!w.busy) continue;
        const job = w.busy;
        w.worker.terminate();
        workers.splice(workers.indexOf(w), 1);
        job.w = null;
        back.push(job);
        parked++;
      }
      queue.unshift(...back);
    },
    resume() {
      if (!paused) return;
      paused = false;
      const n = respawn ? parked : 0;
      parked = 0;
      for (let i = 0; i < n; i++) add(respawn());
      next();
    },
    call(pcm) {
      const job = { pcm, w: null };
      const p = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      p.cancel = () => {
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        else if (job.w) {
          const w = job.w;
          w.worker.terminate();
          workers.splice(workers.indexOf(w), 1);
          owed++;
        }
        job.reject(new Error("cancelled"));
        next();
      };
      p.catch(() => {});
      queue.push(job);
      next();
      return p;
    },
    terminate: () => { for (const w of workers) if (w.worker) w.worker.terminate(); },
  };
}

/* The chunker. push(block) with the microphone's samples at `rate`; stop() resolves with the transcript, or null if
   Whisper could not run. resample(samples, rate) resolves with 16 kHz samples; transcribe(pcm16k) with the text (a
   Promise that may have cancel()). */
export function createWordCounter({ rate, resample, transcribe }) {
  const frameLen = Math.max(1, Math.round(rate * CHUNK.frameSeconds));
  const pauseFrames = Math.round(CHUNK.pauseSeconds / CHUNK.frameSeconds);
  const searchFrames = Math.round(CHUNK.searchSeconds / CHUNK.frameSeconds);
  let samples = new Float32Array(Math.round(rate * (CHUNK.maxSeconds + 2)));   // the current chunk
  let length = 0;
  const frameDb = [];      // the current chunk's 20 ms frames, dB
  let loudDb = -Infinity;  // the loudest frame so far, of the whole recording
  let quietRun = 0;
  const chunks = [];       // { samples, speech, text, settled, cancel }, in order

  const speechIn = (from, to) => frameDb.slice(from, to).some((d) => d > loudDb - CHUNK.quietDb);
  const send = (pcm, speech) => {
    const chunk = { samples: pcm, speech, settled: false, call: null, cancelled: false };
    chunk.text = !speech ? Promise.resolve("") : resample(pcm, rate).then((x) => {
      if (chunk.cancelled) throw new Error("cancelled");
      chunk.call = transcribe(x);
      return chunk.call;
    });
    chunk.text.then(() => { chunk.settled = true; }, () => { chunk.settled = true; });
    chunk.cancel = () => { chunk.cancelled = true; if (chunk.call && chunk.call.cancel) chunk.call.cancel(); };
    chunks.push(chunk);
  };
  // Cuts the chunk at frame k: frames before k are sent, the rest start the next chunk.
  const cut = (k) => {
    const at = k * frameLen;
    send(samples.slice(0, at), speechIn(0, k));
    samples.copyWithin(0, at, length);
    length -= at;
    frameDb.splice(0, k);
    quietRun = Math.min(quietRun, frameDb.length);
  };
  const onFrame = (db) => {
    frameDb.push(db);
    if (db > loudDb) loudDb = db;
    quietRun = db < loudDb - CHUNK.quietDb ? quietRun + 1 : 0;
    const seconds = frameDb.length * CHUNK.frameSeconds;
    if (seconds >= CHUNK.minSeconds && quietRun >= pauseFrames) {
      cut(frameDb.length - Math.floor(quietRun / 2));
    } else if (seconds >= CHUNK.maxSeconds) {
      let best = frameDb.length - 1;
      for (let i = Math.max(1, frameDb.length - searchFrames); i < frameDb.length; i++) if (frameDb[i] < frameDb[best]) best = i;
      cut(best);
    }
  };
  let framed = 0;   // samples of the current chunk already framed
  return {
    push(block) {
      if (length + block.length > samples.length) {
        const bigger = new Float32Array(Math.max(samples.length * 2, length + block.length));
        bigger.set(samples.subarray(0, length));
        samples = bigger;
      }
      samples.set(block, length);
      length += block.length;
      while (framed + frameLen <= length) {
        let s = 0;
        for (let i = framed; i < framed + frameLen; i++) s += samples[i] * samples[i];
        framed += frameLen;
        const before = frameDb.length;
        onFrame(10 * Math.log10(s / frameLen + 1e-12));
        if (frameDb.length < before + 1) framed = frameDb.length * frameLen;   // a cut moved the frames
      }
    },
    async stop() {
      const tail = samples.slice(0, length);
      const speech = length > 0 && speechIn(0, frameDb.length);
      length = 0;
      const last = chunks[chunks.length - 1];
      if (speech && last && last.speech && tail.length < CHUNK.shortSeconds * rate) {
        // The join: the last chunk and the stretch after it, as one call.
        last.cancel();
        chunks.pop();
        const both = new Float32Array(last.samples.length + tail.length);
        both.set(last.samples);
        both.set(tail, last.samples.length);
        send(both, true);
      } else if (speech) {
        send(tail, true);
      }
      try {
        const all = await Promise.all(chunks.map((c) => c.text));
        return all.map((t) => (t || "").trim()).filter(Boolean).join(" ");
      } catch {
        return null;
      }
    },
  };
}
