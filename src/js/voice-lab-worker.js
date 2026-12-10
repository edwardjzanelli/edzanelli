/* Voice lab: the heavy work, off the main thread. voice-lab-prepare.js starts several of these at Stop, each with one
   job: one measures the recording, one analyses it, the tuners solve the tuned sliders' steps (each slider's Hear-it
   step first, on the whole recording); the page keeps one to render and one to measure each render. Nothing here sends anything
   anywhere; the audio comes from the page and goes back to it.

   measureVoice is the Voice page's module (vendor/voice-health-browser.js); the rest of the metric code the lab reads
   (the pitch track, period marks, pauses, syllables, floors) is vendor/voice-lab-analysis.js, built from the same
   vendored SeniorMinder source. */

import { measureVoice as measureVoiceVendored } from "./vendor/voice-health-browser.js";
import { withSiteMeasure } from "./voice-site-floors.js";
import * as lab from "./vendor/voice-lab-analysis.js";
import { analyze, createSpreadTuner, createTuner, lostReadings, render, settingsOf, sliderByKey, solveHear, stepSettings, volumeStdOf } from "./voice-lab-engine.js";

/* The Voice page's measurement, site floors included (voice-site-floors.js), for the recording, every render and
   every tuner check alike. */
const measureVoice = withSiteMeasure(measureVoiceVendored);
const tools = { ...lab, measureVoice };
let pcm = null;
let analysis = null;
let queue = [];   // the tuner's steps still to solve, next first

const opts = (transcript) => (typeof transcript === "string" ? { transcript, transcriptSource: "whisper" } : {});
const fail = (data, err) => self.postMessage({ type: "error", id: data.id, job: data.type, error: err.message || String(err) });

self.onmessage = ({ data }) => {
  try {
    if (data.type === "measure-recording") {
      // The recording, measured exactly as the Voice page measures it.
      self.postMessage({ type: "recording-measured", result: measureVoice(data.pcm, opts(data.transcript)) });
    } else if (data.type === "analyze") {
      self.postMessage({ type: "analyzed", analysis: analyze(data.pcm, tools) });
    } else if (data.type === "init") {
      // The recording and its analysis, nothing recomputed.
      pcm = data.pcm;
      analysis = data.analysis;
      self.postMessage({ type: "ready" });
    } else if (data.type === "render") {
      let last = 0;
      const { audio, warp } = render(pcm, analysis, settingsOf(data.stops, data.tuning), {
        onProgress: (f) => {
          if (f - last >= 0.1 || f === 1) { last = f; self.postMessage({ type: "progress", id: data.id, fraction: f }); }
        },
      });
      self.postMessage({ type: "rendered", id: data.id, audio, warp: { inK: warp.inK, outK: warp.outK, length: warp.length } }, [audio.buffer]);
    } else if (data.type === "measure") {
      // With loudness variation unrounded (the metric's own std_dev before measureVoice rounds it): the lab shows it
      // to 0.01 dB (SPREAD_DIGITS).
      self.postMessage({ type: "measured", id: data.id, result: measureVoice(data.audio, opts(data.transcript)), volumeStd: volumeStdOf(data.audio, tools) });
    } else if (data.type === "tune") {
      // One step at a time, yielding between steps, so a "prioritize" can put the step being touched next.
      const tuner = data.key === "gainVar"
        ? createSpreadTuner(pcm, analysis, tools, { guess: data.guess, recorded: analysis.recorded.volumeStd })
        : createTuner(pcm, analysis, data.key, tools, { guess: data.guess, whole: data.whole, through: data.through || null, known: data.known || null });
      queue = data.order.slice();
      const step = () => {
        try {
          if (!queue.length) { self.postMessage({ type: "tuned", key: data.key, ...tuner.result() }); return; }
          const stop = queue.shift();
          self.postMessage({ type: "tuned-stop", key: data.key, stop, ...tuner.solve(stop), known: tuner.known ? tuner.known() : null });
          setTimeout(step, 0);
        } catch (err) { fail(data, err); }
      };
      setTimeout(step, 0);
    } else if (data.type === "hear") {
      // The Hear-it step, on the whole recording (solveHear), one reading at a time.
      const recorded = analysis.recorded[data.key];
      const answer = solveHear(pcm, analysis, data.key, tools, { guess: data.guess, recorded });
      self.postMessage({ type: "tuned-stop", key: data.key, stop: sliderByKey[data.key].hear, ...answer });
    } else if (data.type === "solve-step") {
      // A step the visitor reached before it was tuned: solved on its own, now, in as few readings as the Hear-it
      // step (solveHear at that stop; loudness variation by its own tuner, which needs only a few cheap readings).
      const answer = data.key === "gainVar"
        ? createSpreadTuner(pcm, analysis, tools, { guess: data.guess, recorded: analysis.recorded.volumeStd }).solve(data.stop)
        : solveHear(pcm, analysis, data.key, tools, { guess: data.guess, recorded: analysis.recorded[data.key], stop: data.stop, through: data.through || null });
      self.postMessage({ type: "tuned-stop", key: data.key, stop: data.stop, ...answer });
    } else if (data.type === "check") {
      // Can the measurement follow this step? Its render, that slider alone, measured exactly as the page measures a
      // render, with the readings it withholds that the recording has (lost).
      const audio = render(pcm, analysis, stepSettings(data.key, data.scale)).audio;
      const result = measureVoice(audio, {});
      self.postMessage({ type: "checked", key: data.key, stop: data.stop, result, volumeStd: volumeStdOf(audio, tools), lost: lostReadings(data.recordedFloored, result) });
    } else if (data.type === "measure-at") {
      // One reading of a reached step's search, taken as the page measures: the step's render, that slider alone at
      // this scale, by measureVoice. The reading that lands is then its own check (lost), with nothing to redo.
      const audio = render(pcm, analysis, stepSettings(data.key, data.scale)).audio;
      const result = measureVoice(audio, {});
      const volumeStd = volumeStdOf(audio, tools);
      const metric = sliderByKey[data.key].metric;
      const y = data.key === "gainVar" ? volumeStd : metric.split(".").reduce((o, k) => (o == null ? o : o[k]), result.metrics);
      self.postMessage({ type: "measured-at", key: data.key, scale: data.scale, y: Number.isFinite(y) ? y : null, result, volumeStd, lost: lostReadings(data.recordedFloored, result) });
    } else if (data.type === "drop") {
      // Steps no longer this tuner's: taken by a reached step's own worker, or past the slider's end.
      queue = queue.filter((s) => !data.stops.includes(s));
    } else if (data.type === "prioritize") {
      const i = queue.indexOf(data.stop);
      if (i > 0) { queue.splice(i, 1); queue.unshift(data.stop); }
    } else if (data.type === "give") {
      // Hands the last `count` steps not yet started to another worker.
      const stops = data.count > 0 ? queue.splice(Math.max(0, queue.length - data.count)) : [];
      self.postMessage({ type: "given", stops });
    }
  } catch (err) {
    fail(data, err);
  }
};
