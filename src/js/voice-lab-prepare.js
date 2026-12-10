/* Voice lab: getting a recording ready, from Stop. No DOM: the page drives it with browser workers, and the targeted
   test drives it in Chromium the same way, so the bounds are checked on this code.

   THE BOUNDS, for a read of about 20 s, on this laptop with its CPU capped at 90 % (about 1.4 GHz):
     READY_BOUND_MS (10 s) from Stop: every tuned slider's Hear-it step is tuned to this voice on the whole recording;
     REACH_BOUND_MS (10 s) from the moment a visitor reaches a step not tuned yet (moves a slider to it, or presses
                    Hear it for it): that step is tuned and checked, ahead of everything else (reach);
     WORDS_BOUND_MS (35 s, voice-lab-words.js) from Stop: Whisper's word count;
     EVERY_STEP_BOUND_MS (65 s) from Stop: every step of every tuned slider is tuned, and where each slider ends on
                    this recording is known.
   Each job runs in its own worker (voice-lab-worker.js), started at Stop so each has loaded its code by the time the
   analysis lands:
     measure    the recording, by measureVoice, exactly as the Voice page measures it (the recording-quality half of
                the gate reads it). Without the words; the page adds them (withWords) when Whisper has them.
     analyze    the pitch track, marks, pauses and syllables, and the voice half of the gate (analyze). The Hear-it
                steps start as soon as it has landed.
     hear       jitter, shimmer and harmonics to noise: each slider's Hear-it step first (solveHear, one reading at a
                time on the slider's own worker), ahead of every other step.
     loudness   loudness variation: the Hear-it step first (createSpreadTuner).
     spare      three workers kept free for a step the visitor reaches (reach). Jitter, shimmer and harmonics to
                noise: the Hear-it search at that step, three scales at a time, each a full measurement of the step's
                render (measure-at), so the reading picked is its own check and the number its card shows. Loudness variation: its own tuner
                for that step (solve-step), then the check. A reach waits for the Hear-it steps, no longer than
                leaves one round and the check inside REACH_BOUND_MS; a search that runs out of time plays its
                closest reading (measured, so its number is true) and the step is tuned again with the rest.
   HEAR-IT FIRST, THEN THE WORDS, THEN THE REST. The Hear-it steps are tuned first, with every core: the page holds
   Whisper's last call until hearReady, or READY_BOUND_MS after Stop if that comes first (voice-lab-words.js, pause),
   so nothing a visitor hears waits on Whisper. Once every Hear-it step is in, each is checked (below), on its own worker: that is
   the example the slider's Hear it plays, and the check's measurement is the number its line shows. No other step
   starts until every Hear-it step is in and the hold has let go (the page's: the word count, or WORDS_BOUND_MS).
   Then every other step, on the whole recording, each slider's upward on its own worker; a worker that runs out of
   work takes half the steps not yet started from the longest queue (give). A step the visitor reaches jumps all of
   it: it is taken off its queue and solved on the spare workers, whatever phase the rest is in.
   WHERE A SLIDER ENDS (Ed's round 13 rule, as for harmonics to noise in round 3): a step the measurement cannot
   follow on this recording is not offered. A step can be followed when its render, that slider alone, reaches its
   target (the tuner's reachable) and measureVoice still gives every reading it gives the recording (the check:
   lostReadings, empty). The slider ends at the last such step, and every step past a step that cannot be followed is
   left out, so steps are not tuned past it. Checks cost a full measurement (about 2.4 s at 1.4 GHz with the cores
   busy), so a slider's end is found from the top down: once every step up to the bound is tuned, the bound is
   checked, and if it fails, the step halfway between the last step known to follow and the failed one, until they
   meet. This takes a step below a followed one to be followed too (more of a distortion never brings a lost reading
   back). The Hear-it step's own check comes first: if it fails, the slider's end is found at once (and its example
   is that end), without waiting for the words. */

import { hearNext, hearResult, hearStart, sliderByKey, TUNE_TOLERANCE } from "./voice-lab-engine.js";

