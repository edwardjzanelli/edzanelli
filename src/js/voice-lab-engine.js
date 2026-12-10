/* The Voice lab's engine: no DOM, no worker, no audio device, so the test can run it in Node.

   The metric code is handed in as `tools` ({ measureVoice } from voice-health-browser.js, the Voice page's module,
   plus the pieces voice-lab-analysis.js re-exports from the same vendored SeniorMinder source). Nothing here measures
   a voice by its own arithmetic: every "as recorded" and "measured" number comes from that code. What is here is the
   resynthesis, the targets the sliders aim at, and the search that tunes jitter, shimmer and breath noise against
   the metric code.

   THE RESYNTHESIS is TD-PSOLA (time-domain pitch-synchronous overlap-add) on the pitch tracker's own glottal period
   marks (MetricsCalculator.periodMarks, the marks jitter is measured on). Every voiced grain is two periods of the
   recording centred on one mark; outside voiced runs the grains are short fixed-hop slices. One pass plans the
   synthesis marks, applying every slider together, then overlap-adds the grains:
     where a grain goes     word rate (the time warp), pitch, pitch variability, jitter
     how loud a grain is    shimmer, loudness, loudness variation
     what is added to it    breath noise, for harmonics-to-noise
   then a first-order treble tilt for brightness, and the result is clipped at full scale as a real recording would be.
   Every random draw comes from a seeded generator, one stream per slider, so the same settings always give the same
   audio, and moving one slider never reshuffles another's. */

export const SR = 16000;

/* The render bound: a 60 s recording renders within this on a mid-range laptop; longer recordings in proportion. */
export const RENDER_BOUND_MS = 2000;

/* ---------- the sliders ---------- */

