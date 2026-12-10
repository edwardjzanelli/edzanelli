/* Voice lab: the recording, from the microphone's track. No DOM: the page hands it the stream, and the targeted test
   hands it Chromium's fake microphone playing the reading fixture, so the test records through this code.

   RECORDING DROPS NOTHING. Where the browser can read the track itself (MediaStreamTrackProcessor: Chrome, Edge),
   the recording is every frame the microphone delivers, in the microphone's own time. Through an AudioContext the
   recording runs on the output device's clock instead: on this laptop, with the output device busy, that clock ran
   17-33 % slow, and a 60 s read recorded as 40-50 s. The track's frames wait in a buffer (FRAMES_BUFFERED, about 20 s
   of 10 ms frames) while the page is busy, so a busy page delays them but never loses one. At Stop every frame
   captured before the press is read, however many are still waiting (each frame carries its capture time, on the
   page's clock), and only then is the track ended: ending it first throws the waiting frames away (measured: a page
   blocked 0.9 s in every second lost the last 0.9 s). Other browsers record through an
   AudioWorklet (voice-capture-worklet.js), as the Voice page does. */

/* THE RECORDING. The samples, at the microphone's rate, kept in the order they came (push); at Stop, to16k() is the
   whole recording at 16 kHz. The page and the targeted test both keep the recording here. */
export function createRecording(rate, resample) {
  const chunks = [];
  let frames = 0;
  const samples = () => {
    const out = new Float32Array(frames);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  };
  return {
    rate,
    get frames() { return frames; },
    push(block) { chunks.push(block); frames += block.length; },
    samples,
    to16k: () => resample(samples(), rate),
    clear() { chunks.length = 0; frames = 0; },
  };
}

const FRAMES_BUFFERED = 2000;
const LAST_FRAME_WAIT_MS = 500;   // at Stop, a microphone that sends nothing for this long has nothing more to send

/* Opens the recording of `stream`'s audio track. Resolves with { rate, via: "track" | "context", start(onBlock),
   stop(at), close() }: from start(), onBlock(samples) gets the samples in order, mono, at `rate`; stop(at) ends the
   recording at `at` (performance.now(), Stop's press) and resolves once every sample captured before it has gone to
   onBlock; close() drops it without waiting. */
export async function openCapture(stream, { worklet = "js/voice-capture-worklet.js" } = {}) {
  const track = stream.getAudioTracks()[0];
  if (globalThis.MediaStreamTrackProcessor) return openTrack(track);
  return openContext(stream, worklet);
}

async function openTrack(track) {
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: FRAMES_BUFFERED }).readable.getReader();
  const first = await reader.read();
  if (first.done) throw new Error("the microphone track ended");
  let open = true, onBlock = null, end = Infinity;   // end: Stop's press, in the frames' microseconds
  // Hands the frame on, up to `end`; false once the frame reaches it.
  const hand = (value) => {
    const ch = value.numberOfChannels, from = value.timestamp, frames = value.numberOfFrames, rate = value.sampleRate;
    const n = Math.max(0, Math.min(frames, Math.round(((end - from) / 1e6) * rate)));
    const mono = new Float32Array(n);
    const plane = ch > 1 ? new Float32Array(n) : mono;
    for (let c = 0; c < ch; c++) {
      if (n) value.copyTo(plane, { planeIndex: c, format: "f32-planar", frameCount: n });
      if (plane !== mono) for (let i = 0; i < n; i++) mono[i] += plane[i];
    }
    if (ch > 1) for (let i = 0; i < n; i++) mono[i] /= ch;
    value.close();
    if (open && n) onBlock(mono);
    return n === frames && from + (n / rate) * 1e6 < end;
  };
  const rate = first.value.sampleRate;
  // Every frame, in order, until one reaches Stop's press.
  let drained = null, stopping = false;
  const quiet = () => new Promise((resolve) => setTimeout(() => resolve(null), LAST_FRAME_WAIT_MS));
  const drain = async () => {
    if (!hand(first.value)) return;
    for (;;) {
      let next;
      try {
        next = await (stopping ? Promise.race([reader.read(), quiet()]) : reader.read());
      } catch { return; }
      if (!next || next.done) return;
      if (!hand(next.value)) return;
    }
  };
  return {
    rate,
    via: "track",
    start(fn) { onBlock = fn; drained = drain(); },
    async stop(at = performance.now()) {
      end = Math.round(at * 1000);
      stopping = true;
      await drained;
      open = false;
      reader.cancel().catch(() => {});
      track.stop();
    },
    close() { open = false; reader.cancel().catch(() => {}); track.stop(); },
  };
}

async function openContext(stream, worklet) {
  const ctx = new AudioContext();
  try {
    await ctx.audioWorklet.addModule(worklet);
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "voice-capture");
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node).connect(mute).connect(ctx.destination);
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    const close = () => { node.port.onmessage = null; ctx.close().catch(() => {}); };
    return { rate: ctx.sampleRate, via: "context", start(onBlock) { node.port.onmessage = ({ data }) => onBlock(data); }, async stop() { close(); }, close };
  } catch (err) {
    ctx.close().catch(() => {});
    throw err;
  }
}