export const READY_BOUND_MS = 10000;
export const REACH_BOUND_MS = 10000;
// Ed's ruling after round 13: 65 s (was 60 s; throttled page runs read 50-62 s).
export const EVERY_STEP_BOUND_MS = 65000;
export const TUNED = ["jitter", "shimmer", "hnr", "gainVar"];
const QUALITY = ["jitter", "shimmer", "hnr"];
const STOPS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
// Workers beyond the four sliders' own: none. On this laptop (i5-8250U, 4 cores, 8 threads) the other steps took
// 25.4 s from Stop with none, 26.5 s with one and 29-35 s with two: past four, they slow each other more than they help.
const HELPERS = 0;
// A reached step's search reads this many scales at once, each on a spare worker, each a full measurement.
const REACH_WIDTH = 3;
const REACH_ROUNDS = 3;
// What a round of a reached step's search is expected to take before one has been timed, on this laptop throttled
// with the cores busy (three full measurements at once, each its own check: about 3.5 s), and what is kept back for
// the page to show the answer. (Three single readings and then a separate check took 2.9 s + 3.4 s in round 13's
// test run, and the reach 10.8 s.)
const REACH_ROUND_MS = 3500;
const REACH_MARGIN_MS = 500;
// A step reached while the Hear-it steps are still being tuned waits for them (their bound is from Stop), no longer
// than leaves one round inside REACH_BOUND_MS.
const REACH_WAIT_MS = REACH_BOUND_MS - REACH_ROUND_MS - REACH_MARGIN_MS;

/* The steps in the order they are solved: the Hear-it step first, then upward. */
export const orderOf = (key) => [sliderByKey[key].hear, ...STOPS.filter((s) => s !== sliderByKey[key].hear)];

/* One tuner's steps on worker w, in `stops` order: onAnswer(stop, answer) hears each. The entry carries what the
   other workers need to take steps from it (give), drop (steps it no longer owns), and done, which resolves with the
   tuner's result (null if it failed). */
function tuneOn(w, key, stops, guess, through, known, onAnswer) {
  const entry = { worker: w, stops: stops.slice(), onGiven: null };
  entry.give = (count) => new Promise((resolve) => { entry.onGiven = resolve; w.postMessage({ type: "give", count }); });
  entry.drop = (out) => { entry.stops = entry.stops.filter((s) => !out.includes(s)); w.postMessage({ type: "drop", stops: out }); };
  entry.done = new Promise((resolve) => {
    w.onmessage = ({ data }) => {
      if (data.type === "given") {
        entry.stops = entry.stops.filter((s) => !data.stops.includes(s));
        const given = entry.onGiven;
        entry.onGiven = null;
        if (given) given(data.stops);
      } else if (data.type === "tuned-stop") {
        entry.stops = entry.stops.filter((s) => s !== data.stop);
        onAnswer(data.stop, { scale: data.scale, reached: data.reached, reachable: data.reachable, known: data.known });
      } else if (data.type === "tuned") {
        resolve(data);
      } else if (data.type === "error") {
        resolve(null);
      }
    };
    w.onerror = () => { if (entry.onGiven) entry.onGiven([]); resolve(null); };
    w.postMessage({ type: "tune", key, guess, order: stops, whole: true, through, known });
  });
  return entry;
}

/* A tuned slider's reading in a measureVoice result. */
const READING = { jitter: ["voiceQuality", "jitter"], shimmer: ["voiceQuality", "shimmer"], hnr: ["voiceQuality", "harmonic_to_noise"] };
const readingOf = (result, key) => READING[key].reduce((o, k) => (o == null ? o : o[k]), result.metrics);

/* One request, one answer, on a worker that does one thing at a time: resolves on the answer of type `expect`. */
function ask(worker, message, expect) {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (data.type === "error") reject(new Error(data.error));
      else if (data.type === expect) resolve(data);
    };
    worker.onerror = (e) => reject(new Error(e.message || "the worker failed"));
    worker.postMessage(message);
  });
}