const pct = (digits) => (v) => `${(v * 100).toFixed(digits)}%`;
const times = (v) => `${v.toFixed(1)}x`;
const signed = (unit, digits = 0) => (v) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)} ${unit}`;

/* Each slider has 11 stops, 0 to 10, each 10% of its range. `neutral` is the stop that leaves the recording as it
   was ("as recorded"). `hear` is the stop "Hear it" sets: the lowest I judge clearly audible. `metric` is the reading
   it aims at, by the Voice page's key. A reading a 15 s read cannot measure has no slider (NO_SLIDER). */
export const SLIDERS = [
  {
    key: "rate", title: "Word rate", min: 0.6, max: 1.6, neutral: 4, hear: 7, format: times, metric: "cadence.wpm",
    plain: "Faster or slower talking, with the pauses left exactly as they were.",
    measures: "Words per minute of actual speaking: the words Whisper heard, over the time you were speaking, pauses left out.",
    listen: "Listen for the words themselves rushing or dragging while the gaps between phrases stay the same length.",
  },
  {
    key: "pitch", title: "Average pitch", min: -5, max: 5, neutral: 5, hear: 7, format: signed("semitones"), metric: "pitch.mean_hz",
    plain: "A higher or lower voice, as if someone else were speaking.",
    measures: "The average frequency your vocal folds vibrated at while you were voicing.",
    listen: "Listen for the whole voice sitting higher or lower, while the melody of each phrase keeps its shape.",
  },
  {
    key: "pitchVar", title: "Pitch variation", min: 0, max: 2, neutral: 5, hear: 2, format: pct(0), metric: "pitch.variation_st",
    plain: "A flat, robotic monotone at one end; a sing-song, over-the-top melody at the other.",
    measures: "How far your pitch moves around its middle, in semitones.",
    listen: "Listen for the rise and fall of each phrase flattening out, or swinging wider.",
  },
  {
    key: "jitter", title: "Jitter", min: 0, max: 0.03, neutral: 0, hear: 5, format: pct(1), metric: "voiceQuality.jitter", tuned: true,
    plain: "A rough, gravelly wobble in the pitch, like a voice that is strained or hoarse.",
    measures: "How much the length of one vocal fold vibration differs from the next, on average.",
    listen: "Listen inside the vowels: the tone stops being smooth and turns grainy and rough.",
  },
  {
    // 10.5% added is the most the metric follows on the reading fixture (it reads 24.4% there, target 24.4%); past
    // it the reading saturates, because pairs of cycles more than 1.6x apart in strength are not counted.
    key: "shimmer", title: "Shimmer", min: 0, max: 0.105, neutral: 0, hear: 8, format: pct(1), metric: "voiceQuality.shimmer", tuned: true,
    plain: "A crackly unevenness in loudness, cycle by cycle, like a voice that is weak or worn.",
    measures: "How much the strength of one vocal fold vibration differs from the next, on average.",
    listen: "Listen inside the vowels for a fine crackle or buzz, not for whole words getting louder.",
  },
  {
    // 6 dB down is where the metric stops following on the reading fixture (5.5 dB as recorded): at 6.5 dB and more
    // it still reads −0.4 dB, and from 8 dB the pitch tracker loses the voice in the breath.
    key: "hnr", title: "Harmonics to noise", min: 0, max: 6, neutral: 0, hear: 6, format: (v) => (v === 0 ? "0 dB" : `−${v.toFixed(1)} dB`), metric: "voiceQuality.harmonic_to_noise", tuned: true,
    plain: "Breathy and airy, like a whisper mixed into the voice.",
    measures: "How much of your voiced sound is clean tone rather than breath and noise. This slider lowers it.",
    listen: "Listen for a hiss riding along with every vowel, as if you were speaking with a lot of air.",
  },
  {
    key: "gain", title: "Loudness", min: -10, max: 10, neutral: 5, hear: 2, format: signed("dB"), metric: "volume.mean_db",
    plain: "The whole recording quieter or louder, as if you had moved away from the microphone or closer to it.",
    measures: "How loud your speech was on average, in decibels below the loudest level the recording can hold.",
    listen: "Listen for everything changing level together, with nothing else about the voice changing.",
  },
  {
    key: "gainVar", title: "Loudness variation", min: 0, max: 6, neutral: 0, hear: 8, format: (v) => (v === 0 ? "0 dB" : `±${v.toFixed(1)} dB`), metric: "volume.std_dev",
    plain: "Some syllables punched out loud and others dropped away, at random.",
    measures: "How much your loudness moves around its average while you talk.",
    listen: "Listen for syllables jumping forward and falling back, like a bad phone line.",
  },
  {
    key: "tilt", title: "Brightness", min: -10, max: 10, neutral: 5, hear: 8, format: signed("dB"), metric: "voiceQuality.spectral_centroid",
    plain: "Muffled and dark at one end, thin and bright at the other, like turning a stereo's treble down or up.",
    measures: "The balance point of your voice’s frequencies: higher is brighter, lower is darker or more muffled.",
    listen: "Listen for the s sounds and the edge of the voice: dulled at the bottom, sharpened at the top.",
  },
];

export const sliderByKey = Object.fromEntries(SLIDERS.map((s) => [s.key, s]));

/* THE READ, and the readings without a slider. The page asks for about READ_SECONDS, refuses a recording under
   MIN_READ_SECONDS (too short for every slider's reading to be measured) and stops itself at MAX_READ_SECONDS.
   SeniorMinder's floors (vendor/seniorminder/packages/voice/src/ReliabilityFloors.js, FLOORS) decide which readings a
   15 s read can measure; on the reading fixture, cut to 15 and 20 s: rate variability needs 26 rate windows and has
   9 and 13 (about 35 s of speech reaches 26), and pause length needs 14.3 s from the first word to the last and has
   14.35 s only on a cut that ends mid-word: a 15 s read with the usual half second of quiet either side has about
   14. Neither has a slider. Every other slider's reading clears its floor on a 15 s read with room to spare. */
export const READ_SECONDS = 20;
export const MIN_READ_SECONDS = 15;
export const MAX_READ_SECONDS = 30;
export const NO_SLIDER = ["cadence.speech_rate_variability_windowed", "cadence.pause_duration_avg"];

/* The value at a stop. */
export const stopValue = (slider, stop) => slider.min + (stop * (slider.max - slider.min)) / 10;

/* Every slider at its "as recorded" stop. */
export const neutralStops = () => Object.fromEntries(SLIDERS.map((s) => [s.key, s.neutral]));

/* The sliders that are not at "as recorded", in slider order. */
export const changedKeys = (stops) => SLIDERS.filter((s) => stops[s.key] !== s.neutral).map((s) => s.key);
/* WHAT HEAR IT PLAYS: it never moves a slider. With the slider away from as recorded, the version as every slider is
   set now; with it at as recorded, that slider's example step with only that slider changed: its Hear-it stop, or,
   on a recording whose measurement cannot follow the slider that far, the last step it can (exampleStop).
   Returns { example, stops } where stops are the stops to render; the stops given are not changed. */
export function hearPlan(stops, key, exampleStop = sliderByKey[key].hear) {
  const s = sliderByKey[key];
  return stops[key] === s.neutral
    ? { example: true, stops: { ...neutralStops(), [key]: exampleStop } }
    : { example: false, stops: { ...stops } };
}

/* WHAT EACH STOP IS CALLED: the reading it gives on this recording, never the amount it adds. At as recorded, the
   recording's own reading ("Shimmer 16.4 % (as recorded)"); at any other stop, the reading that stop aims at (its
   target, as the page shows readings), with the change it makes after it, smaller and marked as a change
   ("+8.4 %"). Brightness has no target, so its stops say the tilt, as a change. recorded and reading are the texts
   the page shows for the recording's reading and for this stop's target (reading null while there is none yet). */
export function addedText(s, stop) {
  const t = s.format(stopValue(s, stop));
  if (s.key === "jitter" || s.key === "shimmer") return `+${t}`;
  if (s.key === "pitchVar") return `${t} of your variation`;
  if (s.key === "rate") return `${t} your speed`;
  if (s.key === "tilt") return `${t} of treble`;
  return t;
}
/* A reading as a slider card writes it, in the slider's own unit: the Voice page's digits (jitter to 0.1 %, loudness
   variation to 0.01 dB, as the lab shows them), with the word rate in wpm. The label, the line under Hear it and the
   Played sentence all write readings with this, so the three always agree. */
const CARD_READING = {
  "cadence.wpm": [(v) => v.toFixed(0), "wpm"],
  "pitch.mean_hz": [(v) => v.toFixed(0), "Hz"],
  "pitch.variation_st": [(v) => v.toFixed(1), "semitones"],
  "voiceQuality.jitter": [(v) => (v * 100).toFixed(1), "%"],
  "voiceQuality.shimmer": [(v) => (v * 100).toFixed(1), "%"],
  "voiceQuality.harmonic_to_noise": [(v) => v.toFixed(1), "dB"],
  "volume.mean_db": [(v) => v.toFixed(1), "dBFS"],
  "volume.std_dev": [(v) => v.toFixed(2), "dB"],
  "voiceQuality.spectral_centroid": [(v) => v.toFixed(0), "Hz"],
};
export function readingText(metricKey, v) {
  const [fmt, unit] = CARD_READING[metricKey];
  return `${fmt(v)} ${unit}`;
}

/* THE LINE UNDER HEAR IT: what it will play, as two readings, "Yours: … → Changed: …", the same words whether the
   changed version is the slider's example or the visitor's setting (the Played sentence says which). yours is the
   recording's reading; changed is the MEASURED reading of the render that plays second, never a target. Texts, as
   readingText writes them (measuredText), or a word while there is none yet ("tuning…", "measuring…"). */
export function hearLine(yours, changed) {
  return { yours: `Yours: ${yours}`, changed: `Changed: ${changed}` };
}

/* A measured reading as a card writes it: measureVoice's result for a render (with loudness variation from the
   metric's own unrounded std_dev, volumeStd), by readingText; null when measureVoice withheld it. */
export function measuredText(metricKey, result, volumeStd = null) {
  const v = metricKey === "volume.std_dev" ? volumeStd : metricKey.split(".").reduce((o, k) => (o == null ? o : o[k]), result && result.metrics);
  return Number.isFinite(v) ? readingText(metricKey, v) : null;
}

/* A slider's label: at as recorded, the recording's reading; at any other stop, the measured reading of the render on
   show (reading), with the change the stop makes beside it, smaller and marked as a change. */
export function stopLabel(s, stop, { recorded, reading }) {
  if (stop === s.neutral) return { main: `${s.title} ${recorded} (as recorded)`, added: null };
  return { main: `${s.title} ${reading ?? "…"}`, added: addedText(s, stop) };
}

/* THE STEPS THE MEASUREMENT CAN FOLLOW. A tuned slider's step is offered only if the measurement follows it on this
   recording: the step's render, that slider alone, reaches its target (the tuner's reachable) and measureVoice still
   gives every reading it gives for the recording (lostReadings is empty). The slider ends at the last such step. */
export function lostReadings(recordedFloored, result) {
  return result.floored.map((f) => f.metric).filter((m) => !recordedFloored.includes(m));
}
/* The render settings of one tuned slider's step alone, at its scale: what the checks render (the same render the
   page makes for that slider's example, settingsOf with every other slider as recorded). */
export const stepSettings = (key, scale) => ({ ...NEUTRAL, [key === "gainVar" ? "spreadDb" : FIELD[key]]: scale });

/* One slider back to its as-recorded stop, every other where it is: a card's Reset. */
export const resetStop = (stops, key) => ({ ...stops, [key]: sliderByKey[key].neutral });
/* The page's "Changed:" line for these stops. */
export function changedText(stops) {
  const keys = changedKeys(stops);
  return keys.length
    ? `Changed: ${keys.map((k) => sliderByKey[k].title.toLowerCase()).join(", ")}.`
    : "Changed: nothing yet, everything is as recorded.";
}

/* ---------- seeded randomness ---------- */

/* mulberry32: a small, fast, seeded uniform generator. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* A seeded standard normal stream (Box-Muller). */
export function gauss(seed) {
  const u = rng(seed);
  let spare = null;
  return () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    let a = 0;
    while (a === 0) a = u();
    const b = u(), r = Math.sqrt(-2 * Math.log(a));
    spare = r * Math.sin(2 * Math.PI * b);
    return r * Math.cos(2 * Math.PI * b);
  };
}

const SEED = { jitter: 0x1a77e5, shimmer: 0x5a1e3b, noise: 0x0b2ea7, syllable: 0x5e1ab1, scatter: 0x5ca77e };

/* The loudness-variation slider's syllable levels, in units of the spread: n values evenly spaced from -1 to 1, in a
   seeded shuffled order, so every syllable moves by at most the spread and the spread is the same on every recording. */
export function spreadOf(n) {
  if (n < 2) return Array(n).fill(0);
  const z = Array.from({ length: n }, (_, i) => -1 + (2 * i) / (n - 1));
  const u = rng(SEED.syllable);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(u() * (i + 1)); [z[i], z[j]] = [z[j], z[i]]; }
  return z;
}

/* ---------- analysis, once per recording ---------- */

/* The quality gate's limits. The two recording-quality ones are the Voice page's own (SignalQuality's). */
export const GATE = {
  minReadSeconds: MIN_READ_SECONDS,   // the recording, Start to Stop
  minSpanSeconds: 3,      // from the first word to the last
  clipLimit: 0.0049,      // the clipped share of the speech over which voice quality is withheld
  snrLimitDb: 21,         // the speech-above-the-room level under which it is withheld
  quietDb: -40,           // under SNR's limit, a speech level under this is a quiet voice, not a loud room
  minPeriods: 200,        // glottal periods marked, about 1.5 s of voicing
  minVoicedShare: 0.25,   // of the speaking time, covered by marked voiced runs
  minAgreement: 0.85,     // of the marked periods, within 20% of the pitch track's own period at that point
};

/* EVERY CHECK OF THE GATE, in the order they decide: the first that fails is the reason the page gives. Each is
   { id, reason, what, value, op, threshold, pass }, value null where the evidence is missing (then it does not fail
   on its own: an earlier check has). pcmLength is the recording's, at 16 kHz; result measureVoice's for it; analysis
   analyze's (its gate inputs are there whether it refused or not). */
export function gateChecks(pcmLength, result, analysis) {
  const m = (result && result.metrics) || {}, ev = (result && result.evidence) || {};
  const g = (analysis && analysis.gate) || {};
  const level = m.volume ? m.volume.mean_db : null;
  const quiet = Number.isFinite(level) && level < GATE.quietDb;
  const check = (id, reason, what, value, op, threshold) => ({
    id, reason, what, value: Number.isFinite(value) || typeof value === "boolean" ? value : null, op, threshold,
    pass: typeof value === "boolean" ? value === threshold : !Number.isFinite(value) ? true : op === ">=" ? value >= threshold : value <= threshold,
  });
  return [
    check("speech", "nospeech", "speech found (measureVoice's speech span)", ev.spanFound !== false && Number.isFinite(m.speechStart), "=", true),
    check("read", "short", "recording length, s", pcmLength / SR, ">=", GATE.minReadSeconds),
    check("span", "short", "first word to last, s (analyze)", g.spanSeconds, ">=", GATE.minSpanSeconds),
    check("clipping", "clipped", "clipped share of the speech (measureVoice evidence.clippedFraction)", ev.clippedFraction, "<=", GATE.clipLimit),
    check("snr", quiet ? "quiet" : "noisy", `speech above the room, dB (measureVoice evidence.snrDb); speech level ${Number.isFinite(level) ? level : "?"} dBFS`, ev.snrDb, ">=", GATE.snrLimitDb),
    check("periods", "voicing", "glottal periods marked (analyze)", g.periods, ">=", GATE.minPeriods),
    check("voiced", "voicing", "share of the speaking time inside marked voiced runs (analyze)", g.voicedShare, ">=", GATE.minVoicedShare),
    check("agreement", "marks", "share of marked periods within 20 % of the pitch track's period, doubled cycles merged (analyze)", g.agreement, ">=", GATE.minAgreement),
  ];
}
/* The reason the gate refuses, or null. */
export const gateVerdict = (checks) => (checks.find((c) => !c.pass) || {}).reason || null;

/* Why the gate refused a recording, in words, by reason. */
export function gateMessage(reason) {
  switch (reason) {
    case "nospeech":
      return "I found no speech in this recording, so there is nothing to play with. If you were speaking, I was probably listening to a different microphone, or yours was muted. Choose the right microphone next to Start, check that it isn’t muted, and record again.";
    case "short":
      return "This recording is too short. Please read for at least 15 seconds, about the whole passage, then press Stop.";
    case "quiet":
      return "Your voice came through too quietly for me to rebuild it cleanly. Move closer to the microphone or speak up a little, and record again.";
    case "clipped":
      return "This recording was clipped: your voice hit the top of what the recording can hold, and the flattened peaks would turn into crackle when I rebuild it. Move back from the microphone or speak a little softer, and record again.";
    case "noisy":
      return "The room was too loud for me to find your voice’s individual vibrations cleanly, so anything I played back would be noise on noise. Turn off a TV or fan, or move closer to the microphone, and record again.";
    case "voicing":
      return "There was too little voice in this recording for me to rebuild it: most of it was silence, breath or whisper. Read the passage aloud in your normal voice, not a whisper, and record again.";
    case "marks":
      return "I could not follow your voice’s individual vibrations steadily enough to rebuild it cleanly, so I won’t play you something garbled. Please read the passage once more in your normal speaking voice and record again.";
    default:
      return "I could not analyse this recording well enough to rebuild it. Please record again.";
  }
}

const pathValue = (obj, key) => key.split(".").reduce((v, k) => (v == null ? undefined : v[k]), obj);

/* Everything the resynthesis needs, from the metric code, for one recording: the voice half of the gate, and the
   pitch track, marks, pauses and syllables. The speech span is speechSpanOf's, the span measurePcm measures, so it is
   the span measureVoice reports for the same samples. Returns { ok: true, ... } or { ok: false, reason }. Plain arrays
   and numbers only, so it can be posted between workers. */
export function analyze(pcm, tools) {
  const found = tools.speechSpanOf(pcm, SR);
  if (!found.found) return { ok: false, reason: "nospeech", gate: {} };
  const spanStart = found.speechStart, spanEnd = found.speechEnd;
  if (spanEnd - spanStart < GATE.minSpanSeconds) return { ok: false, reason: "short", gate: { spanSeconds: spanEnd - spanStart } };

  const { MetricsCalculator, syllableOnsets, syllableFramePowers, levelGate, DEPTH_DB, VoiceConstants } = tools;
  const mc = new MetricsCalculator();
  // The span exactly as measurePcm cuts it, so the frames and marks are the ones the measurement read.
  const s0 = Math.max(0, Math.floor(spanStart * SR)), s1 = Math.min(pcm.length, Math.ceil(spanEnd * SR));
  const span = pcm.subarray(s0, s1);
  const frameLen = Math.ceil((3 * SR) / VoiceConstants.PITCH.MIN_FREQ);

  // The pitch track: each voiced frame's centre (sample of the clip) and F0.
  const frames = mc.voicedFrames(span);
  const frameAt = Float64Array.from(frames, (f) => s0 + f.start + frameLen / 2);
  const frameF0 = Float64Array.from(frames, (f) => f.pitch);

  // The glottal period marks, as runs of cycle starts in samples of the clip.
  const marks = mc.periodMarks(span);
  // Where the marker put two marks in one cycle of the pitch track's period, the pair is merged (mergeHalfMarks).
  const merged = { pairs: 0 };
  const runs = marks.map((run) => mergeHalfMarks(run.map((p) => s0 + p.pos), frameAt, frameF0, merged)).filter((r) => r.length >= 3);

  // The pauses inside the span, by the one pause detector, as [start, end] samples of the clip.
  const origin = Math.floor(spanStart * SR);
  const pauseInfo = mc.analyzePauses(pcm, spanStart, spanEnd);
  const pauses = pauseInfo.intervals.map(([a, b]) => [origin + a * SR, origin + b * SR]);

  // The syllable onsets, by the one syllable detector, as samples of the clip.
  const loudest = levelGate(syllableFramePowers(span, SR), DEPTH_DB.SYLLABLE).loudest;
  const onsetStep = (VoiceConstants.AUDIO.SYLLABLE_WINDOW_MS / 1000) * SR;
  const onsets = syllableOnsets(span, SR, { loudest }).map((k) => s0 + k * onsetStep);

  // The gate on the marks themselves (the metric code's own marks, doubled cycles merged, before any gap is filled). Every input is kept in
  // `gate`, refused or not, with where the periods that disagree fall: no voiced frame of the pitch track within
  // 50 ms (noFrame), or the period at about half, twice, or some other multiple of the track's (ratio, mark period
  // over track period).
  let periods = 0, agree = 0, voicedSamples = 0;
  const off = { noFrame: 0, half: 0, double: 0, other: 0 };
  let fi = 0;
  for (const run of runs) {
    voicedSamples += run[run.length - 1] - run[0];
    for (let k = 1; k < run.length; k++) {
      const P = run[k] - run[k - 1], mid = (run[k] + run[k - 1]) / 2;
      while (fi + 1 < frameAt.length && Math.abs(frameAt[fi + 1] - mid) <= Math.abs(frameAt[fi] - mid)) fi++;
      periods++;
      if (!frameAt.length || Math.abs(frameAt[fi] - mid) >= 0.05 * SR) { off.noFrame++; continue; }
      const ratio = P * frameF0[fi] / SR;
      if (Math.abs(ratio - 1) <= 0.2) agree++;
      else if (Math.abs(ratio - 0.5) <= 0.1) off.half++;
      else if (Math.abs(ratio - 2) <= 0.4) off.double++;
      else off.other++;
    }
  }
  const speakingSamples = (spanEnd - spanStart - pauseInfo.totalDuration) * SR;
  const gate = {
    spanSeconds: spanEnd - spanStart, speakingSeconds: speakingSamples / SR, voicedFrames: frames.length,
    periods, agreeing: agree, agreement: periods ? agree / periods : null, disagreeing: off, mergedPairs: merged.pairs,
    voicedSeconds: voicedSamples / SR, voicedShare: speakingSamples > 0 ? voicedSamples / speakingSamples : null,
  };
  if (periods < GATE.minPeriods || voicedSamples < GATE.minVoicedShare * speakingSamples) return { ok: false, reason: "voicing", gate };
  if (agree / periods < GATE.minAgreement) return { ok: false, reason: "marks", gate };

  // The marks the resynthesis uses: the metric code's, with the voiced stretches it left unmarked filled in.
  const metricRuns = runs.length;
  const allRuns = fillMarks(pcm, Array.from(frameAt), Array.from(frameF0), runs);

  // Each mark's RMS over its two-period grain: the level the breath noise is scaled to.
  const runRms = allRuns.map((run) => run.map((t, k) => {
    const a = Math.max(0, Math.floor(k > 0 ? run[k - 1] : t - (run[1] - run[0])));
    const b = Math.min(pcm.length, Math.ceil(k < run.length - 1 ? run[k + 1] : t + (t - run[k - 1])));
    let s = 0;
    for (let i = a; i < b; i++) s += pcm[i] * pcm[i];
    return Math.sqrt(s / Math.max(1, b - a));
  }));

  const median = tools.percentile(Array.from(frameF0), 50);
  // The recording's own readings of jitter, shimmer and harmonics to noise are read by each slider's own Hear-it
  // worker (hearStart), side by side, not here: the analysis holds up every Hear-it step.
  const recorded = { jitter: null, shimmer: null, hnr: null, voicedFrames: frames.length, volumeStd: volumeStdOf(span, tools, false) };
  return {
    ok: true,
    recorded,
    length: pcm.length,
    spanStart: s0, spanEnd: s1,
    frameAt: Array.from(frameAt), frameF0: Array.from(frameF0), medianF0: median,
    runs: allRuns, runRms, pauses, onsets, metricRuns,
    markedShare: allRuns.reduce((n, r) => n + r[r.length - 1] - r[0], 0) / speakingSamples,
    activeSeconds: spanEnd - spanStart - pauseInfo.totalDuration,
    pauseSeconds: pauseInfo.totalDuration,
    pauseCount: pauseInfo.count,
    periods, agreement: agree / periods, voicedShare: voicedSamples / speakingSamples, gate,
    excerpt: excerptOf(s0, s1, pauses),
  };
}

/* THE GAP MARKER (the lab's own, not SeniorMinder's). periodMarks ends a run of marks wherever the next cycle matches
   the last one poorly (PERIOD_MATCH_MIN), which is right for measuring jitter, but leaves voiced sound between its runs
   unmarked; time-stretched as plain slices, that sound buzzes at the slice rate. Here every stretch the pitch track
   calls voiced is marked: the metric code's runs are kept as they are, and each gap inside a voiced stretch, and its
   two ends, are stepped across one cycle at a time from the neighbouring mark: the lag within 0.8 to 1.2 of the pitch
   track's period whose cycle best matches the one before (normalized correlation, parabolic peak), the same matching
   periodMarks uses. A step whose best match is under FILL_MATCH_MIN ends the fill there; that sound is left unvoiced.
   Returns the runs of marks, in samples of the clip, in order. */
const FILL_MATCH_MIN = 0.3;

/* One run of marks (samples of the clip) with every doubled cycle merged. The metric code's marker
   (MetricsCalculator.periodMarks) puts a second mark inside a cycle where the waveform has two comparable peaks per
   period: the interval is then about half the pitch track's period there, and the next mark closes the cycle. On a
   real microphone read (round 9) 28 % of the marked periods were such halves, where the pitch track and an
   independent autocorrelation agreed on the period, so the track, not the marker, was right. A mark at 0.4-0.6 of the
   track's period after the last kept mark, followed by one at 0.8-1.2 of it, is dropped; the track's period is read
   from its voiced frame nearest the cycle, within 50 ms, else nothing is merged there. merged.pairs counts the drops. */
export function mergeHalfMarks(run, frameAt, frameF0, merged = { pairs: 0 }) {
  const periodAt = (pos) => {
    let lo = 0, hi = frameAt.length - 1;
    if (hi < 0) return null;
    while (lo < hi) { const m = (lo + hi) >> 1; if (frameAt[m] < pos) lo = m + 1; else hi = m; }
    const i = lo > 0 && Math.abs(frameAt[lo - 1] - pos) < Math.abs(frameAt[lo] - pos) ? lo - 1 : lo;
    return Math.abs(frameAt[i] - pos) < 0.05 * SR ? SR / frameF0[i] : null;
  };
  const out = [run[0]];
  for (let k = 1; k < run.length; k++) {
    const t = out[out.length - 1];
    if (k + 1 < run.length) {
      const P = periodAt((t + run[k + 1]) / 2);
      if (P && Math.abs((run[k] - t) / P - 0.5) <= 0.1 && Math.abs((run[k + 1] - t) / P - 1) <= 0.2) {
        merged.pairs++;
        out.push(run[k + 1]);
        k++;
        continue;
      }
    }
    out.push(run[k]);
  }
  return out;
}

export function fillMarks(x, frameAt, frameF0, runs) {
  const hop = Math.floor(SR * 0.0075);
  const n = x.length;
  // The pitch track's voiced stretches: consecutive frames one hop apart.
  const stretches = [];
  for (let k = 0; k < frameAt.length; k++) {
    const last = stretches[stretches.length - 1];
    if (last && frameAt[k] - frameAt[last.b] <= hop + 1) last.b = k; else stretches.push({ a: k, b: k });
  }
  const periodAt = (pos, s) => {
    let k = s.a;
    while (k < s.b && Math.abs(frameAt[k + 1] - pos) <= Math.abs(frameAt[k] - pos)) k++;
    return SR / frameF0[k];
  };
  const corr = (p, q, L) => {
    if (p < 0 || q < 0 || p + L >= n || q + L >= n) return -1;
    let c = 0, e1 = 0, e2 = 0;
    for (let i = 0; i < L; i++) { const u = x[p + i], v = x[q + i]; c += u * v; e1 += u * u; e2 += v * v; }
    return e1 > 0 && e2 > 0 ? c / Math.sqrt(e1 * e2) : 0;
  };
  // One cycle on from p (dir +1) or back from it (dir -1): the mark, or null where nothing matches.
  const step = (p, T, dir) => {
    const L = Math.round(T), lo = Math.ceil(0.8 * T), hi = Math.floor(1.2 * T), ip = Math.round(p);
    const cs = [];
    let best = lo;
    for (let lag = lo; lag <= hi; lag++) {
      cs.push(dir > 0 ? corr(ip, ip + lag, L) : corr(ip - lag, ip, L));
      if (cs[cs.length - 1] > cs[best - lo]) best = lag;
    }
    const k = best - lo, y1 = cs[k];
    if (!(y1 >= FILL_MATCH_MIN)) return null;
    const y0 = cs[k - 1] ?? y1, y2 = cs[k + 1] ?? y1, den = y0 - 2 * y1 + y2;
    const lag = best + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0);
    return p + dir * lag;
  };
  const out = [];
  let ri = 0;
  for (const s of stretches) {
    const a = frameAt[s.a] - hop, b = frameAt[s.b] + hop;
    const inside = [];
    while (ri < runs.length && runs[ri][runs[ri].length - 1] < a) out.push(runs[ri++]);
    while (ri < runs.length && runs[ri][0] <= b) inside.push(runs[ri++]);
    let marks = [];
    if (!inside.length) {
      // No metric-code run here: start at the largest |sample| in the first period.
      const T = periodAt(a, s);
      let p = Math.max(0, Math.round(a)), top = -1;
      for (let i = Math.max(0, Math.round(a)); i < Math.min(n, a + T); i++) if (Math.abs(x[i]) > top) { top = Math.abs(x[i]); p = i; }
      marks.push(p);
    } else {
      // Back from the first run to the stretch's start.
      const back = [];
      let p = inside[0][0];
      for (;;) {
        const q = step(p, periodAt(p, s), -1);
        if (q === null || q < a) break;
        back.push(q);
        p = q;
      }
      marks.push(...back.reverse());
    }
    // Each metric-code run as it is, then forward across the gap to the next one (or to the stretch's end).
    for (let j = inside.length ? 0 : -1; j < inside.length; j++) {
      if (j >= 0) marks.push(...inside[j].filter((t) => !marks.length || t > marks[marks.length - 1] + 0.5 * periodAt(t, s)));
      const next = j + 1 < inside.length ? inside[j + 1][0] : null;
      const limit = next ?? b;
      let p = marks[marks.length - 1];
      for (;;) {
        const T = periodAt(p, s);
        if (next !== null && p + 1.5 * T >= next) break;   // the next run's first mark is the next cycle
        const q = step(p, T, 1);
        if (q === null || q > limit) {
          if (next !== null) {   // nothing matched: end this run here and start again at the next metric-code run
            if (marks.length >= 3) out.push(marks);
            marks = [];
          }
          break;
        }
        marks.push(q);
        p = q;
      }
    }
    if (marks.length >= 3) out.push(marks);
  }
  while (ri < runs.length) out.push(runs[ri++]);
  return out.filter((r) => r.length >= 3).sort((p, q) => p[0] - q[0]);
}

/* The excerpt "Hear it" and the A/B toggle play: the first phrase, from the first word to the first pause of at least
   a quarter second that starts 2.5 to 8 s in ("It was the best of times, it was the worst of times" when the passage
   is read), else the first 8 s of speech. In samples of the clip. */
export function excerptOf(spanStart, spanEnd, pauses) {
  const lo = spanStart + 2.5 * SR, hi = spanStart + 8 * SR;
  const stop = pauses.find(([a, b]) => a >= lo && a <= hi && b - a >= 0.25 * SR);
  const end = stop ? stop[0] + 0.12 * SR : Math.min(spanEnd, hi);
  return [Math.max(0, spanStart - 0.15 * SR), Math.min(spanEnd + 0.15 * SR, end)];
}

/* ---------- the time warp ---------- */

/* The time warp for a word rate: knots (input sample, output sample), increasing. Before the first word and after
   the last nothing changes, and every pause keeps its length; each stretch of speech between two pauses is played at
   the word rate. */
export function warpOf(analysis, { rate = 1 } = {}) {
  const { spanStart, spanEnd, pauses, length } = analysis;
  // No time moved: the identity, exactly, so the as-recorded render reads every sample where it was.
  if (rate === 1) return { inK: [0, length], outK: [0, length], length };
  const pieces = [];   // [inA, inB, factor] where factor = output length / input length
  let at = spanStart;
  const speech = [];
  for (const [a, b] of pauses) {
    if (a > at) speech.push([at, a]);
    pieces.push({ a, b, kind: "pause" });
    at = b;
  }
  if (spanEnd > at) speech.push([at, spanEnd]);
  const segs = [
    ...pieces.map((p) => [p.a, p.b, 1]),
    ...speech.map(([a, b]) => [a, b, 1 / rate]),
  ].sort((x, y) => x[0] - y[0]);
  const inK = [0], outK = [0];
  const push = (inPos, factor) => {
    const lastIn = inK[inK.length - 1];
    if (inPos <= lastIn) return;
    outK.push(outK[outK.length - 1] + (inPos - lastIn) * factor);
    inK.push(inPos);
  };
  push(spanStart, 1);
  for (const [a, b, f] of segs) { push(a, 1); push(b, f); }
  push(length, 1);
  return { inK, outK, length: Math.round(outK[outK.length - 1]) };
}

function interp(xs, ys, x) {
  if (x <= xs[0]) return ys[0] + (x - xs[0]);
  const n = xs.length;
  if (x >= xs[n - 1]) return ys[n - 1] + (x - xs[n - 1]);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= x) lo = mid; else hi = mid; }
  // A stretch neither stretched nor squeezed maps by a plain shift, exactly: so a span reads the same samples whatever
  // the length of the buffer around it (round 8: the span rendered during the read and after Stop).
  if (ys[hi] - ys[lo] === xs[hi] - xs[lo]) return ys[lo] + (x - xs[lo]);
  return ys[lo] + ((ys[hi] - ys[lo]) * (x - xs[lo])) / (xs[hi] - xs[lo] || 1);
}

/* Input sample to output sample, and back. */
export const toOutput = (warp, inPos) => interp(warp.inK, warp.outK, inPos);
export const toInput = (warp, outPos) => interp(warp.outK, warp.inK, outPos);

/* ---------- the pitch contour ---------- */

/* The recorded F0 at an input sample: the pitch track, linear between frames within two hops; else null. */
function contourOf(analysis) {
  const { frameAt, frameF0 } = analysis;
  const maxGap = 2.5 * Math.floor(SR * 0.0075);
  let k = 0;
  return (pos) => {
    if (!frameAt.length) return null;
    while (k + 1 < frameAt.length && frameAt[k + 1] <= pos) k++;
    while (k > 0 && frameAt[k] > pos) k--;
    const a = frameAt[k], b = frameAt[k + 1];
    if (b !== undefined && pos >= a && b - a <= maxGap) return frameF0[k] + ((frameF0[k + 1] - frameF0[k]) * (pos - a)) / (b - a);
    if (Math.abs(pos - a) <= maxGap) return frameF0[k];
    if (b !== undefined && Math.abs(b - pos) <= maxGap) return frameF0[k + 1];
    return null;
  };
}

/* A recorded F0 moved by the pitch sliders: median × 2^(semitones/12) × (f / median)^variation. In semitones about the
   median, that is the recorded contour scaled by `variation` and shifted by `semitones`. */
export const pitchMap = (f, median, semitones, variation) => median * 2 ** (semitones / 12) * (f / median) ** variation;

/* ---------- the render ---------- */

/* The slider values for a set of stops, with the tuned jitter, shimmer and noise scales for those stops. */
/* Every slider as recorded, as render settings. */
export const NEUTRAL = Object.freeze({ rate: 1, semitones: 0, variation: 1, jitterSd: 0, shimmerSd: 0, noise: 0, gainDb: 0, spreadDb: 0, tiltDb: 0 });

export function settingsOf(stops, tuning) {
  const v = (k) => stopValue(sliderByKey[k], stops[k]);
  return {
    rate: v("rate"),
    semitones: v("pitch"), variation: v("pitchVar"),
    jitterSd: tuning.jitter[stops.jitter], shimmerSd: tuning.shimmer[stops.shimmer], noise: tuning.hnr[stops.hnr],
    gainDb: v("gain"), spreadDb: tuning.gainVar ? tuning.gainVar[stops.gainVar] : v("gainVar"), tiltDb: v("tilt"),
  };
}

/* Starting guesses for the tuned scales, by formula, used only until the search below has run: for a Gaussian
   perturbation of standard deviation σ the mean absolute difference of two neighbours is 2σ/√π; noise at power ratio
   r lowers HNR by about 10·log10(1 + r·(1 + 10^(HNR/10))). The search replaces every one of them. */
export function guessTuning(recordedHnrDb = 15) {
  const j = sliderByKey.jitter, s = sliderByKey.shimmer, h = sliderByKey.hnr;
  const k = Math.sqrt(Math.PI) / 2;
  const lin = 10 ** (recordedHnrDb / 10);
  return {
    gainVar: Array.from({ length: 11 }, (_, i) => stopValue(sliderByKey.gainVar, i)),
    jitter: Array.from({ length: 11 }, (_, i) => stopValue(j, i) * k),
    shimmer: Array.from({ length: 11 }, (_, i) => stopValue(s, i) * k),
    hnr: Array.from({ length: 11 }, (_, i) => {
      const drop = stopValue(h, i);
      return drop === 0 ? 0 : Math.sqrt((10 ** (drop / 10) - 1) / (1 + lin));
    }),
  };
}

const UNVOICED_HOP = 80;   // 5 ms: the hop of the grains outside voiced runs
const TILT_HZ = 1000;      // the pivot of the brightness tilt

/* Catmull-Rom read of x at a fractional sample. */
function readAt(x, pos) {
  const i = Math.floor(pos), f = pos - i;
  const n = x.length;
  const p0 = x[Math.max(0, Math.min(n - 1, i - 1))], p1 = x[Math.max(0, Math.min(n - 1, i))];
  const p2 = x[Math.max(0, Math.min(n - 1, i + 1))], p3 = x[Math.max(0, Math.min(n - 1, i + 2))];
  if (i < -1 || i > n) return 0;
  return p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
}

/* The rendered audio for `settings` (settingsOf), as a Float32Array at 16 kHz, with the warp it used.
   opts.from / opts.to (input samples) render only that stretch of the clip, on the identity warp: the tuning search
   uses it. opts.onProgress(fraction) is called as the grains are written. */
const PLAN_PAST = Math.ceil(0.05 * SR);   // past the longest grain half (a 25 ms period at 40 Hz), twice
export function render(pcm, analysis, settings, opts = {}) {
  const s = settings;
  const partial = Number.isFinite(opts.from);
  const warp = partial ? { inK: [0, pcm.length], outK: [0, pcm.length], length: pcm.length } : warpOf(analysis, s);
  const outLen = warp.length;
  const from = partial ? Math.max(0, opts.from) : 0, to = partial ? Math.min(outLen, opts.to) : outLen;
  const f0 = contourOf(analysis);
  const median = analysis.medianF0;
  const runs = analysis.runs;
  const gJit = gauss(SEED.jitter), gShim = gauss(SEED.shimmer), uScatter = rng(SEED.scatter);

  // The syllable gains: each syllable a level evenly spread from -spread to +spread dB (spreadOf), faded in over 30 ms.
  const onsets = analysis.onsets;
  const sylZ = spreadOf(onsets.length);
  const fade = 0.03 * SR;
  let sk = -1;
  const sylDb = (pos) => {
    if (!s.spreadDb || !onsets.length) return 0;
    while (sk + 1 < onsets.length && onsets[sk + 1] <= pos) sk++;
    while (sk >= 0 && onsets[sk] > pos) sk--;
    const cur = sk >= 0 ? sylZ[sk] : 0, prev = sk >= 1 ? sylZ[sk - 1] : 0;
    const w = sk >= 0 ? Math.min(1, (pos - onsets[sk]) / fade) : 1;
    return s.spreadDb * (prev + (cur - prev) * w);
  };
  const loud = 10 ** (s.gainDb / 20);

  // PLAN: the synthesis marks, each { at (output), src (input), voiced, left/right analysis half, gain, noise }.
  const plan = [];
  let at = partial ? from : 0;
  let r = 0, k = 0;   // the voiced run and mark at or after the current input position
  const runEnd = (ri) => runs[ri][runs[ri].length - 1];
  // A partial render plans a little past its end, so the grains whose left half reaches back into it are there, as in
  // a whole render (the span read during the read and after Stop are the same samples to the last one).
  const planTo = partial ? Math.min(outLen, to + PLAN_PAST) : to;
  while (at < planTo) {
    const src = toInput(warp, at);
    while (r < runs.length && runEnd(r) + 0.5 * (runs[r][runs[r].length - 1] - runs[r][runs[r].length - 2]) < src) { r++; k = 0; }
    const run = runs[r];
    const inRun = run && src >= run[0] - 0.5 * (run[1] - run[0]);
    if (inRun) {
      while (k + 1 < run.length && Math.abs(run[k + 1] - src) <= Math.abs(run[k] - src)) k++;
      const t = run[k];
      const left = k > 0 ? t - run[k - 1] : run[1] - run[0];
      const right = k < run.length - 1 ? run[k + 1] - t : t - run[k - 1];
      const f = f0(t) || SR / right;
      const beta = pitchMap(f, median, s.semitones, s.variation) / f;
      const jit = s.jitterSd ? gJit() : 0;
      const shim = s.shimmerSd ? gShim() : 0;
      const period = (right / beta) * Math.max(0.5, 1 + s.jitterSd * jit);
      const gain = loud * 10 ** (sylDb(t) / 20) * Math.max(0.1, 1 + s.shimmerSd * shim) / Math.sqrt(beta);
      plan.push({ at, src: t, voiced: true, left, right, gain, noise: s.noise * analysis.runRms[r][k] * loud * 10 ** (sylDb(t) / 20) / Math.sqrt(beta) });
      at += period;
    } else {
      // Where time is stretched or squeezed, an unvoiced slice is read from a seeded scatter of half a hop around its
      // place, so repeated reads of breath or hiss never line up into a buzz at the hop rate. Unstretched, exact.
      const slope = toInput(warp, at + UNVOICED_HOP) - src;
      const scatter = Math.abs(slope - UNVOICED_HOP) > 0.5 ? (uScatter() - 0.5) * UNVOICED_HOP : 0;
      plan.push({ at, src: src + scatter, voiced: false, gain: loud * 10 ** (sylDb(src) / 20), noise: 0 });
      // Into the next voiced run exactly on its first mark, so a run starts where it started.
      const next = runs[r];
      const nextAt = next ? toOutput(warp, next[0]) : Infinity;
      at = at + UNVOICED_HOP >= nextAt - 1e-6 && nextAt > at ? nextAt : at + UNVOICED_HOP;
    }
  }

  // OVERLAP-ADD. Each grain's window is a Hann half on each side, as wide as the distance to the neighbouring
  // synthesis mark and, for a voiced grain, never wider than its own analysis period, so a lowered pitch leaves the
  // gap between pulses a real low voice has instead of smearing two pulses together.
  const out = new Float32Array(partial ? to - from : outLen);
  const base = partial ? from : 0;
  const noise = s.noise ? noiseSource(out.length) : null;
  const step = Math.max(1, Math.floor(plan.length / 20));
  for (let j = 0; j < plan.length; j++) {
    const g = plan[j];
    const prevGap = j > 0 ? g.at - plan[j - 1].at : UNVOICED_HOP;
    const nextGap = j < plan.length - 1 ? plan[j + 1].at - g.at : UNVOICED_HOP;
    const L = g.voiced ? Math.min(prevGap, g.left) : prevGap;
    const R = g.voiced ? Math.min(nextGap, g.right) : nextGap;
    const o0 = Math.max(0, Math.ceil(g.at - L - base)), o1 = Math.min(out.length - 1, Math.floor(g.at + R - base));
    for (let o = o0; o <= o1; o++) {
      const d = o + base - g.at;
      const w = d < 0 ? 0.5 + 0.5 * Math.cos((Math.PI * d) / L) : 0.5 + 0.5 * Math.cos((Math.PI * d) / R);
      let v = g.gain * w * readAt(pcm, g.src + d);
      if (g.noise) v += g.noise * w * w * noise[o];
      out[o] += v;
    }
    if (opts.onProgress && j % step === 0) opts.onProgress(j / plan.length);
  }

  // BRIGHTNESS: a first-order split at TILT_HZ, the lows turned down and the highs up by half the tilt each (the two
  // bands sum back to the input exactly, so 0 dB leaves it untouched). Then full scale, as a real recording has.
  if (s.tiltDb) {
    const a = 1 - Math.exp((-2 * Math.PI * TILT_HZ) / SR);
    const gl = 10 ** (-s.tiltDb / 40), gh = 10 ** (s.tiltDb / 40);
    let lp = 0;
    for (let i = 0; i < out.length; i++) {
      lp += a * (out[i] - lp);
      out[i] = gl * lp + gh * (out[i] - lp);
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = out[i] > 1 ? 1 : out[i] < -1 ? -1 : out[i];
  if (opts.onProgress) opts.onProgress(1);
  return { audio: out, warp };
}

/* Breath noise: seeded white noise through a first-order high-pass at 500 Hz, so it hisses rather than rumbles. */
function noiseSource(n) {
  const g = gauss(SEED.noise);
  const out = new Float32Array(n);
  const a = Math.exp((-2 * Math.PI * 500) / SR);
  let px = 0, py = 0;
  for (let i = 0; i < n; i++) {
    const x = g();
    py = a * (py + x - px);
    px = x;
    out[i] = py;
  }
  return out;
}

/* ---------- targets ---------- */

/* What the sliders aim each reading at, from the recorded readings and the analysis: a number, or null where no
   slider aims at that reading. A target is arithmetic on the recording, never a measurement. Readings the recording
   did not produce have no target. `tuning` (the tuned scales) places the rate-variability stretches as the render
   does, for the word-rate arithmetic; without it the stated value stands in. */
export function targetsOf(recorded, analysis, stops, tools, tuning = null) {
  const v = (k) => stopValue(sliderByKey[k], stops[k]);
  const rec = (key) => {
    const x = pathValue(recorded, key);
    return Number.isFinite(x) ? x : null;
  };
  const t = {};
  const set = (key, fn) => { const r = rec(key); t[key] = r === null ? null : fn(r); };

  // Word rate: the speech, not the pauses, moves in time.
  const warp = warpOf(analysis, { rate: v("rate") });
  const A = analysis.activeSeconds, Pz = analysis.pauseSeconds;
  let activeOut = 0, activeIn = 0;
  for (let i = 1; i < warp.inK.length; i++) {
    const a = warp.inK[i - 1], b = warp.inK[i];
    if (a < analysis.spanStart || b > analysis.spanEnd) continue;
    if (analysis.pauses.some(([p, q]) => a >= p - 0.5 && b <= q + 0.5)) continue;
    activeIn += b - a;
    activeOut += warp.outK[i] - warp.outK[i - 1];
  }
  const activeScale = activeIn > 0 ? activeOut / activeIn : 1;
  set("cadence.wpm", (r) => r / activeScale);
  set("cadence.pause_duration_avg", (r) => r);
  t["cadence.speaking_time_ratio"] = rec("cadence.speaking_time_ratio") === null ? null
    : (A * activeScale) / (A * activeScale + Pz);
  set("cadence.speech_rate_variability_windowed", (r) => r);

  // Pitch: the recorded track's frames moved by the pitch map; the statistics are the metric code's own.
  const moved = analysis.frameF0.map((f) => pitchMap(f, analysis.medianF0, v("pitch"), v("pitchVar")));
  if (moved.length >= 3) {
    const p5 = tools.percentile(moved, 5), p95 = tools.percentile(moved, 95);
    set("pitch.mean_hz", () => moved.reduce((a, b) => a + b, 0) / moved.length);
    set("pitch.p5_hz", () => p5);
    set("pitch.p95_hz", () => p95);
    set("pitch.p5_p95_range_hz", () => p95 - p5);
    set("pitch.variation_st", (r) => r * v("pitchVar"));
  }

  // Voice quality: the stated amount added to (or, for HNR, taken off) the recorded reading. No target for brightness:
  // the tilt is stated in dB of treble, not in Hz of centroid.
  set("voiceQuality.jitter", (r) => r + v("jitter"));
  set("voiceQuality.shimmer", (r) => r + v("shimmer"));
  set("voiceQuality.harmonic_to_noise", (r) => r - v("hnr"));
  t["voiceQuality.spectral_centroid"] = null;

  // Loudness: the gain moves every level by its own dB; the syllable spread adds in quadrature to the recorded spread.
  set("volume.mean_db", (r) => r + v("gain"));
  set("volume.p5_db", (r) => r + v("gain"));
  set("volume.p95_db", (r) => r + v("gain"));
  // Loudness variation is shown to 0.01 dB (SPREAD_DIGITS), so its target starts from the unrounded reading.
  set("volume.std_dev", (r) => spreadTargetOf(analysis, Number.isFinite(analysis.recorded?.volumeStd) ? analysis.recorded.volumeStd : r, v("gainVar")));
  t["volume.p5_p95_range_db"] = v("gainVar") === 0 ? rec("volume.p5_p95_range_db") : null;

  // Inflection: the metric code's own formula on the targets of its inputs.
  const ins = [t["pitch.variation_st"], t["voiceQuality.harmonic_to_noise"], t["volume.mean_db"], t["volume.std_dev"]];
  t.inflection = ins.every(Number.isFinite)
    ? tools.inflectionScoreOf({ variationSt: ins[0], hnrDb: ins[1], volumeMeanDb: ins[2], volumeStdDb: ins[3] })
    : null;
  return t;
}

/* ---------- tuning jitter, shimmer and breath noise against the metric code ---------- */

/* The three tuned sliders' readings on a buffer, by the metric code's own functions (the ones measureVoice calls for
   these readings), on the buffer's own speech span as measurePcm cuts it, with the pitch tracker's voiced frames
   there (the evidence measureVoice floors all three on). */
export function qualityOf(x, tools, keys = ["jitter", "shimmer", "hnr"], { voiced = true } = {}) {
  const y = speechOf(x, tools);
  const mc = new tools.MetricsCalculator();
  // The pitch tracker's voiced frames (most of a reading's cost) are only a count, for the tuners' voice check:
  // the Hear-it search does not use it, so it asks for none.
  const out = { voicedFrames: voiced ? mc.voicedFrames(y).length : null };
  if (keys.includes("jitter")) out.jitter = mc.calculateJitter(y, mc.periodMarks(y));
  if (keys.includes("shimmer")) out.shimmer = mc.calculateShimmer(y);
  if (keys.includes("hnr")) out.hnr = mc.calculateHarmonicToNoiseRatio(y);
  return out;
}

/* The buffer's speech span, as measurePcm cuts it. */
function speechOf(x, tools) {
  const span = tools.speechSpanOf(x, SR);
  const a = span.found ? Math.max(0, Math.floor(span.speechStart * SR)) : 0;
  const b = span.found ? Math.min(x.length, Math.ceil(span.speechEnd * SR)) : x.length;
  return x.subarray(a, b);
}

/* THE POOLED READING: one reading over several stretches spread through the recording, each its own buffer, by the
   metric code's own units (periodPairs, amplitudePairs, harmonicityFrames: the units daily pooling adds up), added
   up as the metric adds them. It follows the whole recording far better than the first phrase does, at a quarter of
   the cost, so the Hear-it steps start their whole-recording search close to the answer. */
export const POOL_SHARE = 0.2;
export function stretchesOf(analysis, share = POOL_SHARE) {
  const cuts = [analysis.spanStart, ...analysis.pauses.map(([a, b]) => Math.round((a + b) / 2)), analysis.spanEnd];
  const phrases = [];
  for (let i = 1; i < cuts.length; i++) if (cuts[i] - cuts[i - 1] > 0.5 * SR) phrases.push([cuts[i - 1], cuts[i]]);
  if (phrases.length < 2) return [analysis.excerpt];
  const total = phrases.reduce((n, [a, b]) => n + b - a, 0);
  const every = Math.max(1, Math.round(1 / share));
  const out = [];
  let got = 0;
  for (let i = Math.floor(every / 2); i < phrases.length && got < share * total; i += every) { out.push(phrases[i]); got += phrases[i][1] - phrases[i][0]; }
  return out.length ? out : [analysis.excerpt];
}
function pooledQuality(pcm, analysis, tools, key, parts, settings) {
  let num = 0, numN = 0, den = 0, denN = 0, voiced = 0;
  for (const [from, to] of parts) {
    const x = settings ? render(pcm, analysis, settings, { from, to }).audio : pcm.subarray(from, to);
    const y = speechOf(x, tools);
    const mc = new tools.MetricsCalculator();
    if (key === "hnr") {
      const d = mc.harmonicityFrames(y);
      for (const v of d) num += v;
      numN += d.length;
      voiced += d.length;
      continue;
    }
    voiced += mc.voicedFrames(y).length;
    const u = key === "jitter" ? mc.periodPairs(mc.periodMarks(y)) : mc.amplitudePairs(y, mc.peakMarks(y));
    const units = key === "jitter" ? u.periods : u.amps;
    for (const v of u.diffs) num += v;
    numN += u.diffs.length;
    for (const v of units) den += v;
    denN += units.length;
  }
  const value = key === "hnr" ? (numN ? num / numN : null) : (denN >= 3 && numN >= 1 ? num / numN / (den / denN) : null);
  return { [key]: value, voicedFrames: voiced };
}

/* Jitter's is half its displayed step (0.1 %), so a step within it shows within one step of its target (the Hear-it
   rule). Tighter is under the reading's own noise from one render to the next (about ±0.0005 on a 20 s read): at 0.0003
   three of the reading fixture's nine other jitter steps ran to the last read without settling, 47 reads in all
   against 26 at 0.0005. */
export const TUNE_TOLERANCE = { jitter: 0.0005, shimmer: 0.002, hnr: 0.3 };
/* The first pass's tolerance: about a tenth of each reading's own (ReliabilityFloors: jitter ±0.01, shimmer ±0.03,
   HNR ±2 dB). The first pass is solved on the Hear-it excerpt, and the whole recording reads the excerpt's answer a
   little differently anyway (0.004 for jitter on the reading fixture), so solving the excerpt any tighter only costs
   time. */
export const FIRST_TOLERANCE = { jitter: 0.001, shimmer: 0.003, hnr: 0.5 };
const TUNE_STEPS = { first: 4, whole: 7 };
/* The largest scale the search will try: past these the sound is no longer a voice. */
const TUNE_MAX = { jitter: 0.2, shimmer: 0.6, hnr: 8 };
/* A render whose stretch keeps under this share of the recording's voiced frames has lost its voice to the pitch
   tracker: the metric code would read "not enough voice" there, so the reading does not count. */
const VOICE_KEPT = 0.5;

/* A tuner for one tuned slider (jitter, shimmer or breath noise), solved one stop at a time, in any order, so a worker
   can take the stop being touched next. Each stop's scale is the one at which the metric code reads the stretch's own
   recorded value plus the stop's stated amount (minus, for HNR). The first pass reads the Hear-it excerpt (what the
   visitor hears first, analysis.excerpt), within FIRST_TOLERANCE; with `whole`, the whole recording, within
   TUNE_TOLERANCE, starting each stop from `guess` (the first pass's answer). Every other slider is as recorded.
   The search keeps a bracket: the largest scale known to read short of the target and the smallest known to reach past
   it (or to lose the voice); it steps by the secant inside the bracket, by halving when the far side has no reading,
   and outward along the line through the recorded reading until it has a far side. Every reading any stop takes
   narrows the brackets of the stops after it.
   solve(stop) returns { scale, reached, reachable }: reached is what the metric code read at the chosen scale;
   reachable is false where no scale landed within three tolerances (the metric code stops following there).
   result() returns { recorded, scales, reached, reachable, solved }, with every unreachable stop past the last
   reachable one carrying the scale on, so the sound keeps changing. */
export function createTuner(pcm, analysis, key, tools, { guess, whole = false, parts = null, tolerance = null, steps: stepsAt = null, through = null, known = null } = {}) {
  const [ea, eb] = analysis.excerpt;
  const from = whole ? 0 : ea, to = whole ? pcm.length : eb;
  const slider = sliderByKey[key];
  const field = FIELD[key];
  // known: another tuner's readings of the same recording and stretch (its known()), so a tuner taking over steps
  // does not read them again.
  // The voice check (a reading whose pitch tracker keeps under VOICE_KEPT of the recording's voiced frames has lost
  // the voice: null) is for harmonics to noise, where added breath does lose it. Jitter and shimmer never come near
  // it: on the reading fixture, at three times their largest tuned step, the tracker keeps 96-100 % of the frames,
  // and counting them is 30-60 % of a reading's cost.
  const voiced = key === "hnr";
  const base = known ? known.base : parts ? pooledQuality(pcm, analysis, tools, key, parts, null) : qualityOf(pcm.subarray(from, to), tools, [key], { voiced });
  const recorded = base[key];
  const read = (scale) => {
    const settings = { ...NEUTRAL, [field]: scale };
    const q = parts ? pooledQuality(pcm, analysis, tools, key, parts, settings) : qualityOf(render(pcm, analysis, settings, { from, to }).audio, tools, [key], { voiced });
    return !voiced || q.voicedFrames >= VOICE_KEPT * base.voicedFrames ? q[key] : null;
  };
  const scales = guess.slice();
  const reached = Array(11).fill(null), reachable = Array(11).fill(false), solved = Array(11).fill(false);
  scales[0] = 0; reached[0] = recorded; reachable[0] = true; solved[0] = true;
  const sign = key === "hnr" ? -1 : 1;
  const tol = tolerance ?? (whole ? TUNE_TOLERANCE : FIRST_TOLERANCE)[key];
  const steps = stepsAt ?? (whole ? TUNE_STEPS.whole : TUNE_STEPS.first);
  let zero = known && known.zero ? known.zero : null;   // the resynthesis at scale 0 reads close to the recording but not exactly on it: lines start there
  const seen = known && known.seen ? known.seen.slice() : [];   // every reading taken (here, or by the tuner known came from), for the brackets
  const along = (pt, want, k = 1) => (pt.x > 0 && sign * (pt.y - zero.y) > 0 ? k * (pt.x * (want - zero.y)) / (pt.y - zero.y) : null);

  function solve(stop) {
    if (recorded === null) return { scale: scales[stop], reached: null, reachable: false };
    if (!zero) zero = { x: 0, y: read(0) ?? recorded };
    const want = recorded + sign * stopValue(slider, stop);
    const short = (y) => y !== null && sign * (want - y) > 0;
    let lo = sign * (want - zero.y) > 0 ? zero : { x: 0, y: recorded };   // reads short of the target
    let hi = null;                                                        // reads past it, or lost the voice (y null)
    for (const pt of seen) {
      if (short(pt.y) && pt.x > lo.x) lo = pt;
      if (!short(pt.y) && (!hi || pt.x < hi.x)) hi = pt;
    }
    let best = null;
    const before = seen.length;
    // A reading already taken that lands within the tolerance is this step's answer: the reading wanders around its
    // trend by more than the tolerance (jitter: about ±0.0005 on the reading fixture, its tolerance), so a step's search
    // often reads, on its way, the landing of another.
    const hit = seen.filter((p) => p.y !== null && p.x > 0 && Math.abs(p.y - want) <= tol).sort((p, q) => Math.abs(p.y - want) - Math.abs(q.y - want))[0];
    if (hit) {
      scales[stop] = hit.x; reached[stop] = hit.y; reachable[stop] = true; solved[stop] = true;
      return { scale: hit.x, reached: hit.y, reachable: true, reads: 0 };
    }
    // Where to read first: with the Hear-it step's answer (through: its scale and reading on the whole recording),
    // on the line through it and the reading at scale 0, in the units where these readings grow with x² (toLine);
    // else the guess.
    const uz = toLine(key, zero.y), uh = through ? toLine(key, through.y) : null, uw = toLine(key, want);
    const onLine = through && through.x > 0 && Number.isFinite(uh) && (uh - uz) * (uw - uz) > 0 ? through.x * Math.sqrt((uw - uz) / (uh - uz)) : null;
    let x = onLine ?? (whole && guess[stop] > 0 ? guess[stop] : along(lo, want) ?? guess[stop]);
    // The first step solved has no earlier readings to bracket it: it gets two more tries.
    const tries = seen.length ? steps : steps + 2;
    for (let i = 0; i < tries; i++) {
      // A bracket narrower than 2 % of its scale is inside the reading's own wander: the best reading so far stands.
      if (hi && hi.x <= lo.x * 1.02 + 1e-7 && best) break;
      if (hi) x = Math.min(x, hi.x);
      x = Math.min(TUNE_MAX[key], Math.max(x, lo.x * 1.02 + 1e-7));
      const y = read(x);
      seen.push({ x, y });
      if (y !== null && (!best || Math.abs(y - want) < Math.abs(best.y - want))) best = { x, y };
      if (y !== null && Math.abs(y - want) <= tol) break;
      // The bracket only narrows: a reading wanders around its trend, so one outside the bracket says nothing new.
      if (short(y)) { if (x > lo.x) lo = { x, y }; } else if (!hi || x < hi.x) hi = { x, y };
      if (short(y) && x >= TUNE_MAX[key]) break;   // the largest scale still reads short
      // Inside the bracket, the secant in the units where these readings grow with x² (toLine, x²): the line the
      // readings follow, so it lands in fewer readings than a secant in x and y.
      const ulo = toLine(key, lo.y);
      if (hi && hi.y !== null) {
        const uhi = toLine(key, hi.y), x2 = lo.x * lo.x + ((uw - ulo) * (hi.x * hi.x - lo.x * lo.x)) / (uhi - ulo);
        x = uhi !== ulo && x2 > lo.x * lo.x && x2 < hi.x * hi.x ? Math.sqrt(x2) : lo.x + ((want - lo.y) * (hi.x - lo.x)) / (hi.y - lo.y);
      } else if (hi) x = (lo.x + hi.x) / 2;                                                    // past it the voice is lost
      else {
        // Short of it still: on the line through the zero reading and this one, a little past, to bracket it.
        const u = lo.x > 0 && (ulo - uz) * (uw - uz) > 0 && Math.abs(uw - uz) > Math.abs(ulo - uz) ? lo.x * Math.sqrt((uw - uz) / (ulo - uz)) * 1.05 : null;
        x = u ?? Math.max(along(lo, want, 1.5) ?? 0, x * 2);
      }
      // A scale already read reads the same again (the render is seeded): inside the bracket, a new point is halfway.
      if (hi && (x >= hi.x || x <= lo.x || seen.some((p) => Math.abs(p.x - x) < 1e-7))) x = (lo.x + hi.x) / 2;
      if (hi && hi.x - lo.x < 1e-6) break;
    }
    // Reachable: landed within three tolerances; or crossed, with readings either side of the target less than 2 % of
    // scale apart: inside the reading's own wander (the break above), so the measurement does follow this step and
    // only the landing is noisy (Ed's jitter step 8, 12-09: 6.2 % for a 6.0 % target, bracketed, while steps 7 and 9
    // land). A step whose readings never get past the target (saturated, or the voice lost) is not.
    const crossed = lo.x > 0 && hi && hi.y !== null && hi.x <= lo.x * 1.02 + 1e-7;
    if (best) { scales[stop] = best.x; reached[stop] = best.y; reachable[stop] = Math.abs(best.y - want) <= 3 * tol || crossed; solved[stop] = true; }
    return { scale: scales[stop], reached: reached[stop], reachable: reachable[stop], reads: seen.length - before };
  }

  function result() {
    // Past the last reachable stop the metric code no longer follows; the sound still should. Carry the scale on in
    // proportion: by the stated amount for jitter and shimmer, by its dB for the noise.
    let last = 0;
    for (let q = 1; q <= 10; q++) {
      if (reachable[q]) { last = q; continue; }
      if (last === 0 || !solved[q]) continue;
      const ratio = key === "hnr" ? 10 ** ((stopValue(slider, q) - stopValue(slider, last)) / 20)
        : stopValue(slider, q) / stopValue(slider, last);
      scales[q] = Math.min(TUNE_MAX[key], Math.max(scales[q - 1], scales[last] * ratio));
    }
    return { recorded, scales: scales.slice(), reached: reached.slice(), reachable: reachable.slice(), solved: solved.slice() };
  }

  return { recorded, solve, result, known: () => ({ base: { [key]: base[key], voicedFrames: base.voicedFrames }, zero, seen: seen.slice() }) };
}

const FIELD = { jitter: "jitterSd", shimmer: "shimmerSd", hnr: "noise" };

/* THE HEAR-IT STEP, ON THE WHOLE RECORDING, FIRST TIME. The step a visitor plays first is solved before every other
   step, and against the whole recording: the reading the page shows beside the slider is the whole recording's, and
   a played step never changes.
   THE RULE: it lands within one step of what the lab page displays for that reading (HEAR_SHOWN, at SHOWN_DIGITS:
   jitter 0.1 %, shimmer 0.1 %, harmonics to noise 0.1 dB, loudness variation 0.01 dB), so the
   measured column shows the target or the number next to it. The target is the one the page shows: the recording's reading as measureVoice
   reports it (rounded to METRIC_DIGITS), plus the step's stated amount (minus, for breath noise). The measured column
   is measureVoice's reading of the render, rounded the same way. Both are compared as the page writes them (shownText:
   jitter and shimmer as percents, (v·100).toFixed(1)), in whole displayed steps (shownUnits), so the search stops
   once the reading the page shows is at most one step from the target it shows (hearClose). Rounding the fraction
   instead put a jitter target of 0.0445 at 0.044 where the page writes 4.5 %, and passed a reading of 4.3 %.
   A whole-recording reading costs about a second (jitter's period marks most of it), so the search takes as few as
   it can, along the shape these readings have: a random perturbation of standard deviation x adds in quadrature to
   what is there (jitter and shimmer: y² grows with x², by (2/√π)² for a Gaussian), and noise of power x² adds to the
   noise (harmonics to noise: 10^(−y/10) grows with x²). In those units (u) the reading is close to a straight line in
   x² that starts at the recording's own reading; the search starts where that line, in theory, meets the target
   (hearStart), and each reading after says where to read next (hearNext). It stops at the first reading within the
   rule, or after HEAR_READS readings, keeping the closest (hearResult). The page reads one at a time, on the slider's
   own worker (solveHear): hearNext can propose several per round for workers to share, but in this phase every core
   is busy, and sharing measured slower (the Hear-it steps in 8.7-10.6 s from Stop alone, 13-15 s sharing). */
export const HEAR_SHOWN = { jitter: 0.001, shimmer: 0.001, hnr: 0.1, gainVar: 0.01 };
export const SHOWN_DIGITS = { jitter: 3, shimmer: 3, hnr: 1, gainVar: 2 };   // jitter and shimmer are fractions
export const METRIC_DIGITS = { jitter: 4, shimmer: 4, hnr: 1 };
export const roundTo = (y, digits) => (digits === undefined ? y : Number(y.toFixed(digits)));
const SHOWN_PERCENT = new Set(["jitter", "shimmer"]);
const shownPlaces = (key) => SHOWN_DIGITS[key] - (SHOWN_PERCENT.has(key) ? 2 : 0);
/* A reading as the lab page writes it (a target as it is, a measurement rounded first as measureVoice reports it). */
export const shownText = (key, v) => (SHOWN_PERCENT.has(key) ? v * 100 : v).toFixed(shownPlaces(key));
/* The same, in whole displayed steps. */
export const shownUnits = (key, v, measured = true) => Math.round(Number(shownText(key, measured ? roundTo(v, METRIC_DIGITS[key]) : v)) * 10 ** shownPlaces(key));
export const hearClose = (key, y, want) => Number.isFinite(y) && Math.abs(shownUnits(key, y) - shownUnits(key, want, false)) <= 1;
const HEAR_READS = 12;
const toLine = (key, y) => (key === "hnr" ? 10 ** (-y / 10) : y * y);
const lineAlong = (a, k, to) => Math.sqrt(Math.max(0, a.x * a.x + (to - a.u) / k));
const slopeOf = (a, b) => (b.u - a.u) / (b.x * b.x - a.x * a.x);

/* Where the search starts: the target, the recording's own reading on the line (u0) and the scale where the line, in
   theory, meets the target. Breath noise reads the recording's own reading here (the analysis has none). */
const GAUSS_MEAN_ABS = 2 / Math.sqrt(Math.PI);   // a Gaussian perturbation of σ: neighbours differ by 2σ/√π on average
export function hearStart(pcm, analysis, key, tools, { guess, recorded = null, stop = sliderByKey[key].hear, through = null }) {
  const slider = sliderByKey[key], sign = key === "hnr" ? -1 : 1;
  const own = Number.isFinite(recorded) ? recorded : qualityOf(pcm, tools, [key], { voiced: false })[key];
  const x0 = guess[stop];
  if (!Number.isFinite(own)) return { key, want: null, x0, start: x0, u0: null };
  const want = roundTo(own, METRIC_DIGITS[key]) + sign * stopValue(slider, stop);
  const u0 = toLine(key, own), goal = toLine(key, want);
  let start = key === "hnr"
    ? Math.sqrt(Math.max(0, (10 ** (stopValue(slider, stop) / 10) - 1) / (1 + 10 ** (own / 10))))
    : Math.sqrt(Math.max(0, goal - u0)) / GAUSS_MEAN_ABS;
  // With another step of this slider already read on this recording (through: its scale and reading), the line
  // through it and the recording's own reading says where this step is far better than the theory does.
  // Not through a step read at the cap: there the reading has levelled off, and the line through it aims far too high.
  if (through && through.x > 0 && through.x < TUNE_MAX[key] * 0.999 && Number.isFinite(through.y)) {
    const uh = toLine(key, through.y);
    if ((uh - u0) * (goal - u0) > 0) start = through.x * Math.sqrt((goal - u0) / (uh - u0));
  }
  return { key, want, x0, start: start > 0 ? start : x0, u0 };
}

/* One reading at scale x, on the whole recording. */
export function hearRead(pcm, analysis, key, tools, x) {
  return qualityOf(render(pcm, analysis, { ...NEUTRAL, [FIELD[key]]: x }).audio, tools, [key], { voiced: false })[key];
}

/* The scales to read next, up to `width` of them; none when the search is done. tried: [{ x, y }] so far.
   Near the answer these readings are noisy (jitter on the reading fixture moves about ±0.0003 for 1 % of scale, three
   times the rule) and they bend (on the fixture jitter's u rises above the recording's own as x^2.7, not x²), so a
   secant through the last two readings chases the noise and a straight line misses. Instead: the first round reads
   three scales well apart (0.8, 1 and 1.25 times the theory's), and until there are readings either side of the
   target a power law u − u0 = c·x^p, fitted through the two readings nearest the target, widened by the next nearest
   until they span 10 % of scale (least squares in logs, u0 the recording's own reading; the curve bends as it goes,
   so the readings far from the target are left out: on the reading fixture a fit through every shimmer reading so
   far crept up on the target in five readings), says where the target is; with one reading, p is SINGLE_POWER
   (shimmer levels off from the start: on the fixture its theory start read less than half the way to the target); once there are, the bracket between the reading closest under the target and
   the one closest over it, which only ever narrows. A round reads the scale where the fit or the bracket meets the
   target and scales either side of it (inside the bracket): each is a fresh chance inside the rule. */
const FIRST_ROUND = [1, 1.25, 0.8];
const SINGLE_POWER = { jitter: 2, shimmer: 1, hnr: 2 };
export function hearNext(state, tried, width = 1) {
  const { key, want } = state;
  if (want === null || tried.length >= HEAR_READS) return [];
  if (tried.some((t) => hearClose(key, t.y, want))) return [];
  const goal = toLine(key, want);
  const ok = tried.filter((t) => Number.isFinite(t.y)).map((t) => ({ x: t.x, u: toLine(key, t.y) }));
  const n = Math.max(1, Math.min(width, HEAR_READS - tried.length));
  const fresh = (x) => !tried.some((t) => Math.abs(t.x - x) < 1e-9);
  const clamp = (x) => +Math.min(TUNE_MAX[key], Math.max(1e-6, x)).toPrecision(12);
  if (!ok.length) {
    // Nothing read yet: the theory's scale and two well apart. Or the voice was lost at every scale tried: come down.
    if (tried.length) return [clamp(Math.min(...tried.map((t) => t.x)) * 0.8)].filter(fresh);
    return FIRST_ROUND.slice(0, n).map((m) => clamp(state.start * m));
  }
  let center, lo = 1e-6, hi = TUNE_MAX[key], step;
  const under = ok.filter((p) => p.u < goal), over = ok.filter((p) => p.u > goal);
  // A reading that levels off: the cap read and still under the target, nothing higher to try; or the two highest
  // scales, at least 10 % apart, gaining under a tenth of the way still to go: read the cap next. On a page capture
  // of Ed's voice shimmer read 23.5-24.4 % from scale 0.33 to the cap for a 24.5 % target, and the fit crept up on
  // the cap in nine readings.
  if (!over.length) {
    const cap = TUNE_MAX[key];
    if (ok.some((p) => p.x >= cap * 0.999)) return [];
    const top2 = ok.filter((p) => p.x > 0).sort((p, q) => q.x - p.x).slice(0, 2);
    if (top2.length === 2 && top2[0].x >= top2[1].x * 1.1 && top2[0].u - top2[1].u <= 0.1 * (goal - top2[1].u) && fresh(cap)) return [cap];
  }
  if (under.length && over.length) {
    const p = under.reduce((m, q) => (q.u > m.u ? q : m)), q = over.reduce((m, r) => (r.u < m.u ? r : m));
    const k = slopeOf(p, q);
    center = k > 0 ? lineAlong(p, k, goal) : (p.x + q.x) / 2;
    [lo, hi] = p.x < q.x ? [p.x, q.x] : [q.x, p.x];
    step = Math.min(0.005, (hi / lo - 1) / 4);
  } else {
    // The power law through the readings above the recording's own (with one, p = SINGLE_POWER).
    const u0 = state.u0 ?? 0;
    // The two readings nearest the target, widened by the next nearest until they span 10 % of scale.
    const above = ok.filter((p) => p.u > u0 && p.x > 0).sort((p, q) => Math.abs(p.u - goal) - Math.abs(q.u - goal));
    const pts = above.slice(0, 2);
    const wide = () => pts.length < 2 || Math.max(...pts.map((p) => p.x)) / Math.min(...pts.map((p) => p.x)) - 1 >= 0.1;
    for (let i = pts.length; i < above.length && !wide(); i++) pts.push(above[i]);
    let pw = SINGLE_POWER[key] ?? 2, c = null;
    if (pts.length >= 2) {
      const L = pts.map((p) => [Math.log(p.x), Math.log(p.u - u0)]);
      const mx = L.reduce((s0, v) => s0 + v[0], 0) / L.length, my = L.reduce((s0, v) => s0 + v[1], 0) / L.length;
      let sxy = 0, sxx = 0;
      for (const [lx, ly] of L) { sxy += (lx - mx) * (ly - my); sxx += (lx - mx) ** 2; }
      if (sxx > 0 && sxy / sxx > 0.5) { pw = sxy / sxx; c = Math.exp(my - pw * mx); }
    }
    if (c === null && pts.length) { const p = pts.reduce((m, q) => (Math.abs(q.u - goal) < Math.abs(m.u - goal) ? q : m)); c = (p.u - u0) / p.x ** pw; }
    const near = ok.reduce((m, q) => (Math.abs(q.u - goal) < Math.abs(m.u - goal) ? q : m));
    center = c > 0 && goal > u0 ? ((goal - u0) / c) ** (1 / pw) : near.x * (near.u < goal ? 1.25 : 0.8);
    step = 0.01;
  }
  const xs = [];
  for (const j of [0, 1, -1, 2, -2, 3, -3, 4, -4]) {
    if (xs.length >= n) break;
    const raw = center * (1 + step * j);
    if (raw <= lo || raw >= hi) continue;
    const x = clamp(raw);
    if (!xs.some((v) => Math.abs(v - x) < 1e-9) && fresh(x)) xs.push(x);
  }
  if (!xs.length && fresh(clamp(center))) xs.push(clamp(center));
  return xs;
}

/* The search's answer, { scale, reached, reachable, close, reads }: a reading within the rule if there is one (the
   page shows it, so the nearest on the page, not in the raw number: on a captured reading jitter read 4.3 % and
   4.6 % for a 4.5 % target, and the raw nearest was the 4.3 %), otherwise the closest. */
export function hearResult(state, tried) {
  const ok = tried.filter((t) => Number.isFinite(t.y));
  if (state.want === null || !ok.length) return { scale: state.x0, reached: null, reachable: false, close: false, reads: tried.length };
  const off = (t) => (hearClose(state.key, t.y, state.want) ? 0 : 1) * 1e9 + Math.abs(t.y - state.want);
  const best = ok.reduce((p, q) => (off(q) < off(p) ? q : p));
  // Reachable as the tuners judge it (createTuner: within three of its tolerances, or readings either side of the
  // target less than 2 % of scale apart), so a step is followed or not by the same rule however it was solved.
  const goal = toLine(state.key, state.want);
  const under = ok.filter((t) => toLine(state.key, t.y) < goal), over = ok.filter((t) => toLine(state.key, t.y) > goal);
  const near = (list, f) => (list.length ? list.reduce((p, q) => (f(q.x, p.x) ? q : p)) : null);
  const lo = near(under, (a, b) => a > b), hi = near(over, (a, b) => a < b);
  const crossed = lo && hi && lo.x > 0 && Math.abs(hi.x - lo.x) <= 0.02 * lo.x + 1e-7;
  return {
    scale: best.x, reached: best.y, reachable: Math.abs(best.y - state.want) <= 3 * TUNE_TOLERANCE[state.key] || crossed,
    close: hearClose(state.key, best.y, state.want), reads: tried.length,
  };
}

/* The whole search in one thread, one reading at a time (the targeted test and any caller without workers). */
/* stop: the step to solve, the Hear-it step unless given: a step the visitor reaches before it is tuned is solved the
   same way, in as few readings, so its measured number shows within REACH_BOUND_MS (voice-lab-prepare.js). */
export function solveHear(pcm, analysis, key, tools, { guess, recorded = null, stop = sliderByKey[key].hear, through = null }) {
  // Timed, for the report when a bound is missed: the start (with the as-recorded reading, when it is read here) and
  // each reading, in ms.
  let t = performance.now();
  const state = hearStart(pcm, analysis, key, tools, { guess, recorded, stop, through });
  const startMs = Math.round(performance.now() - t);
  const tried = [], readMs = [];
  for (let xs = hearNext(state, tried); xs.length; xs = hearNext(state, tried)) {
    for (const x of xs) {
      t = performance.now();
      tried.push({ x, y: hearRead(pcm, analysis, key, tools, x) });
      readMs.push(Math.round(performance.now() - t));
    }
  }
  return { ...hearResult(state, tried), startMs, readMs };
}

/* ---------- tuning loudness variation against the metric code ---------- */

/* The spread of the active 20 ms windows' levels, in dB: calculateVolumeMetrics' std_dev, unrounded, on the buffer's
   speech span (what measureVoice reads); null under three active windows. */
export function volumeStdOf(x, tools, trim = true) {
  const y = trim ? speechOf(x, tools) : x;
  const { dbValues } = new tools.MetricsCalculator().activeWindowLevels(y);
  if (dbValues.length < 3) return null;
  const mean = dbValues.reduce((a, b) => a + b, 0) / dbValues.length;
  return Math.sqrt(dbValues.reduce((a, b) => a + (b - mean) ** 2, 0) / dbValues.length);
}

/* The stated target: each syllable is moved by the stated dB times its own fixed score (spreadOf), which adds in
   quadrature to the recorded spread. */
export function spreadTargetOf(analysis, recorded, stated) {
  const zs = spreadOf(analysis.onsets.length);
  const zsd = zs.length ? Math.sqrt(zs.reduce((a, b) => a + b * b, 0) / zs.length) : 0;
  return Math.sqrt(recorded * recorded + (stated * zsd) ** 2);
}

/* Loudness variation, one stop at a time like createTuner, always on the whole recording (a reading costs one render
   and a pass over 20 ms windows). Each stop's scale is the syllable spread, in dB, at which the metric code reads the
   stated target; the search steps along y² = y₀² + (c·x)², the shape the target has, inside a bracket.
   THE DISPLAY. The page shows this reading to 0.01 dB (SPREAD_DIGITS: the metric's own std_dev before measureVoice
   rounds it to 0.1, volumeStdOf), because on a voice whose own spread is near what the metric can read the targets
   step by as little as 0.01-0.03 dB low on the slider, and at 0.1 dB neighbouring steps showed the same number. Each
   step lands within SPREAD_TOLERANCE (under half a display step, so the measured column shows the target or the
   number next to it), and result() makes the displayed reading rise at every step. */
export const SPREAD_TOLERANCE = 0.004;
export const SPREAD_DIGITS = 2;
const SPREAD_REACH = 0.05;   // a step whose closest reading misses its target by more is past the metric's reach
const SPREAD_STEPS = 12;
const SPREAD_MAX = 30;
export function createSpreadTuner(pcm, analysis, tools, { guess, recorded = null } = {}) {
  const slider = sliderByKey.gainVar;
  const own = Number.isFinite(recorded) ? recorded : volumeStdOf(pcm, tools);
  const read = (x) => volumeStdOf(render(pcm, analysis, { ...NEUTRAL, spreadDb: x }).audio, tools);
  const scales = guess.slice();
  const reached = Array(11).fill(null), reachable = Array(11).fill(false), solved = Array(11).fill(false);
  scales[0] = 0; reached[0] = own; reachable[0] = true; solved[0] = true;
  let zero = null;
  const seen = [];
  // The scale the shape predicts from a reading (x, y) for the target the target.
  const along = (p, want) => {
    if (!(p.x > 0) || !(p.y > zero.y)) return null;
    const c = Math.sqrt(p.y * p.y - zero.y * zero.y) / p.x;
    return want > zero.y ? Math.sqrt(want * want - zero.y * zero.y) / c : 0;
  };
  function solve(stop) {
    if (!Number.isFinite(own)) return { scale: scales[stop], reached: null, reachable: false };
    if (!zero) zero = { x: 0, y: read(0) ?? own };
    const want = spreadTargetOf(analysis, own, stopValue(slider, stop));
    let lo = zero, hi = null;
    for (const p of seen) {
      if (p.y !== null && p.y < want && p.x > lo.x) lo = p;
      if ((p.y === null || p.y >= want) && (!hi || p.x < hi.x)) hi = p;
    }
    const near = seen.filter((p) => p.y !== null).sort((p, q) => Math.abs(p.y - want) - Math.abs(q.y - want))[0];
    let x = (near && along(near, want)) ?? guess[stop];
    let best = null;
    for (let i = 0; i < SPREAD_STEPS; i++) {
      if (hi) x = Math.min(x, hi.x);
      x = Math.min(SPREAD_MAX, Math.max(x, lo.x + 1e-4));
      if (hi && x >= hi.x) x = (lo.x + hi.x) / 2;
      const y = read(x);
      seen.push({ x, y });
      if (y !== null && (!best || Math.abs(y - want) < Math.abs(best.y - want))) best = { x, y };
      if (y !== null && Math.abs(y - want) <= SPREAD_TOLERANCE) break;
      if (y !== null && y < want) lo = { x, y }; else hi = { x, y };
      if (y !== null && y < want && x >= SPREAD_MAX) break;
      const next = y !== null ? along({ x, y }, want) : null;
      x = next ?? (hi && hi.y !== null ? lo.x + ((want - lo.y) * (hi.x - lo.x)) / (hi.y - lo.y) : (lo.x + (hi ? hi.x : x * 2)) / 2);
      if (hi && hi.x - lo.x < 1e-4) break;
    }
    if (best) { scales[stop] = best.x; reached[stop] = best.y; reachable[stop] = Math.abs(best.y - want) <= SPREAD_REACH; solved[stop] = true; }
    return { scale: scales[stop], reached: reached[stop], reachable: reachable[stop] };
  }
  const shown = (y) => roundTo(y, SPREAD_DIGITS);
  /* Every step's displayed reading above the step below's (step 0 shows the resynthesis as recorded, zero): a step
     that does not rise takes, of every reading taken, the one closest to its target among those that show more than
     the step below; past the metric's reach (louder spreads push the quietest syllables under the activity
     threshold, so the reading levels off and then falls) that is the highest one. A step with no such reading (on the
     reading fixture and the test's voice, none) takes the highest reading at or above the step below's setting, and
     is not reachable: its card says the measurement stops following there. */
  function result() {
    let below = Math.max(own, zero ? zero.y ?? own : own);
    for (let q = 1; q <= 10; q++) {
      if (!solved[q]) continue;
      if (!(reached[q] !== null && shown(reached[q]) > shown(below))) {
        const want = spreadTargetOf(analysis, own, stopValue(slider, q));
        const up = seen.filter((p) => p.y !== null && shown(p.y) > shown(below) && p.x >= scales[q - 1]);
        const pick = up.sort((p, r) => Math.abs(p.y - want) - Math.abs(r.y - want))[0];
        if (pick) { scales[q] = pick.x; reached[q] = pick.y; reachable[q] = reachable[q] && Math.abs(pick.y - want) <= SPREAD_REACH; }
        else {
          const top = seen.filter((p) => p.y !== null && p.x >= scales[q - 1]).sort((p, r) => r.y - p.y)[0];
          if (top) { scales[q] = top.x; reached[q] = top.y; } else { scales[q] = scales[q - 1]; reached[q] = reached[q - 1]; }
          reachable[q] = false;
        }
      }
      if (reached[q] !== null) below = reached[q];
    }
    return { recorded: own, scales: scales.slice(), reached: reached.slice(), reachable: reachable.slice(), solved: solved.slice() };
  }
  return { recorded: own, solve, result };
}

/* ---------- the word rate, from Whisper's words ---------- */

/* The recording's measurement with Whisper's words added, exactly as measureVoice adds them (VoiceAnalyticsService
   with a whisper transcript): the word count (wordsIn), the word rate over the speech-active time (the span less the
   pauses, by the same pause detector: analysis.activeSeconds) rounded to a whole word, and the floor on words
   (FLOORS["cadence.wpm"]). Nothing else in a measurement depends on the words: speech was already found by its voiced
   frames. The test checks this against measureVoice run with the same words. */
export function withWords(result, text, analysis, tools) {
  const out = structuredClone(result);
  const words = tools.wordsIn(text);
  const floor = tools.FLOORS["cadence.wpm"];
  out.metrics.wordCount = words;
  out.metrics.wordSource = "whisper";
  if (out.metrics.evidence) out.metrics.evidence.words = words;
  if (out.evidence) out.evidence.words = words;
  const wpm = analysis.activeSeconds > 0 ? Math.round((words * 60) / analysis.activeSeconds) : null;
  out.floored = out.floored.filter((x) => x.metric !== "cadence.wpm");
  if (wpm !== null && !(words >= floor.min)) {
    out.metrics.cadence.wpm = null;
    out.floored.push({ metric: "cadence.wpm", evidence: floor.evidence, have: words, need: floor.min });
  } else {
    out.metrics.cadence.wpm = wpm;
  }
  return out;
}

/* Every stop of one tuned slider, in `order` (all stops by default), within `budget` ms: createTuner's passes.
   `onStop(stop, answer)` hears each stop as it is solved. */
export function tune(pcm, analysis, key, tools, { guess, whole = false, budget = Infinity, order = null, onStop = null, now = () => Date.now() } = {}) {
  const t0 = now();
  const tuner = key === "gainVar" ? createSpreadTuner(pcm, analysis, tools, { guess }) : createTuner(pcm, analysis, key, tools, { guess, whole });
  for (const stop of order || [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    if (now() - t0 > budget) break;
    const answer = tuner.solve(stop);
    if (onStop) onStop(stop, answer);
  }
  return tuner.result();
}

/* ---------- the table ---------- */

/* One row per reading the Voice page shows: as recorded, target and measured, each a reading or why there is none.
   `cardsOf` is the Voice page's resultCards (voice-logic.js), so a reading that was floored, withheld or unavailable
   says so exactly as the Voice page would. */
export function tableRows(recordedResult, measuredResult, targets, metrics, cardsOf, { wordsAvailable }) {
  const recCards = cardsOf(recordedResult, { wordsAvailable });
  const outCards = measuredResult ? cardsOf(measuredResult, { wordsAvailable }) : null;
  return metrics.map((m, i) => {
    const target = targets ? targets[m.key] : null;
    const rc = recCards[i], oc = outCards ? outCards[i] : null;
    const shown = (c) => (c.state === "value" ? `${c.value}${c.unit && !c.unit.startsWith("(") ? ` ${c.unit}` : ""}` : c.value);
    return {
      key: m.key,
      title: m.title,
      recorded: shown(rc),
      target: Number.isFinite(target) && rc.state === "value" ? `${m.format(target)}${m.unit && !m.unit.startsWith("(") ? ` ${m.unit}` : ""}` : "—",
      measured: oc ? shown(oc) : "…",
      measuredState: oc ? oc.state : "pending",
    };
  });
}