/* Starts everything for `pcm` (16 kHz). newWorker() makes a voice-lab worker. Hears:
     onStop(key, stop, answer)   every solved step, once: answer is { scale, reached, reachable } (failed: true for a
                                 step no worker answered)
     onChecked(key, stop, c)     every check: c is { result, volumeStd, lost, scale } (measureVoice's result for
                                 that step's render alone at that scale, loudness variation unrounded, the readings
                                 it lost)
     onTop(key, { top, final })  the last step offered: final once it is known; until then, the most it can be
   Returns:
     measured    Promise of measureVoice's result for the recording, without the words
     analyzed    Promise of the analysis
     hearReady   Promise that resolves when every tuned slider's Hear-it step has its answer (or failed), with { ms }
                 from the start
     ready       Promise that resolves when every offered step of every tuned slider is tuned and every slider's end is
                 known, with { ms, ok }
     exampleOf(key)   Promise of the step that slider's Hear it plays (its Hear-it step, or its end if it cannot be
                 followed that far; 0 if no step can be)
     reach(key, stop) the visitor reached this step: Promise of whether it is offered (true), once tuned and checked
     progress()  { done, total } steps settled (tuned, or left out past the slider's end)
     terminate()
   hold, if given, is a Promise every step but the Hear-it steps waits for, after them (the page's: the word count,
   or WORDS_BOUND_MS). */
export function prepare(pcm, { newWorker, guess, hold = null, onStop = () => {}, onChecked = () => {}, onTop = () => {}, onProgress = () => {}, now = () => performance.now() }) {
  const t0 = now();
  const workers = [];
  const spawn = () => { const w = newWorker(); workers.push(w); return w; };
  const total = TUNED.length * STOPS.length;
  const answered = Object.fromEntries(TUNED.map((k) => [k, new Map()]));   // key -> stop -> answer (the first one stands)
  const top = Object.fromEntries(TUNED.map((k) => [k, { bound: 10, ok: 0, final: false }]));
  const claimed = Object.fromEntries(TUNED.map((k) => [k, new Set()]));    // steps a reach is solving
  const checks = Object.fromEntries(TUNED.map((k) => [k, new Map()]));     // key -> stop -> Promise<boolean>
  const reaching = Object.fromEntries(TUNED.map((k) => [k, new Map()]));   // key -> stop -> Promise<boolean>
  const retune = Object.fromEntries(TUNED.map((k) => [k, new Set()]));     // reached steps whose search ran out of time
  let hearLeft = TUNED.length, hearDone;
  const hearAnswered = new Promise((resolve) => { hearDone = resolve; });
  // Every step but the Hear-it steps waits for them and then for the hold (the word count).
  const held = hold ? Promise.resolve(hold).catch(() => null) : Promise.resolve();
  const afterBoth = hearAnswered.then(() => held);

  // Waiting on the state: each waiter is tried again after every answer and every change of a slider's end.
  let waiters = [];
  const wake = () => { const ws = waiters; waiters = []; ws.forEach((f) => f()); };
  const until = (cond) => new Promise((resolve) => { const tryIt = () => (cond() ? resolve() : waiters.push(tryIt)); tryIt(); });

  const progress = () => {
    let done = 0;
    for (const k of TUNED) for (const q of STOPS) if (q > top[k].bound || answered[k].has(q)) done++;
    return { done, total };
  };
  const tellTop = (key) => { onTop(key, { top: top[key].bound, final: top[key].final }); onProgress(progress()); wake(); };

  const tuners = {};   // key -> [entry]
  /* A step the measurement cannot follow: it and every step past it are left out (taken off every queue). */
  const cut = (key, stop) => {
    const t = top[key];
    if (stop - 1 >= t.bound) return;
    t.bound = stop - 1;
    t.ok = Math.min(t.ok, t.bound);
    for (const e of tuners[key] || []) {
      const out = e.stops.filter((q) => q > t.bound);
      if (out.length) e.drop(out);
    }
    if (t.ok >= t.bound) t.final = true;
    tellTop(key);
  };
  const followed = (key, stop) => {
    const t = top[key];
    if (stop <= t.ok) return;
    t.ok = Math.min(stop, t.bound);
    if (t.ok >= t.bound && !t.final) { t.final = true; tellTop(key); } else wake();
  };

  const answer = (key, stop, a) => {
    // A reached step whose search ran out of time plays its closest reading at once (measured, so its number is
    // true) and is tuned again with the rest; that answer replaces it, and says whether the step is offered.
    if (answered[key].has(stop)) {
      if (!retune[key].delete(stop)) return;
      checks[key].delete(stop);   // the step's scale changed: its check is for the new one
    }
    answered[key].set(stop, a);
    if (a.timedOut) { retune[key].add(stop); onStop(key, stop, a); wake(); return; }
    onProgress(progress());
    if (stop === sliderByKey[key].hear && --hearLeft === 0) hearDone({ ms: now() - t0 });
    onStop(key, stop, a);
    if (a.failed || !a.reachable) cut(key, stop);
    wake();
  };

  const measurer = spawn();
  const measured = ask(measurer, { type: "measure-recording", pcm: pcm.slice() }, "recording-measured").then((d) => { measurer.terminate(); return d.result; });
  const analyzer = spawn();
  const analyzed = ask(analyzer, { type: "analyze", pcm: pcm.slice() }, "analyzed").then((d) => { analyzer.terminate(); return d.analysis; });
  // The tuning workers start now, so they have loaded their code by the time the analysis lands; so does one spare,
  // for the first step a visitor reaches.
  const own = Object.fromEntries(TUNED.map((k) => [k, spawn()]));
  const helpers = Array.from({ length: HELPERS }, spawn);
  const spares = Array.from({ length: REACH_WIDTH }, newWorker);
  const sparesAll = spares.slice();
  analyzed.then((analysis) => { if (analysis.ok) spares.forEach((w) => w.postMessage({ type: "init", pcm, analysis })); }, () => {});
  const takeSpare = (analysis) => {
    if (spares.length) return spares.pop();
    const w = newWorker();
    sparesAll.push(w);
    w.postMessage({ type: "init", pcm, analysis });
    return w;
  };
  const scales = Object.fromEntries(TUNED.map((k) => [k, guess[k].slice()]));
  const through = {};   // key -> the Hear-it step's { x, y }: every other step starts on the line through it
  const known = {};     // key -> the tuners' readings (the recording's own value, scale 0, every scale read), for the next tuner

  const runTuner = (key, stops, analysis, w) => {
    w.postMessage({ type: "init", pcm, analysis });
    const entry = tuneOn(w, key, stops, scales[key], through[key] || null, known[key] || null, (stop, { known: k, ...a }) => {
      // The latest readings of this slider, merged with what the next tuner will start from.
      if (k && k.zero) {
        const was = known[key] ? known[key].seen : [];
        const xs = new Set(k.seen.map((p) => p.x));
        known[key] = { ...k, seen: [...k.seen, ...was.filter((p) => !xs.has(p.x))] };
      }
      answer(key, stop, a);
    });
    (tuners[key] = tuners[key] || []).push(entry);
    // A step this tuner held that it never answered (its worker failed) keeps its guess, and is not offered.
    return entry.done.then((r) => {
      for (const q of entry.stops) if (!answered[key].has(q) || retune[key].has(q)) answer(key, q, { scale: guess[key][q], reached: null, reachable: false, failed: true });
      entry.stops = [];
      return r;
    });
  };

  /* Does the measurement follow this (tuned) step? Checked once, on worker w. */
  const judged = (key, stop, d, scale) => {
    onChecked(key, stop, { result: d.result, volumeStd: d.volumeStd, lost: d.lost, scale });
    if (d.lost.length) { cut(key, stop); return false; }
    followed(key, stop);
    return true;
  };
  const check = (key, stop, w) => {
    if (checks[key].has(stop)) return checks[key].get(stop);
    const p = (async () => {
      const recording = await measured;
      const a = answered[key].get(stop);
      if (!a || a.failed || !a.reachable) return false;
      let d;
      try {
        d = await ask(w, { type: "check", key, stop, scale: a.scale, recordedFloored: recording.floored.map((f) => f.metric) }, "checked");
      } catch {
        cut(key, stop);
        return false;
      }
      return judged(key, stop, d, a.scale);
    })();
    checks[key].set(stop, p);
    return p;
  };

  /* A reached jitter, shimmer or harmonics-to-noise step: the Hear-it search (hearNext) at that step, REACH_WIDTH
     scales at a time, each read on its own spare worker as a full measurement of the step's render, so the reading
     that lands is the step's check as well. Starts on the line through the slider's tuned Hear-it step when there is
     one. Resolves with whether the step is offered. */
  const searchReach = async (key, stop, analysis, own, t0Reach) => {
    const recordedFloored = (await measured).floored.map((f) => f.metric);
    // After the Hear-it steps (or REACH_WAIT_MS), and on the line through this slider's own when it is in.
    await afterHearOr(t0Reach);
    if (answered[key].has(stop)) return check(key, stop, takeSpare(analysis));
    const state = hearStart(pcm, analysis, key, null, { guess: scales[key], recorded: own, stop, through: through[key] || null });
    const ws = Array.from({ length: REACH_WIDTH }, () => takeSpare(analysis));
    const tried = [];
    // Done when a reading is as close as the tuners tune (TUNE_TOLERANCE), or when another round would end past the
    // bound: then the closest reading so far is the answer, reachable or not by the tuners' rule.
    const deadline = t0Reach + REACH_BOUND_MS - REACH_MARGIN_MS;
    const tuned = () => tried.some((t) => Number.isFinite(t.y) && Number.isFinite(state.want) && Math.abs(t.y - state.want) <= TUNE_TOLERANCE[key]);
    let roundMs = REACH_ROUND_MS;
    try {
      for (let round = 0, xs = hearNext(state, tried, REACH_WIDTH); xs.length && round < REACH_ROUNDS && !answered[key].has(stop) && !tuned() && (round === 0 || now() + roundMs <= deadline); round++, xs = hearNext(state, tried, REACH_WIDTH)) {
        const t = now();
        const got = await Promise.all(xs.map((x, i) => ask(ws[i], { type: "measure-at", key, scale: x, recordedFloored }, "measured-at").catch(() => null)));
        roundMs = now() - t;
        got.forEach((d, i) => tried.push({ x: xs[i], y: d ? d.y : null, d }));
      }
    } finally {
      spares.push(...ws);
    }
    if (answered[key].has(stop)) return check(key, stop, takeSpare(analysis));   // its own tuner got there first
    const r = hearResult(state, tried.map(({ x, y }) => ({ x, y })));
    const pick = tried.find((t) => t.x === r.scale && t.d);
    // Out of time without a verdict (not within three tolerances, nor crossed): the closest reading plays, and the
    // step is tuned again with the rest (answer: timedOut). The reading's own measurement is its check either way.
    const timedOut = !!pick && !r.reachable && hearNext(state, tried, REACH_WIDTH).length > 0;
    answer(key, stop, pick ? { scale: r.scale, reached: r.reached, reachable: r.reachable || timedOut, reads: tried.length, timedOut } : { scale: guess[key][stop], reached: null, reachable: false, failed: true });
    if (!pick || !(r.reachable || timedOut)) { checks[key].set(stop, Promise.resolve(false)); return false; }
    const p = Promise.resolve(judged(key, stop, pick.d, r.scale));
    if (!timedOut) checks[key].set(stop, p);
    return p;
  };

  /* A slider's end: every step up to the bound tuned (the ones no worker holds, here, upward), then the bound checked,
     then halfway down from a failed check until the last followed step and the bound meet. */
  const settle = async (key, w, analysis) => {
    const t = top[key];
    const held = (q) => claimed[key].has(q) || (tuners[key] || []).some((e) => e.stops.includes(q));
    const todo = STOPS.filter((q) => q <= t.bound && (!answered[key].has(q) || retune[key].has(q)) && !(held(q) && !retune[key].has(q)));
    if (todo.length) await runTuner(key, todo, analysis, w);
    await until(() => STOPS.every((q) => q > t.bound || (answered[key].has(q) && !retune[key].has(q))));
    let first = true;
    while (!t.final) {
      const q = first ? t.bound : Math.ceil((t.ok + t.bound) / 2);
      first = false;
      if (q <= t.ok) { t.final = true; tellTop(key); break; }
      await check(key, q, w);
    }
  };

  /* A worker with nothing left to do takes half the not-yet-started steps of the longest queue (the last of two),
     until no queue has two such steps. Resolves with the tuners' results. */
  const help = async (w, analysis) => {
    const results = [];
    for (;;) {
      let best = null;
      for (const [key, list] of Object.entries(tuners)) {
        for (const t of list) if (!t.onGiven && t.stops.length >= 2 && (!best || t.stops.length > best.t.stops.length)) best = { key, t };
      }
      if (!best) return results;
      const stops = await best.t.give(Math.max(1, Math.floor((best.t.stops.length - 1) / 2)));
      if (!stops.length) continue;
      results.push(await runTuner(best.key, stops, analysis, w));
    }
  };

  /* Each slider's example: its Hear-it step once that is checked; or, when the measurement cannot follow it there,
     its end, found at once. */
  const examples = {};
  const exampleOf = (key) => (examples[key] || (examples[key] = new Promise((resolve) => { examples[key + ":resolve"] = resolve; })));
  TUNED.forEach(exampleOf);
  const settleExample = async (key, w, analysis) => {
    const hear = sliderByKey[key].hear;
    await until(() => answered[key].has(hear));
    if (await check(key, hear, w)) { examples[key + ":resolve"](hear); return true; }
    await settle(key, w, analysis);
    examples[key + ":resolve"](Math.min(hear, top[key].bound));
    return false;
  };

  /* The rest of a slider's steps, once every Hear-it step is in and the words are counted: upward, on its own
     worker; then its end; then other sliders' queues. */
  const rest = async (key, w, analysis, settled) => {
    await afterBoth;
    const results = [];
    if (!settled) {
      const held = (q) => claimed[key].has(q);
      const stops = orderOf(key).filter((q) => q <= top[key].bound && (retune[key].has(q) || (!answered[key].has(q) && !held(q))));
      if (stops.length) results.push(await runTuner(key, stops, analysis, w));
      await settle(key, w, analysis);
    }
    return [...results, ...(await help(w, analysis))];
  };

  /* Jitter, shimmer or harmonics to noise: the Hear-it step, its check, then the rest. A Hear-it search that failed
     keeps its guess and is not offered. */
  const quality = async (key, analysis) => {
    const w = own[key];
    const hear = sliderByKey[key].hear;
    w.postMessage({ type: "init", pcm, analysis });
    let a = null;
    if (!answered[key].has(hear)) {
      try { a = await ask(w, { type: "hear", key, guess: scales[key] }, "tuned-stop"); } catch { a = null; }
    }
    if (a) {
      scales[key][hear] = a.scale;
      if (Number.isFinite(a.reached)) through[key] = { x: a.scale, y: a.reached };
      answer(key, hear, { scale: a.scale, reached: a.reached, reachable: a.reachable, reads: a.reads, startMs: a.startMs, readMs: a.readMs });
    } else if (!answered[key].has(hear)) {
      answer(key, hear, { scale: guess[key][hear], reached: null, reachable: false, failed: true });
    }
    // Its check, and its end if that fails, once every Hear-it step is in (nothing slows the Hear-it searches) and no
    // reached step is being solved.
    await hearAnswered;
    await reachIdle();
    const settled = !(await settleExample(key, w, analysis));
    return rest(key, w, analysis, settled);
  };

  /* Loudness variation: the same, by its own tuner. */
  const loudness = async (analysis) => {
    const w = own.gainVar;
    const hear = sliderByKey.gainVar.hear;
    if (!answered.gainVar.has(hear)) {
      const h = await runTuner("gainVar", [hear], analysis, w);
      if (h && h.scales) scales.gainVar[hear] = h.scales[hear];
    }
    await hearAnswered;
    await reachIdle();
    const settled = !(await settleExample("gainVar", w, analysis));
    return rest("gainVar", w, analysis, settled);
  };

  const ready = analyzed.then(async (analysis) => {
    if (!analysis.ok) {
      for (const w of [...Object.values(own), ...helpers, ...sparesAll]) w.terminate();
      hearDone({ ms: now() - t0 });
      for (const k of TUNED) examples[k + ":resolve"](0);
      return { ms: now() - t0, ok: false };
    }
    const jobs = [
      ...QUALITY.map((key) => quality(key, analysis).catch(() => null)),
      loudness(analysis).catch(() => null),
      ...helpers.map((w) => afterBoth.then(() => help(w, analysis))),
    ];
    await Promise.all(jobs);
    // A slider whose job failed before its end was found ends at the last step known to be followed.
    for (const k of TUNED) if (!top[k].final) { top[k].bound = top[k].ok; top[k].final = true; tellTop(k); }
    for (const w of [...Object.values(own), ...helpers]) w.terminate();
    return { ms: now() - t0, ok: true };
  });

  /* THE VISITOR REACHED A STEP (moved a slider to it, or pressed Hear it for it). If it is not tuned, it is taken off
     its queue and solved now on a spare worker, whatever else is running; then checked there. Resolves with whether
     the step is offered (false: it is past the slider's end, which onTop has said). The Hear-it step is not solved
     twice: its own search is already first in line. */
  /* The Hear-it steps, or REACH_WAIT_MS from the reach, whichever comes first. */
  const afterHearOr = (t0Reach) => Promise.race([hearAnswered, new Promise((r) => setTimeout(r, Math.max(0, t0Reach + REACH_WAIT_MS - now())))]);
  const reach = (key, stop) => {
    if (!TUNED.includes(key) || stop < 1) return Promise.resolve(true);
    if (reaching[key].has(stop)) return reaching[key].get(stop);
    const t0Reach = now();
    const p = analyzed.then(async (analysis) => {
      if (!analysis.ok) return false;
      if (stop > top[key].bound) return false;
      if (checks[key].has(stop)) return checks[key].get(stop);
      if (key !== "gainVar" && !answered[key].has(stop) && stop !== sliderByKey[key].hear) {
        // The recording's own reading, as measureVoice gives it (the search's readings are measureVoice's too).
        const own = readingOf(await measured, key);
        if (Number.isFinite(own) && !answered[key].has(stop)) {
          claimed[key].add(stop);
          for (const e of tuners[key] || []) if (e.stops.includes(stop)) e.drop([stop]);
          return searchReach(key, stop, analysis, own, t0Reach);
        }
      }
      if (!answered[key].has(stop) && stop !== sliderByKey[key].hear) await afterHearOr(t0Reach);
      const w = takeSpare(analysis);
      try {
        if (!answered[key].has(stop) && stop !== sliderByKey[key].hear) {
          claimed[key].add(stop);
          for (const e of tuners[key] || []) if (e.stops.includes(stop)) e.drop([stop]);
          let a = null;
          try { a = await ask(w, { type: "solve-step", key, stop, guess: scales[key], through: through[key] || null }, "tuned-stop"); } catch { a = null; }
          answer(key, stop, a ? { scale: a.scale, reached: a.reached, reachable: a.reachable, reads: a.reads } : { scale: guess[key][stop], reached: null, reachable: false, failed: true });
        }
        await until(() => answered[key].has(stop) || stop > top[key].bound);
        if (stop > top[key].bound) return false;
        return await check(key, stop, w);
      } finally {
        spares.push(w);
      }
    });
    reaching[key].set(stop, p);
    inFlight.add(p);
    const settled = () => { inFlight.delete(p); if (!inFlight.size) { const ws = idleWaiters; idleWaiters = []; ws.forEach((f) => f()); } };
    p.then(settled, settled);
    return p;
  };
  /* Resolves once no reached step is being solved. The work that starts when the Hear-it steps are in (each
     slider's example check, and a slider's end when that check fails) waits for it, so a step reached during the
     Hear-it phase has the spare cores when they let go. Round 13's final test: sharing them with three example checks
     and a tuner, its search round took 5.6 s and the reach 10.1 s; holding Whisper's resume instead left the round at
     6.2 s and pushed the word count to 37.7 s. A reach ends within REACH_BOUND_MS. */
  const inFlight = new Set();
  let idleWaiters = [];
  const reachIdle = () => (inFlight.size ? new Promise((resolve) => idleWaiters.push(resolve)) : Promise.resolve());

  return {
    measured,
    analyzed,
    hearReady: Promise.race([hearAnswered, ready.then(() => ({ ms: now() - t0 }))]),
    ready,
    exampleOf,
    reach,
    reachIdle,
    progress,
    /* Kept for callers that only reorder: a reach does more. */
    prioritize(key, stop) { reach(key, stop); },
    terminate() { workers.forEach((w) => w.terminate()); sparesAll.forEach((w) => w.terminate()); },
  };
}
