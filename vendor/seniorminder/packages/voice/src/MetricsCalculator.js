// ==================================================
// 📄 src/voice/MetricsCalculator.js
// ==================================================
import { AppLogger } from '@seniorminder/logger';

import { speechSpanOf, syllableFramePowers, syllableOnsets } from './AudioProcessor.js';
import { DEPTH_DB, MIN_RUN_MS, levelGate, meanPower } from './LevelGate.js';
import { VoiceConstants } from './utils/Constants.js';

const MODULE_NAME = 'MetricsCalculator';

const { AUDIO, PITCH } = VoiceConstants;

/**
 * inflection_score's volume term divides the dB spread by the mean level measured from 96 dB below full scale
 * (the 16-bit floor). Volume is now stored as plain dBFS; this puts the old +96 back IN THE RATIO ONLY, so the
 * 0-10 volume term is the same number it always was.
 */
const INFLECTION_VOLUME_FLOOR_DB = 96;
/**
 * speech_rate_variability_windowed: a speech stretch is read in windows of this length, and a stretch's last window
 * is kept only when it is at least RATE_WINDOW_MIN_SECONDS long.
 */
const RATE_WINDOW_SECONDS = 1;
const RATE_WINDOW_MIN_SECONDS = 0.5;
/**
 * HNR, PRAAT'S "To Harmonicity (ac)" (Ed's ruling, 2026-12-05): Praat's defaults at our pitch floor. Each frame is
 * PERIODS_PER_WINDOW periods of PITCH.MIN_FREQ long (4.5 / 60 Hz = 75 ms), one every STEP_SECONDS; a frame is
 * unvoiced when its peak, within half the longest period of its centre, is under SILENCE_THRESHOLD of the clip's peak
 * by Praat's rule (unvoiced strength 2 − (local/global) / SILENCE_THRESHOLD beats the best candidate). r is clamped
 * as Praat's: at or under R_EPSILON reads −150 dB, within R_EPSILON of 1 reads +150 dB.
 */
export const HARMONICITY = Object.freeze({ PERIODS_PER_WINDOW: 4.5, STEP_SECONDS: 0.01, SILENCE_THRESHOLD: 0.1, R_EPSILON: 1e-15 });
/**
 * The pitch frame: three periods of the lowest F0 searched (PITCH.MIN_FREQ), since estimatePitchForWindow only trusts
 * a period that fits three times — 800 samples (50 ms) at 60 Hz. The hop stays 7.5 ms.
 */
const PITCH_FRAME_SAMPLES = Math.ceil(3 * AUDIO.SAMPLE_RATE / PITCH.MIN_FREQ);
const PITCH_HOP_SAMPLES = Math.floor(AUDIO.SAMPLE_RATE * 0.0075);
/**
 * Period marks (jitter, shimmer): the next cycle boundary is looked for between these fractions of the local period
 * after the last; a pair of consecutive periods counts only within PERIOD_FACTOR of each other and a pair of
 * consecutive amplitudes within AMPLITUDE_FACTOR — Praat's maximum period factor 1.3 and maximum amplitude factor 1.6,
 * the guards against a mark that slipped a period.
 */
const PERIOD_SEARCH = Object.freeze({ from: 0.75, to: 1.25 });
const PERIOD_FACTOR = 1.3;
const AMPLITUDE_FACTOR = 1.6;
/**
 * periodMarks ends a run of marks where the best match of the next cycle falls under this (2026-12-05): an onset or
 * offset cycle that matches its neighbour this poorly is not a glottal period to measure. Praat's cc point process
 * likewise stops where the correlation is weak. Chosen on 300 clips over our floors against Praat's local jitter
 * (scripts/praat-compare.py's saved values): 0.5 read +0.0012 over Praat (median), 0.55 −0.0003, 0.6 −0.0013, none
 * +0.0050.
 */
const PERIOD_MATCH_MIN = 0.55;
/** Shimmer's amplitude at a mark: Hann-windowed RMS from this share of the period before to this share after (Praat's). */
const AMPLITUDE_HALF_SPAN = 0.2;
/** periodMarks: a sub-cycle near half the matched lag qualifies as the glottal cycle when it matches at least this share as well. */
const SUBCYCLE_MATCH = 0.9;
/**
 * periodMarks: a voiced run is marked at its sub-cycles only when at least this share of its cycles qualify (r326-a,
 * 2026-12-09). On 1,238 real runs of 10 or more cycles one reached 0.9 and most were under 0.4; a voice whose periods
 * alternate qualifies on every cycle. On 1,879 clips against Praat's local jitter (median off): every qualifying cycle
 * taken 14.86 %, none taken 11.82 %, 0.7 11.82 %, 0.9 11.78 %; the voice lab's merge of half marks afterwards 13.13 %.
 * None taken, and the lab's merge, read the alternating voice's jitter 0.000 (true 0.020); 0.9 reads 0.0188.
 */
const SUBCYCLE_RUN_SHARE = 0.9;
/**
 * THE PITCH TRACKER'S CONSTANTS — Praat's defaults for its autocorrelation pitch analysis (Boersma 1993; Praat's
 * "To Pitch (ac)"): a frame is voiced when its best candidate's corrected autocorrelation reaches VOICING_THRESHOLD;
 * OCTAVE_COST favours the higher of two octaves per octave; OCTAVE_JUMP_COST and VOICED_UNVOICED_COST are the path's
 * transition costs (per 10 ms). BRIDGE_SECONDS is ours, not Praat's: the octave-jump cost also applies across an
 * unvoiced gap this short (voicedFrames). The old tracker took each frame's highest raw correlation over 0.3, alone.
 */
const TRACK = Object.freeze({ VOICING_THRESHOLD: 0.45, OCTAVE_COST: 0.01, OCTAVE_JUMP_COST: 0.35, VOICED_UNVOICED_COST: 0.14, MAX_CANDIDATES: 15, BRIDGE_SECONDS: 0.2 });

/**
 * The p-th percentile of a list, linear between the two nearest ranks (numpy's default): p 0 is the least, 100 the
 * greatest. Pure.
 * @param {number[]} values - at least one number.
 * @param {number} p - 0..100.
 * @returns {number}
 */
export function percentile(values, p) {
    const s = Float64Array.from(values).sort();
    const r = (p / 100) * (s.length - 1), lo = Math.floor(r), hi = Math.ceil(r);
    return s[lo] + (s[hi] - s[lo]) * (r - lo);
}

/**
 * THE ACTIVE SPEECH LEVEL, ITU-T P.56 style, over per-window mean powers. For a threshold c, A(c) is the mean power
 * of the windows at or above c; P.56 scans c UP from the quietest and stops at the first c where A(c) stands no more
 * than P56_MARGIN_DB (15.9 dB, its M) above c. The windows at or above that c are the active ones, A(c) the active
 * level. Scanning from the bottom is what keeps it off the loudest moment: one click 20 dB over the speech makes a
 * second crossing near the click, above the first, which the scan never reaches. Here a window is a 20 ms frame, not
 * P.56's envelope with its 0.2 s hangover — P.56's method on frames, not a certified P.56 meter. Pure.
 * @param {number[]} powers - each window's mean power (linear).
 * @returns {{active: boolean[], levelPower: number, thresholdPower: number}|null} null when no window has power.
 */
export function activeSpeechLevel(powers) {
    const asc = powers.filter((p) => p > 0).sort((a, b) => a - b);
    if (!asc.length) return null;
    const margin = 10 ** (P56_MARGIN_DB / 10);
    const suffix = new Float64Array(asc.length + 1);
    for (let i = asc.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + asc[i];
    let c = asc[asc.length - 1];
    for (let i = 0; i < asc.length; i++) {
        if (suffix[i] / (asc.length - i) <= margin * asc[i]) { c = asc[i]; break; }   // the top window always satisfies it
    }
    const active = powers.map((p) => p > 0 && p >= c);
    let s = 0, n = 0;
    powers.forEach((p, i) => { if (active[i]) { s += p; n++; } });
    return { active, levelPower: s / n, thresholdPower: c };
}
/** P.56's margin M: the active level stands this far above the activity threshold. */
const P56_MARGIN_DB = 15.9;

/**
 * The magnitude spectrum of a power-of-two window by an iterative radix-2 FFT: bins 0..L/2-1, each √(re² + im²) of
 * Σ x[n]·e^(−2πikn/L) — the same numbers calculateSpectrum's DFT gives, in O(L log L). Pure.
 * @param {Float32Array|number[]} x - L samples, L a power of two.
 * @returns {number[]} L/2 magnitudes.
 */
export function magnitudeSpectrumFft(x) {
    const L = x.length;
    const re = Float64Array.from(x), im = new Float64Array(L);
    for (let i = 1, j = 0; i < L; i++) {
        let bit = L >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
    }
    for (let len = 2; len <= L; len <<= 1) {
        const ang = -2 * Math.PI / len, half = len >> 1;
        for (let i = 0; i < L; i += len) {
            for (let k = 0; k < half; k++) {
                const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
                const a = i + k, b = a + half;
                const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
                re[b] = re[a] - xr; im[b] = im[a] - xi;
                re[a] += xr; im[a] += xi;
            }
        }
    }
    const out = new Array(L / 2);
    for (let k = 0; k < L / 2; k++) out[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    return out;
}

/** FFT plans per size N: bit-reversal, twiddles and the work arrays (one set per N; the code is synchronous). */
const _fftPlans = new Map();
function fftPlan(N) {
    let p = _fftPlans.get(N);
    if (p) return p;
    const log = Math.round(Math.log2(N)), rev = new Uint32Array(N);
    for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < log; b++) r |= ((i >> b) & 1) << (log - 1 - b); rev[i] = r; }
    const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2);
    for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = Math.sin(2 * Math.PI * i / N); }
    p = { N, rev, cos, sin, re: new Float64Array(N), im: new Float64Array(N) };
    _fftPlans.set(N, p);
    return p;
}
/** In-place iterative radix-2 complex FFT on the plan's work arrays; inverse unscaled. */
function fftInPlace(p, inverse) {
    const { N, rev, cos, sin, re, im } = p;
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= N; size <<= 1) {
        const h = size >> 1, step = N / size;
        for (let s = 0; s < N; s += size) {
            for (let k = 0; k < h; k++) {
                const c = cos[k * step], sn = inverse ? sin[k * step] : -sin[k * step];
                const b = s + k + h, xr = re[b] * c - im[b] * sn, xi = re[b] * sn + im[b] * c;
                re[b] = re[s + k] - xr; im[b] = im[s + k] - xi; re[s + k] += xr; im[s + k] += xi;
            }
        }
    }
}
/**
 * THE AUTOCORRELATION OF ONE FRAME, BY FFT (2026-12-06): out[t] = Σ_i a[i]·a[i+t] for t = 0..maxLag over the first L
 * samples of a, as the direct sum, through a zero-padded FFT of the next power of two ≥ L + maxLag + 1 (no wrap-around).
 * The direct sums cost L·maxLag per frame and were 87 % of an answer's metric time (scripts/voice-metrics-timing.mjs,
 * mimma: 0.15 s per second of dense speech); this is 4.5x faster on a 75 ms HNR frame. It differs from the direct sum
 * only in rounding (at most 3e-15 of out[0]), and every reported value of 78 kept answers and 600 comparison clips
 * came out identical, every evidence count and unit count too (2026-12-06, against the direct sums' code). Pure apart
 * from the shared work arrays.
 * @param {Float64Array} a - the windowed frame.
 * @param {number} L - samples of a to use.
 * @param {number} maxLag
 * @param {Float64Array} out - at least maxLag + 1 long.
 */
export function autocorrelationFft(a, L, maxLag, out) {
    let N = 1;
    while (N < L + maxLag + 1) N <<= 1;
    const p = fftPlan(N), { re, im } = p;
    for (let i = 0; i < L; i++) { re[i] = a[i]; im[i] = 0; }
    for (let i = L; i < N; i++) { re[i] = 0; im[i] = 0; }
    fftInPlace(p, false);
    for (let i = 0; i < N; i++) { re[i] = re[i] * re[i] + im[i] * im[i]; im[i] = 0; }
    fftInPlace(p, true);
    for (let t = 0; t <= maxLag; t++) out[t] = re[t] / N;
    return out;
}

/**
 * WHICH ROBUST SPREAD pitch.variation_st IS: 'mad' (the median absolute deviation of the semitones) or 'half_p10_p90'
 * (half the distance from their 10th to their 90th percentile). Both were derived on the 38 split-half recordings
 * (scripts/voice-health-floors.mjs, ReliabilityFloors, 2026-11-08): half the p10-p90 range agreed between halves
 * from 353 voiced frames, the MAD from 625 (both at the same ±35 %), so it is the half range.
 */
export const PITCH_SPREAD_STATISTIC = 'half_p10_p90';

/**
 * PITCH VARIATION IN SEMITONES FROM THE SPEAKER'S OWN MEDIAN. Each voiced frame's F0 becomes st = 12·log2(f / median
 * f), so the reading is the same for a low voice and a high one moving by the same musical interval, and its spread
 * is robust: 'mad' — median |st| (the median of st is 0 by construction, so this is the median absolute deviation);
 * 'half_p10_p90' — (p90(st) − p10(st)) / 2. One frame an octave off moves neither. Pure.
 * @param {number[]} pitchValues - voiced frames' F0 in Hz, at least one.
 * @param {'mad'|'half_p10_p90'} [statistic]
 * @returns {number} semitones.
 */
export function pitchSpreadSemitones(pitchValues, statistic = PITCH_SPREAD_STATISTIC) {
    const median = percentile(pitchValues, 50);
    const st = pitchValues.map((f) => 12 * Math.log2(f / median));
    if (statistic === 'mad') return percentile(st.map(Math.abs), 50);
    if (statistic === 'half_p10_p90') return (percentile(st, 90) - percentile(st, 10)) / 2;
    throw new Error(`pitchSpreadSemitones: unknown statistic ${statistic}`);
}

/**
 * THE INFLECTION SCORE from its four readings. Pure.
 *   P = clamp(100·(2^(variationSt/12) − 1), 0, 10) — the semitone spread as the share of F0 it spans, in the place
 *       the Hz standard deviation over the mean (σ/μ·100) stood; nothing else changed.
 *   Q = 10 / (1 + 10^(−HNR/10)) — the harmonic share of the power.
 *   V = clamp(100·σdB / (μdBFS + 96), 0, 10) — INFLECTION_VOLUME_FLOOR_DB.
 *   I = max(0, round1(0.5·P + 0.3·Q + 0.2·V)).
 * @returns {number} 0..10, one decimal.
 */
export function inflectionScoreOf({ variationSt, hnrDb, volumeMeanDb, volumeStdDb }) {
    const pitchVariationScore = Math.max(0, Math.min(10, (2 ** (variationSt / 12) - 1) * 100));
    const voiceQualityVariation = 10 / (1 + 10 ** (-hnrDb / 10));
    const volumeAboveFloor = volumeMeanDb + INFLECTION_VOLUME_FLOOR_DB;
    const volumeVariationScore = volumeAboveFloor > 0 ?
        Math.max(0, Math.min(10, (volumeStdDb / volumeAboveFloor) * 100)) : 0;
    const inflectionScore = (pitchVariationScore * 0.5 + voiceQualityVariation * 0.3 + volumeVariationScore * 0.2);
    return Math.max(0, Math.round(inflectionScore * 10) / 10);
}

/**
 * THE CENTROID'S WINDOW (outside review, 2026-12-06; go-forward, cut over at VoiceAnalyticsService.CENTROID_HANN_SINCE).
 * Each 1024-sample centroid window has its own mean removed and is then tapered by a Hann window before the FFT. Before
 * the cutover the window was untapered (rectangular) with its mean left in, so the abrupt edges leaked energy across the
 * spectrum. The taper is Praat's own "Hanning" window, as "Extract part" applies it, sample for sample:
 * w[i] = 0.5 − 0.5·cos(2π(i + 1)/N), i = 0..N−1 (the periodic Hann, ending at 0), so Praat's centre of gravity on the
 * same window, mean removed then Hanning-extracted, is a check of our arithmetic.
 */
const centroidHannCache = new Map();
function centroidHann(n) {
    let w = centroidHannCache.get(n);
    if (!w) {
        w = new Float64Array(n);
        for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 1)) / n);
        centroidHannCache.set(n, w);
    }
    return w;
}

/**
 * The samples x[start, start + n) with their mean removed and the Hann taper applied: the window the spectral centroid
 * reads. Pure; x is not changed.
 * @param {Float32Array} x
 * @param {number} start
 * @param {number} n
 * @returns {Float64Array} in double precision, as the FFT computes
 */
export function centroidWindowOf(x, start, n) {
    const w = centroidHann(n);
    let mean = 0;
    for (let i = 0; i < n; i++) mean += x[start + i];
    mean /= n;
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = (x[start + i] - mean) * w[i];
    return out;
}

export class MetricsCalculator {
    /**
     * Initializes the calculator with the project-wide sample rate from VoiceConstants.
     * No external state is required; all public methods are stateless and accept raw
     * Float32Array audio data directly.
     */
    constructor() {
        const METHOD_NAME = 'constructor';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 'MetricsCalculator initializing...');
        
        this.sampleRate = AUDIO.SAMPLE_RATE;
        /** voicedFrames per audio buffer (a WeakMap: a clip's frames go when its buffer does). */
        this._voicedFramesCache = new WeakMap();
        /** harmonicityFrames per audio buffer, as voicedFrames. */
        this._harmonicityCache = new WeakMap();
    }
    
    // ==================================================
    // CADENCE METRICS (Speech Rate & Timing Analysis)
    // ==================================================
    
    /**
     * Enhanced cadence metrics calculation including pause analysis
     */
    calculateCadenceMetrics(audioData, speechStart, speechEnd, speechDuration, wordCount) {
        const METHOD_NAME = 'calculateCadenceMetrics';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Calculating cadence metrics for ${wordCount ?? 'no'} words in ${speechDuration.toFixed(2)}s`);

        // No span, no cadence: nothing is computed to fill a row (2026-11-06).
        if (!(speechDuration > 0)) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'No speech span for cadence analysis');
            return {
                wpm: null,
                pause_duration_avg: null,
                speech_rate_variability_windowed: null,
                speaking_time_ratio: null,
                rate_windows: 0
            };
        }

        // Analyze pauses in the audio data
        const pauseAnalysis = this.analyzePauses(audioData, speechStart, speechEnd);

        // Words per minute from a transcript's words (WordCount.wordCountOf) — never estimated. No words, no wpm.
        // THE DIVISOR IS SPEECH-ACTIVE TIME (Ed's ruling): the span less the pauses inside it — the same pauses, by the
        // same detector, that speaking_time_ratio takes out of the span. A pause is not speaking; dividing by the whole
        // span read a man who stops to think as a slow talker. No active time, no wpm.
        const activeSeconds = speechDuration - pauseAnalysis.totalDuration;
        const wpm = Number.isFinite(wordCount) && activeSeconds > 0 ? Math.round((wordCount * 60) / activeSeconds) : null;

        // Speech rate variability over 1 s windows inside the speech stretches; null = fewer than two windows
        const rateWindows = this.speechRateWindows(audioData, speechStart, speechEnd);
        const speechRateVariability = this.calculateSpeechRateVariabilityWindowed(audioData, speechStart, speechEnd);

        // Active speech time over the speech span (the pause detector inside the span)
        const speakingTimeRatio = this.calculateSpeakingTimeRatio(audioData, speechStart, speechEnd);

        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Cadence: WPM=${wpm ?? 'n/a'}, Pauses=${pauseAnalysis.count}, Speaking ratio=${speakingTimeRatio === null ? 'n/a' : speakingTimeRatio.toFixed(2)}`);

        // pause_count and pause_duration_total are no longer metrics (Ed's ruling, 2026-11-06): both grow with the
        // span, so the two halves of 60 s of one reader never agreed within ±1 pause or ±0.15 s (19 vs 26 pauses, 5.10
        // vs 5.53 s at 29.9 s each) — no floor on any speech. pause_duration_avg and speaking_time_ratio stay.
        return {
            wpm: wpm,
            pause_duration_avg: Number(pauseAnalysis.avgDuration.toFixed(2)),
            speech_rate_variability_windowed: speechRateVariability === null ? null : Number(speechRateVariability.toFixed(3)),
            speaking_time_ratio: speakingTimeRatio === null ? null : Number(speakingTimeRatio.toFixed(3)),
            // evidence, not a metric: the rate windows (1 s, or a stretch's last 0.5-1 s) the variability read (ReliabilityFloors)
            rate_windows: rateWindows.length
        };
    }

    /**
     * speaking_time_ratio: (span − pauses inside the span) ÷ span (Ed's ruling, 2026-11-06). The span is the speech
     * span (speechSpanOf — what detectSpeechBoundaries hands the cadence), the pauses those analyzePauses finds inside
     * it; silence before he starts or after he finishes does not count.
     * @param {Float32Array} audioData - Full recording PCM data.
     * @param {number} [speechStart] - span start, s; with `speechEnd`. Omitted: speechSpanOf(audioData).
     * @param {number} [speechEnd] - span end, s.
     * @returns {number|null} ratio in [0, 1]; 0 when there is no span (no speech); null for an empty clip.
     */
    calculateSpeakingTimeRatio(audioData, speechStart, speechEnd) {
        if (!audioData || audioData.length === 0) return null;
        if (speechStart === undefined || speechEnd === undefined) {
            const span = speechSpanOf(audioData, this.sampleRate);
            speechStart = span.speechStart; speechEnd = span.speechEnd;
        }
        const spanSeconds = speechEnd - speechStart;
        if (!(spanSeconds > 0)) return 0;
        const pauses = this.analyzePauses(audioData, speechStart, speechEnd);
        return Math.max(0, Math.min(1, (spanSeconds - pauses.totalDuration) / spanSeconds));
    }

    /**
     * Analyze pauses in speech
     */
    analyzePauses(audioData, speechStart, speechEnd) {
        const METHOD_NAME = 'analyzePauses';
        
        // Convert time to sample indices
        const startSample = Math.floor(speechStart * this.sampleRate);
        const endSample = Math.floor(speechEnd * this.sampleRate);
        const speechData = audioData.slice(startSample, endSample);
        
        if (speechData.length === 0) {
            return { count: 0, totalDuration: 0, avgDuration: 0, intervals: [], spanSeconds: 0 };
        }
        
        // 10 ms windows' mean power; a pause is a window that is not speech (LevelGate, DEPTH_DB.SPEECH: under 5% of
        // the loudest window's RMS — the figure this detector always used, now said as power against power)
        const windowSize = Math.floor(this.sampleRate * 0.01); // 10ms windows
        const energyValues = [];

        for (let i = 0; i < speechData.length - windowSize; i += windowSize) {
            energyValues.push(meanPower(speechData, i, i + windowSize));
        }

        if (energyValues.length === 0) {
            return { count: 0, totalDuration: 0, avgDuration: 0, intervals: [], spanSeconds: speechData.length / this.sampleRate };
        }

        const speech = levelGate(energyValues, DEPTH_DB.SPEECH);

        // Find pause segments (durations; intervals: [start, end] seconds from the span's start)
        const pauses = [];
        const intervals = [];
        let pauseStart = -1;

        for (let i = 0; i < energyValues.length; i++) {
            const timeSeconds = (i * windowSize) / this.sampleRate;

            if (!speech.passes(energyValues[i])) {
                // Start of pause
                if (pauseStart === -1) {
                    pauseStart = timeSeconds;
                }
            } else {
                // End of pause
                if (pauseStart !== -1) {
                    const pauseDuration = timeSeconds - pauseStart;
                    // Only count pauses longer than MIN_RUN_MS (100 ms)
                    if (pauseDuration > MIN_RUN_MS / 1000) {
                        pauses.push(pauseDuration);
                        intervals.push([pauseStart, timeSeconds]);
                    }
                    pauseStart = -1;
                }
            }
        }
        
        // Handle pause that extends to end
        if (pauseStart !== -1) {
            const pauseDuration = (speechData.length / this.sampleRate) - pauseStart;
            if (pauseDuration > MIN_RUN_MS / 1000) {
                pauses.push(pauseDuration);
                intervals.push([pauseStart, speechData.length / this.sampleRate]);
            }
        }
        
        const totalPauseDuration = pauses.reduce((sum, duration) => sum + duration, 0);
        const avgPauseDuration = pauses.length > 0 ? totalPauseDuration / pauses.length : 0;
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Found ${pauses.length} pauses, total duration: ${totalPauseDuration.toFixed(2)}s`);
        
        return {
            count: pauses.length,
            totalDuration: totalPauseDuration,
            avgDuration: avgPauseDuration,
            intervals,
            spanSeconds: speechData.length / this.sampleRate
        };
    }

    /**
     * THE SPEECH STRETCHES: the span with its pauses (analyzePauses, the one pause detector) taken out — each a
     * maximal run between two pauses, or between a pause and the span's edge. Dips under MIN_RUN_MS are not pauses,
     * so they stay inside a stretch.
     * @returns {Array<[number, number]>} [start, end] in seconds of the clip, in order.
     */
    speechStretches(audioData, speechStart, speechEnd) {
        const p = this.analyzePauses(audioData, speechStart, speechEnd);
        const origin = Math.floor(speechStart * this.sampleRate) / this.sampleRate;
        const out = [];
        let from = 0;
        for (const [a, b] of p.intervals) {
            if (a > from) out.push([origin + from, origin + a]);
            from = b;
        }
        if (p.spanSeconds > from) out.push([origin + from, origin + p.spanSeconds]);
        return out;
    }

    /**
     * THE RATE WINDOWS (speech_rate_variability_windowed). Each speech stretch (speechStretches) is cut from its start
     * into consecutive RATE_WINDOW_SECONDS (1 s) windows; what is left at its end is a window of its own when it is at
     * least RATE_WINDOW_MIN_SECONDS (0.5 s), and dropped when shorter. A window never crosses a pause: it lies inside
     * one stretch. Its rate is the syllables that OPEN inside it (syllableOnsets, the one syllable detector, run once
     * over the whole span and judged against the span's loudest window, so a syllable is counted once even when it
     * runs over a window's edge) per second of the window. A window with no onset is read as 0: it is speech by the
     * pause detector, a held sound with no new syllable. The windows' count is the evidence the variability is floored
     * on (ReliabilityFloors).
     * @returns {number[]} syllables per second of each window, in order.
     */
    speechRateWindows(audioData, speechStart, speechEnd) {
        if (!(speechEnd > speechStart)) return [];
        const startSample = Math.floor(speechStart * this.sampleRate);
        const span = audioData.subarray(startSample, Math.floor(speechEnd * this.sampleRate));
        if (!span.length) return [];
        const origin = startSample / this.sampleRate;
        const powers = syllableFramePowers(span, this.sampleRate);
        const onsets = syllableOnsets(span, this.sampleRate, { loudest: levelGate(powers, DEPTH_DB.SYLLABLE).loudest })
            .map((k) => origin + k * AUDIO.SYLLABLE_WINDOW_MS / 1000);
        const rates = [];
        for (const [a, b] of this.speechStretches(audioData, speechStart, speechEnd)) {
            for (let w = a; w < b; w += RATE_WINDOW_SECONDS) {
                const end = Math.min(b, w + RATE_WINDOW_SECONDS), len = end - w;
                if (len < RATE_WINDOW_MIN_SECONDS - 1e-9) break;
                let n = 0;
                for (const t of onsets) if (t >= w && t < end) n++;
                rates.push(n / len);
            }
        }
        return rates;
    }

    /**
     * Speech rate variability, windowed: the coefficient of variation (population standard deviation over the mean)
     * of speechRateWindows.
     * @returns {number|null} CV; null when there are fewer than two windows — nothing is stored, never a 0.
     */
    calculateSpeechRateVariabilityWindowed(audioData, speechStart, speechEnd) {
        const METHOD_NAME = 'calculateSpeechRateVariabilityWindowed';
        const rates = this.speechRateWindows(audioData, speechStart, speechEnd);
        if (rates.length < 2) return null;
        const meanRate = rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
        const variance = rates.reduce((sum, rate) => sum + Math.pow(rate - meanRate, 2), 0) / rates.length;
        const coefficientOfVariation = meanRate > 0 ? Math.sqrt(variance) / meanRate : 0;
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Speech rate variability (windowed): ${coefficientOfVariation.toFixed(3)} (CV over ${rates.length} windows)`);
        return coefficientOfVariation;
    }

    // ==================================================
    // CLARITY METRICS (Signal Quality & Intelligibility)
    // ==================================================
    
    /**
     * Enhanced clarity metrics calculation - reuses existing methods where possible
     */
    calculateClarityMetrics(audioData) {
        const METHOD_NAME = 'calculateClarityMetrics';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Calculating clarity metrics for ${audioData.length} samples`);
        
        if (audioData.length === 0) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'No audio data for clarity calculation');
            return {
                snr_db: 0,
                high_freq_ratio: 0,
                consonant_clarity: 0,
                spectral_clarity: 0
            };
        }
        
        // Find highest energy section for analysis (reuse existing logic)
        const windowSize = Math.floor(this.sampleRate * 0.02);
        let maxEnergy = 0;
        let bestStartIndex = 0;
        
        for (let i = 0; i < audioData.length - windowSize; i += windowSize) {
            let energy = 0;
            for (let j = i; j < i + windowSize && j < audioData.length; j++) {
                energy += audioData[j] * audioData[j];
            }
            if (energy > maxEnergy) {
                maxEnergy = energy;
                bestStartIndex = i;
            }
        }
        
        // Analyze larger window around speech
        const analysisWindowSize = Math.min(8000, audioData.length - bestStartIndex);
        const speechData = audioData.slice(bestStartIndex, bestStartIndex + analysisWindowSize);
        
        // Calculate Signal-to-Noise Ratio
        const snrDb = this.calculateSignalToNoiseRatio(speechData);
        
        // Calculate High Frequency Ratio (reuse existing tone calculation logic)
        const highFreqRatio = this.calculateHighFrequencyRatio(speechData);
        
        // Calculate Consonant Clarity using existing ZCR logic from old calculateClarity
        const consonantClarity = this.calculateConsonantClaritySimple(speechData);
        
        // Calculate Spectral Clarity using existing spectral methods
        const spectralClarity = this.calculateSpectralClaritySimple(speechData);
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Clarity: SNR=${snrDb.toFixed(1)}dB, HF ratio=${highFreqRatio.toFixed(3)}, Consonant=${consonantClarity.toFixed(3)}, Spectral=${spectralClarity.toFixed(3)}`);
        
        return {
            snr_db: Number(snrDb.toFixed(1)),
            high_freq_ratio: Number(highFreqRatio.toFixed(3)),
            consonant_clarity: Number(consonantClarity.toFixed(3)),
            spectral_clarity: Number(spectralClarity.toFixed(3))
        };
    }

    /**
     * Simple consonant clarity using existing ZCR logic from old calculateClarity
     */
    calculateConsonantClaritySimple(audioData) {
        if (audioData.length === 0) return 0;
        
        // Zero crossing rate (from existing calculateClarity method)
        let zeroCrossings = 0;
        for (let i = 1; i < audioData.length; i++) {
            if ((audioData[i] >= 0) !== (audioData[i - 1] >= 0)) {
                zeroCrossings++;
            }
        }
        const zcr = zeroCrossings / (audioData.length / this.sampleRate);
        
        // High frequency energy ratio (from existing calculateClarity method)
        let totalEnergy = 0;
        let highFreqEnergy = 0;
        
        for (let i = 0; i < audioData.length; i++) {
            const energy = audioData[i] * audioData[i];
            totalEnergy += energy;
            
            if (i > 0) {
                const diff = Math.abs(audioData[i] - audioData[i - 1]);
                highFreqEnergy += diff * diff;
            }
        }
        
        const highFreqRatio = totalEnergy > 0 ? highFreqEnergy / totalEnergy : 0;
        
        // Combine ZCR and high freq ratio for consonant clarity
        const zcrScore = Math.min(1, zcr / 1000);
        const hfScore = Math.min(1, highFreqRatio * 2);
        
        return (zcrScore + hfScore) / 2;
    }

    /**
     * Calculate High Frequency Ratio (simplified version)
     */
    calculateHighFrequencyRatio(audioData) {
        if (audioData.length < 512) return 0;
        
        // Use existing spectrum calculation
        const windowSize = Math.min(1024, audioData.length);
        const window = audioData.slice(0, windowSize);
        const spectrum = this.calculateSpectrum(window); // Reuse existing method
        
        let totalEnergy = 0;
        let highFreqEnergy = 0;
        
        for (let i = 0; i < spectrum.length; i++) {
            const frequency = i * this.sampleRate / (2 * spectrum.length);
            const energy = spectrum[i] * spectrum[i];
            
            totalEnergy += energy;
            
            // High frequency range: above 2kHz (good for consonants)
            if (frequency > 2000) {
                highFreqEnergy += energy;
            }
        }
        
        return totalEnergy > 0 ? highFreqEnergy / totalEnergy : 0;
    }

    /**
     * Calculate Signal-to-Noise Ratio (new method)
     */
    calculateSignalToNoiseRatio(audioData) {
        if (audioData.length === 0) return 0;
        
        // Calculate signal power (RMS of entire signal)
        const signalRMS = this.calculateRMSEnergy(audioData); // Reuse existing method
        const signalPower = signalRMS * signalRMS;
        
        // Estimate noise floor from quieter portions
        const windowSize = Math.floor(this.sampleRate * 0.01); // 10ms windows
        const energyValues = [];
        
        for (let i = 0; i < audioData.length - windowSize; i += windowSize) {
            const window = audioData.slice(i, i + windowSize);
            const energy = this.calculateRMSEnergy(window); // Reuse existing method
            energyValues.push(energy * energy); // Convert to power
        }
        
        if (energyValues.length === 0) return 0;
        
        // Sort energies and take bottom 20% as noise estimate
        energyValues.sort((a, b) => a - b);
        const noiseEstimateCount = Math.max(1, Math.floor(energyValues.length * 0.2));
        let noisePower = 0;
        for (let i = 0; i < noiseEstimateCount; i++) {
            noisePower += energyValues[i];
        }
        noisePower = noisePower / noiseEstimateCount;
        
        // Calculate SNR in dB
        const snr = noisePower > 0 ? 10 * Math.log10(signalPower / noisePower) : 30;
        
        return Math.max(0, Math.min(40, snr)); // Clamp between 0-40dB
    }

    /**
     * Simple spectral clarity using existing spectral methods
     */
    calculateSpectralClaritySimple(audioData) {
        if (audioData.length < 512) return 0;
        
        const windowSize = Math.min(1024, audioData.length);
        const window = audioData.slice(0, windowSize);
        const spectrum = this.calculateSpectrum(window); // Reuse existing method
        
        // Use existing spectral centroid method
        const centroid = this.calculateSpectralCentroid(spectrum);
        
        // Use existing spectral rolloff method  
        const rolloff = this.calculateSpectralRolloff(spectrum);
        
        // Simple spectral clarity based on centroid and rolloff
        const centroidScore = Math.min(1, centroid / 4000); // Normalize to 4kHz
        const rolloffScore = Math.min(1, rolloff / 8000);   // Normalize to 8kHz
        
        return (centroidScore + rolloffScore) / 2;
    }

    // ==================================================
    // PITCH METRICS (Fundamental Frequency Analysis)
    // ==================================================
    
    /**
     * Enhanced pitch metrics calculation
     */
    calculatePitchMetrics(audioData) {
        const METHOD_NAME = 'calculatePitchMetrics';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Calculating pitch metrics for ${audioData.length} samples`);

        const pitchValues = this.voicedFrames(audioData).map((f) => f.pitch);

        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Found ${pitchValues.length} valid pitch values`);
        
        if (pitchValues.length < 3) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'Not enough pitch data');
            return { mean_hz: null, variation_st: null, p5_hz: null, p95_hz: null, p5_p95_range_hz: null, sample_count: pitchValues.length };
        }

        // ROBUST PERCENTILES, NOT EXTREMES (Ed's ruling, 2026-11-06): min and max were single frames, which no amount
        // of speech makes stable; the 5th and 95th percentiles of the voiced frames' F0 are, and the names say so.
        const pitchP5 = percentile(pitchValues, 5);
        const pitchP95 = percentile(pitchValues, 95);
        const pitchMean = pitchValues.reduce((sum, p) => sum + p, 0) / pitchValues.length;
        // PITCH VARIATION IN SEMITONES FROM THE SPEAKER'S OWN MEDIAN (pitchSpreadSemitones), replacing the Hz standard deviation.
        const variationSt = pitchSpreadSemitones(pitchValues);

        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Pitch: Mean=${pitchMean.toFixed(1)}Hz, Variation=${variationSt.toFixed(2)} st (${PITCH_SPREAD_STATISTIC}), P5-P95=${pitchP5.toFixed(1)}-${pitchP95.toFixed(1)}Hz`);

        return {
            mean_hz: Number(pitchMean.toFixed(1)),
            variation_st: Number(variationSt.toFixed(2)),
            p5_hz: Number(pitchP5.toFixed(1)),
            p95_hz: Number(pitchP95.toFixed(1)),
            p5_p95_range_hz: Number((pitchP95 - pitchP5).toFixed(1)),
            sample_count: pitchValues.length
        };
    }

    /**
     * THE PITCH TRACKER'S VOICED FRAMES — the one framing pitch metrics, harmonic_to_noise, jitter and shimmer all
     * read. Over the whole buffer (measurePcm passes the speech span); PITCH_FRAME_SAMPLES frames (three periods of PITCH.MIN_FREQ:
     * 50 ms) on a PITCH_HOP_SAMPLES (7.5 ms) hop; a frame over the level gate whose estimatePitchForWindow finds an
     * F0 in PITCH.MIN_FREQ..MAX_FREQ (60-500 Hz) is voiced.
     * @param {Float32Array} audioData - Full recording PCM data.
     * @returns {Array<{start: number, window: Float32Array, pitch: number}>} each voiced frame — its first sample in
     *   `audioData`, its samples, its F0 in Hz — in time order.
     */
    voicedFrames(audioData) {
        // One clip is read by pitch, HNR and the period marks, and again inside inflection: the frames are computed once
        // per buffer (the 50 ms frame costs ~3x the old 30 ms one, so six passes would not be free on a Pi).
        const cached = this._voicedFramesCache.get(audioData);
        if (cached) return cached;
        // THE WHOLE BUFFER (Ed's ruling, 2026-11-06): it read at most 2 s from the loudest 20 ms window, so a long answer
        // never gained evidence past 2 s. measurePcm hands this the speech span; a direct caller gets the clip it passed.
        const bestStartIndex = 0;
        const speechData = audioData;

        // A frame is loud enough to read within DEPTH_DB.VOICED (1% of the power) of the loudest frame (LevelGate).
        // ⚠ Like with like: it compared the frame's RMS with 1% of the loudest 20 ms window's SUMMED energy, which
        // rejected every frame once that window passed ~0.47 RMS — loud speech read pitch 0 and HNR null (2026-11-06).
        const pitchWindowSize = PITCH_FRAME_SAMPLES;
        const hop = PITCH_HOP_SAMPLES;
        const starts = [];
        const powers = [];
        for (let i = 0; i < speechData.length - pitchWindowSize; i += hop) {
            starts.push(i);
            powers.push(meanPower(speechData, i, i + pitchWindowSize));
        }
        const loudEnough = levelGate(powers, DEPTH_DB.VOICED);

        // PATH TRACKING (Praat's, Boersma 1993): every frame offers its pitch candidates (pitchCandidates) and an
        // UNVOICED candidate; frames under the level gate offer only the unvoiced one. The path through the frames that
        // maximises Σ strength − Σ transition cost is the pitch track: a voiced-to-voiced step costs
        // TRACK.OCTAVE_JUMP_COST per octave jumped, a voiced/unvoiced switch TRACK.VOICED_UNVOICED_COST, both scaled to
        // Praat's 10 ms step. An isolated octave jump (one frame at 2F or F/2 inside a smooth contour) no longer
        // survives: it would have to pay two octave jumps to visit.
        //
        // ⚠ AND ACROSS A SHORT GAP (2026-11-06, dev1 take 009): Praat charges no jump across unvoiced frames, so a voiced
        // run that begins after a consonant begins free — take 009's "cut myself" re-entered at 485 Hz (a strong r = 0.65
        // at a third of the period) after 127 ms unvoiced, against 141 Hz before the gap. Here a voiced frame within
        // TRACK.BRIDGE_SECONDS of the path's last voiced frame also pays the jump from THAT frame's F0; past it (a pause,
        // a new phrase) the pitch may reset freely. The path keeps, per state, its last voiced F0 and when it was.
        const tsc = 0.01 / (hop / this.sampleRate);
        const bridgeFrames = Math.round(TRACK.BRIDGE_SECONDS * this.sampleRate / hop);
        const UNVOICED = { f: 0, strength: TRACK.VOICING_THRESHOLD };
        const cands = starts.map((i, k) => (loudEnough.passes(powers[k])
            ? [UNVOICED, ...this.pitchCandidates(speechData.subarray(i, i + pitchWindowSize))]
            : [{ f: 0, strength: 0 }]));
        const jump = (f1, f2) => TRACK.OCTAVE_JUMP_COST * tsc * Math.abs(Math.log2(f1 / f2));
        const score = [], from = [], lastF = [], lastK = [];
        for (let k = 0; k < cands.length; k++) {
            const n = cands[k].length;
            score.push(new Float64Array(n)); from.push(new Int32Array(n));
            lastF.push(new Float64Array(n)); lastK.push(new Int32Array(n));
            for (let j = 0; j < n; j++) {
                const c = cands[k][j];
                if (k === 0) { score[k][j] = c.strength; lastF[k][j] = c.f; lastK[k][j] = c.f ? 0 : -1; continue; }
                let best = -Infinity, arg = 0;
                for (let i = 0; i < cands[k - 1].length; i++) {
                    const p = cands[k - 1][i];
                    let cost = 0;
                    if (p.f && c.f) cost = jump(p.f, c.f);
                    else if (p.f || c.f) {
                        cost = TRACK.VOICED_UNVOICED_COST * tsc;
                        // unvoiced -> voiced: the jump from the path's last voiced frame, when it is within the bridge
                        if (c.f && lastK[k - 1][i] >= 0 && k - lastK[k - 1][i] <= bridgeFrames) cost += jump(lastF[k - 1][i], c.f);
                    }
                    const s = score[k - 1][i] - cost;
                    if (s > best) { best = s; arg = i; }
                }
                score[k][j] = best + c.strength;
                from[k][j] = arg;
                lastF[k][j] = c.f ? c.f : lastF[k - 1][arg];
                lastK[k][j] = c.f ? k : lastK[k - 1][arg];
            }
        }
        const frames = [];
        if (cands.length) {
            let j = 0;
            const last = cands.length - 1;
            for (let i = 1; i < cands[last].length; i++) if (score[last][i] > score[last][j]) j = i;
            for (let k = last; k >= 0; k--) {
                const c = cands[k][j];
                if (c.f > 0) frames.push({ start: bestStartIndex + starts[k], window: speechData.slice(starts[k], starts[k] + pitchWindowSize), pitch: c.f });
                j = from[k][j];
            }
            frames.reverse();
        }
        this._voicedFramesCache.set(audioData, frames);
        return frames;
    }

    /**
     * Estimate the dominant fundamental frequency (F0) of a full audio buffer.
     *
     * Locates the highest-energy 20 ms window to identify the most active speech
     * region, then runs normalized autocorrelation over an 8 000-sample analysis
     * window centred on that region.  The lag that yields the highest correlation
     * in the range [sampleRate/PITCH.MAX_FREQ, sampleRate/PITCH.MIN_FREQ] is
     * converted to Hz.
     *
     * Unlike `estimatePitchForWindow()`, this method operates on the full recording
     * and returns a single representative pitch value rather than a per-window estimate.
     * Falls back to 150 Hz when no clear periodicity is found.
     *
     * @param {Float32Array} audioData - Full recording PCM data.
     * @returns {number} Estimated pitch in Hz (typically 70–300).  Returns 150 on failure.
     */
    estimatePitch(audioData) {
        const METHOD_NAME = 'estimatePitch';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Estimating pitch for ${audioData.length} samples`);
        
        if (audioData.length === 0) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'No audio data for pitch calculation');
            return 150;
        }

        // Find the portion with actual speech by looking for higher energy
        const windowSize = Math.floor(this.sampleRate * 0.02); // 20ms windows
        let maxEnergy = 0;
        let bestStartIndex = 0;
        
        // Find the window with highest energy (likely speech)
        for (let i = 0; i < audioData.length - windowSize; i += windowSize) {
            let energy = 0;
            for (let j = i; j < i + windowSize && j < audioData.length; j++) {
                energy += audioData[j] * audioData[j];
            }
            if (energy > maxEnergy) {
                maxEnergy = energy;
                bestStartIndex = i;
            }
        }
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Max energy for pitch: ${maxEnergy.toFixed(6)} at index ${bestStartIndex}`);
        
        // Use a larger window around the highest energy section
        const analysisWindowSize = Math.min(8000, audioData.length - bestStartIndex);
        const analysisData = audioData.slice(bestStartIndex, bestStartIndex + analysisWindowSize);
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Pitch analysis window: ${analysisWindowSize} samples`);
        
        const minPeriod = Math.floor(this.sampleRate / PITCH.MAX_FREQ);
        const maxPeriod = Math.floor(this.sampleRate / PITCH.MIN_FREQ);

        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Pitch period range: ${minPeriod} to ${maxPeriod} samples`);

        let bestCorrelation = 0;
        let bestLag = 0;
        let correlationCount = 0;

        for (let lag = minPeriod; lag < Math.min(maxPeriod, analysisData.length / 2); lag++) {
            let correlation = 0;
            let norm1 = 0, norm2 = 0;

            for (let i = 0; i < analysisData.length - lag; i++) {
                correlation += analysisData[i] * analysisData[i + lag];
                norm1 += analysisData[i] * analysisData[i];
                norm2 += analysisData[i + lag] * analysisData[i + lag];
            }

            if (norm1 > 0 && norm2 > 0) {
                correlation = correlation / Math.sqrt(norm1 * norm2);
            }

            if (correlation > bestCorrelation) {
                bestCorrelation = correlation;
                bestLag = lag;
            }
            correlationCount++;
        }
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Tested ${correlationCount} pitch periods, best correlation: ${bestCorrelation.toFixed(4)} at lag ${bestLag}`);

        const estimatedPitch = bestLag > 0 ? Math.round(this.sampleRate / bestLag) : 150;
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Pitch estimated: ${estimatedPitch} Hz`);

        return estimatedPitch;
    }
    
    /**
     * PITCH CANDIDATES of one frame — Praat's autocorrelation method (Boersma 1993). The DC-removed frame is Hann-windowed
     * and its autocorrelation divided by the WINDOW's own normalised autocorrelation, r(τ) = (r_a(τ)/r_a(0)) /
     * (r_w(τ)/r_w(0)): without that correction the taper makes every longer lag read lower, which is a bias towards the
     * higher octave (the old tracker's 500 Hz frames). Each local maximum of r in PITCH.MIN_FREQ..MAX_FREQ is a
     * candidate, its lag and height refined by a parabola; its strength is r − TRACK.OCTAVE_COST · log2(MIN_FREQ · τ),
     * which, all else equal, prefers the higher of two octaves (against sub-harmonic picks).
     * @param {Float32Array} windowData - PITCH_FRAME_SAMPLES of PCM.
     * @returns {Array<{f: number, r: number, strength: number}>} up to TRACK.MAX_CANDIDATES, strongest first.
     */
    pitchCandidates(windowData) {
        const L = windowData.length;
        if (L < 3) return [];
        const rw = this._hannAutocorrelation(L);
        let mean = 0;
        for (let i = 0; i < L; i++) mean += windowData[i];
        mean /= L;
        const a = new Float64Array(L);
        for (let i = 0; i < L; i++) a[i] = (windowData[i] - mean) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / L));
        const minLag = Math.max(2, Math.floor(this.sampleRate / PITCH.MAX_FREQ));
        const maxLag = Math.min(Math.ceil(this.sampleRate / PITCH.MIN_FREQ), Math.floor(L / 3));
        const acv = autocorrelationFft(a, L, maxLag + 1, new Float64Array(maxLag + 2));
        const ac = (tau) => acv[tau];
        const r0 = ac(0);
        if (!(r0 > 0)) return [];
        const r = new Float64Array(maxLag + 2);
        for (let tau = minLag - 1; tau <= maxLag + 1; tau++) r[tau] = (ac(tau) / r0) / rw[tau];
        const out = [];
        for (let tau = minLag; tau <= maxLag; tau++) {
            if (!(r[tau] > 0 && r[tau] > r[tau - 1] && r[tau] >= r[tau + 1])) continue;
            const y0 = r[tau - 1], y1 = r[tau], y2 = r[tau + 1], den = y0 - 2 * y1 + y2;
            const d = den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)) : 0;
            const lag = tau + d, peak = Math.min(1, y1 - 0.25 * (y0 - y2) * d);
            const f = this.sampleRate / lag;
            if (f < PITCH.MIN_FREQ || f > PITCH.MAX_FREQ) continue;
            out.push({ f, r: peak, strength: peak - TRACK.OCTAVE_COST * Math.log2(PITCH.MIN_FREQ * lag / this.sampleRate) });
        }
        out.sort((x, y) => y.strength - x.strength);
        return out.slice(0, TRACK.MAX_CANDIDATES);
    }

    /** The Hann window's normalised autocorrelation r_w(τ)/r_w(0) for frame length L (cached per L). @private */
    _hannAutocorrelation(L) {
        if (!this._rwCache) this._rwCache = new Map();
        let rw = this._rwCache.get(L);
        if (rw) return rw;
        const w = new Float64Array(L);
        for (let i = 0; i < L; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / L);
        rw = new Float64Array(L);
        let z = 0;
        for (let i = 0; i < L; i++) z += w[i] * w[i];
        for (let tau = 0; tau < L; tau++) { let s = 0; for (let i = 0; i + tau < L; i++) s += w[i] * w[i + tau]; rw[tau] = s / z; }
        this._rwCache.set(L, rw);
        return rw;
    }

    /**
     * One frame's F0 on its own: its strongest pitch candidate, when that is at least TRACK.VOICING_THRESHOLD; else 0.
     * voicedFrames does not use this — it tracks a path across frames — but a single frame has no path.
     * @param {Float32Array|number[]} windowData - PCM samples for one analysis window (PITCH_FRAME_SAMPLES).
     * @returns {number} Estimated pitch in Hz, or 0 if no reliable pitch is detected.
     */
    estimatePitchForWindow(windowData) {
        const best = this.pitchCandidates(Float32Array.from(windowData))[0];
        return best && best.r >= TRACK.VOICING_THRESHOLD ? best.f : 0;
    }

    // ==================================================
    // VOICE QUALITY METRICS (Tone & Harmonic Analysis)
    // ==================================================
    
    /**
     * Enhanced voice quality metrics calculation - replaces subjective tone scoring
     */
    calculateVoiceQualityMetrics(audioData) {
        const METHOD_NAME = 'calculateVoiceQualityMetrics';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Calculating voice quality metrics for ${audioData.length} samples`);
        
        if (audioData.length === 0) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'No audio data for voice quality calculation');
            return { harmonic_to_noise: null, spectral_centroid: null, jitter: null, shimmer: null, voiced_frames: 0, glottal_periods: 0, centroid_windows: 0 };
        }

        // The centroid reads the whole buffer (Ed's ruling, 2026-11-06): it read 1 s from the loudest 20 ms window, so a
        // long answer never gained centroid windows past 1 s. measurePcm hands this the speech span.
        const speechData = audioData;

        // Harmonic-to-Noise Ratio in dB, Praat's "To Harmonicity (ac)" (null when no frame is voiced)
        const harmonicToNoise = this.calculateHarmonicToNoiseRatio(audioData);
        const hnrValue = harmonicToNoise === null ? null : Number(harmonicToNoise.toFixed(1));
        // Local jitter and shimmer, period by period on the same voiced frames (null when under three periods).
        // Four decimals: a healthy voice reads under ~0.01 and ~0.04, which three decimals would barely tell apart.
        const marks = this.periodMarks(audioData);
        const jitterRaw = this.calculateJitter(audioData, marks);
        const shimmerRaw = this.calculateShimmer(audioData);   // at peakMarks, not the cc marks
        const jitter = jitterRaw === null ? null : Number(jitterRaw.toFixed(4));
        const shimmer = shimmerRaw === null ? null : Number(shimmerRaw.toFixed(4));
        // evidence, not metrics (ReliabilityFloors): voiced frames, glottal periods, centroid windows
        const voicedFrames = this.voicedFrames(audioData).length;
        const glottalPeriods = marks.reduce((n, run) => n + Math.max(0, run.length - 1), 0);

        if (speechData.length < 1024) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'Speech data too short for voice quality analysis');
            return { harmonic_to_noise: hnrValue, spectral_centroid: null, jitter, shimmer, voiced_frames: voicedFrames, glottal_periods: glottalPeriods, centroid_windows: 0 };
        }

        // Average Spectral Centroid (brightness/darkness of voice), on VOICED windows only (Ed's ruling, 2026-11-06):
        // a window counts when its start, centre and end lie in the pitch tracker's voiced frames, so pauses and clicks do not.
        const centroid = this.calculateAverageSpectralCentroid(speechData, this.voicedFrames(audioData));

        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Voice Quality: HNR=${hnrValue === null ? 'n/a' : `${hnrValue} dB`}, Centroid=${centroid.hz === null ? 'n/a' : `${centroid.hz.toFixed(0)}Hz`}, Jitter=${jitter ?? 'n/a'}, Shimmer=${shimmer ?? 'n/a'}`);

        return {
            harmonic_to_noise: hnrValue,
            spectral_centroid: centroid.hz === null ? null : Number(centroid.hz.toFixed(0)),
            jitter,
            shimmer,
            voiced_frames: voicedFrames,
            glottal_periods: glottalPeriods,
            centroid_windows: centroid.windows
        };
    }

    /**
     * Calculate average spectral centroid using existing methods.
     * @returns {{hz: number|null, windows: number, values: number[]}} the mean centroid over the 1024-sample windows that
     *   have one, how many did (its evidence, ReliabilityFloors), and each one's centroid; hz null when none did
     */
    calculateAverageSpectralCentroid(audioData, voiced = null) {
        const METHOD_NAME = 'calculateAverageSpectralCentroid';

        const windowSize = Math.min(1024, audioData.length);
        let totalCentroid = 0;
        let windowCount = 0;
        const values = [];   // each counted window's centroid: the units daily pooling averages (Pooling.js)
        // voiced: the samples a voiced frame covers (frames index into this same buffer); no list, every window counts
        let covered = null;
        if (voiced) {
            covered = new Uint8Array(audioData.length);
            for (const f of voiced) covered.fill(1, f.start, Math.min(audioData.length, f.start + f.window.length));
        }

        // Analyze multiple windows and average the centroids
        for (let i = 0; i < audioData.length - windowSize; i += windowSize / 2) {
            // voiced at its start, middle and end: a window straddling the edge of a voiced run reads what follows it
            if (covered && !(covered[i] && covered[i + (windowSize >> 1)] && covered[i + windowSize - 1])) continue;
            const window = centroidWindowOf(audioData, i, windowSize);
            const spectrum = this.calculateSpectrum(window); // Reuse existing method
            const centroid = this.calculateSpectralCentroid(spectrum); // Reuse existing method
            
            if (centroid > 0) {
                totalCentroid += centroid;
                windowCount++;
                values.push(centroid);
            }
        }
        
        const avgCentroid = windowCount > 0 ? totalCentroid / windowCount : null;
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Average spectral centroid: ${avgCentroid === null ? 'n/a' : avgCentroid.toFixed(0)}Hz (${windowCount} windows)`);
        
        return { hz: avgCentroid, windows: windowCount, values };
    }

    /**
     * HARMONICS-TO-NOISE RATIO, PRAAT'S "To Harmonicity (ac)" (Ed's ruling, 2026-12-05; go-forward only, cut over at
     * VoiceAnalyticsService.HNR_PRAAT_SINCE). The mean of harmonicityFrames' per-frame dB, averaged in dB as Praat's
     * "Get mean" does. It replaced the average r of the pitch tracker's frames at their tracked period, converted
     * once, which read a median 1.9 dB under Praat's ac method (300 clips over our floors, 2026-12-05); this reads
     * 0.07 dB under it.
     * @param {Float32Array} audioData - Full recording PCM data.
     * @returns {number|null} HNR in dB; null when no frame is voiced.
     */
    calculateHarmonicToNoiseRatio(audioData) {
        const METHOD_NAME = 'calculateHarmonicToNoiseRatio';
        const dbs = this.harmonicityFrames(audioData);
        if (dbs.length === 0) {
            AppLogger.debug(MODULE_NAME, METHOD_NAME, 'No voiced frames for harmonic-to-noise ratio');
            return null;
        }
        let sum = 0;
        for (const d of dbs) sum += d;
        const hnrDb = sum / dbs.length;
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Harmonic-to-noise ratio: ${hnrDb.toFixed(1)} dB (mean of ${dbs.length} frames' dB, Praat ac)`);
        return hnrDb;
    }

    /**
     * EACH VOICED FRAME'S HNR IN dB, Praat's "To Harmonicity (ac)" at our pitch floor (HARMONICITY): frames of
     * PERIODS_PER_WINDOW / PITCH.MIN_FREQ (75 ms), one every 10 ms, centred in the buffer. Each frame has its mean
     * removed and is Hann-tapered; its autocorrelation is divided by the window's own (Boersma 1993), and its strength
     * is the highest local maximum of that r at a lag from 2 samples to one period of PITCH.MIN_FREQ, refined by a
     * parabola (a refined peak over 1 is read as 1/r, Praat's rule). The frame is unvoiced when Praat's unvoiced
     * strength, 2 − (its local peak / the clip's peak) / SILENCE_THRESHOLD, is at least that; a voiced frame reads
     * 10·log10(r / (1 − r)). These are the units daily pooling averages. Cached per buffer.
     * @param {Float32Array} audioData
     * @returns {number[]} dB per voiced frame, in time order.
     */
    harmonicityFrames(audioData) {
        const cached = this._harmonicityCache.get(audioData);
        if (cached) return cached;
        const sr = this.sampleRate, x = audioData;
        const L = Math.round(HARMONICITY.PERIODS_PER_WINDOW / PITCH.MIN_FREQ * sr), step = Math.round(HARMONICITY.STEP_SECONDS * sr);
        const minLag = 2, maxLag = Math.ceil(sr / PITCH.MIN_FREQ), half = Math.round(0.5 * sr / PITCH.MIN_FREQ);
        const out = [];
        const n = x.length >= L ? Math.floor((x.length - L) / step) + 1 : 0;
        if (n > 0) {
            const { w, rw } = this._praatHann(L, maxLag + 1);
            let gm = 0;
            for (let i = 0; i < x.length; i++) gm += x[i];
            gm /= x.length;
            let globalPeak = 0;
            for (let i = 0; i < x.length; i++) globalPeak = Math.max(globalPeak, Math.abs(x[i] - gm));
            const off = Math.floor((x.length - L - (n - 1) * step) / 2);
            const a = new Float64Array(L), ac = new Float64Array(maxLag + 2);
            for (let k = 0; k < n; k++) {
                const s = off + k * step;
                let m = 0;
                for (let i = 0; i < L; i++) m += x[s + i];
                m /= L;
                const c = s + (L >> 1);
                let localPeak = 0;
                for (let i = Math.max(s, c - half); i < Math.min(s + L, c + half); i++) localPeak = Math.max(localPeak, Math.abs(x[i] - m));
                // Praat's silence rule first: at 1 or more no r can beat it (r ≤ 1), so the frame is unvoiced unread
                const unvoiced = Math.max(0, 2 - (globalPeak > 0 ? localPeak / globalPeak : 0) / HARMONICITY.SILENCE_THRESHOLD);
                if (unvoiced >= 1) continue;
                for (let i = 0; i < L; i++) a[i] = (x[s + i] - m) * w[i];
                autocorrelationFft(a, L, maxLag + 1, ac);
                if (!(ac[0] > 0)) continue;
                let best = 0;
                for (let t = minLag; t <= maxLag; t++) {
                    const r0 = ac[t - 1] / ac[0] / rw[t - 1], r1 = ac[t] / ac[0] / rw[t], r2 = ac[t + 1] / ac[0] / rw[t + 1];
                    if (!(r1 > 0 && r1 > r0 && r1 >= r2)) continue;
                    const den = r0 - 2 * r1 + r2;
                    const d = den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (r0 - r2) / den)) : 0;
                    let peak = r1 - 0.25 * (r0 - r2) * d;
                    if (peak > 1) peak = 1 / peak;
                    if (peak > best) best = peak;
                }
                if (!(best > unvoiced)) continue;
                const e = HARMONICITY.R_EPSILON;
                out.push(best <= e ? -150 : best > 1 - e ? 150 : 10 * Math.log10(best / (1 - best)));
            }
        }
        this._harmonicityCache.set(audioData, out);
        return out;
    }

    /** Praat's Hann window for L samples, 0.5 − 0.5·cos(2π(i+1)/(L+1)), and its normalised autocorrelation to `lags` (cached per L). @private */
    _praatHann(L, lags) {
        if (!this._praatHannCache) this._praatHannCache = new Map();
        const key = `${L}:${lags}`;
        let v = this._praatHannCache.get(key);
        if (v) return v;
        const w = new Float64Array(L);
        for (let i = 0; i < L; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 1) / (L + 1));
        const rw = new Float64Array(lags + 1);
        for (let t = 0; t <= lags; t++) { let s = 0; for (let i = 0; i + t < L; i++) s += w[i] * w[i + t]; rw[t] = s; }
        for (let t = lags; t >= 0; t--) rw[t] /= rw[0];
        v = { w, rw };
        this._praatHannCache.set(key, v);
        return v;
    }

    /**
     * CYCLE PEAK MARKS on the pitch tracker's voiced frames — where local shimmer reads its amplitudes (2026-12-05).
     * Each voiced run starts at the highest sample of its first period; every next mark is the highest sample from 0.75
     * to 1.25 of the local period (the covering frame's F0) after the last, refined by a parabola. Praat's point process
     * places its points on such peaks, and shimmer read at these marks agrees with Praat's better than at periodMarks
     * (3,911 clips over our floors, 2026-12-05: a median 4.7 % off Praat's local shimmer here, 6.3 % at periodMarks;
     * over the shimmer floor 3.6 % and 5.5 %). Jitter does not use them: peak picking hops between near-equal peaks of a
     * cycle and read jitter a median 216 % off Praat's on the same clips, periodMarks 11.9 %.
     * @param {Float32Array} audioData
     * @returns {Array<Array<{pos: number}>>} each voiced run's marks, in samples.
     */
    peakMarks(audioData) {
        const runs = [];
        let run = [];
        for (const f of this.voicedFrames(audioData)) {
            if (run.length && f.start - run[run.length - 1].start !== PITCH_HOP_SAMPLES) { runs.push(run); run = []; }
            run.push(f);
        }
        if (run.length) runs.push(run);
        const out = [];
        for (const r of runs) {
            const a = r[0].start, b = r[r.length - 1].start + PITCH_FRAME_SAMPLES;
            const periodAt = (pos) => this.sampleRate / r[Math.max(0, Math.min(r.length - 1, Math.round((pos - a - PITCH_FRAME_SAMPLES / 2) / PITCH_HOP_SAMPLES)))].pitch;
            let p = a, top = -Infinity;
            for (let i = a; i < a + Math.round(periodAt(a)) && i < b; i++) if (audioData[i] > top) { top = audioData[i]; p = i; }
            const marks = [];
            for (;;) {
                const T = periodAt(p), lo = Math.ceil(p + PERIOD_SEARCH.from * T), hi = Math.floor(p + PERIOD_SEARCH.to * T);
                if (hi + 1 >= b) break;
                let q = lo;
                for (let i = lo; i <= hi; i++) if (audioData[i] > audioData[q]) q = i;
                const y0 = audioData[q - 1], y1 = audioData[q], y2 = audioData[q + 1], den = y0 - 2 * y1 + y2;
                marks.push({ pos: p });
                p = q + (den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)) : 0);
            }
            marks.push({ pos: p });
            out.push(marks);
        }
        return out;
    }

    /**
     * GLOTTAL PERIOD MARKS on the pitch tracker's voiced frames — what local jitter is measured on.
     * Consecutive voiced frames (one hop apart) are one voiced run. Each run's first mark is the largest |sample| in
     * its first period (Praat starts its point process at an extremum too); every next mark is placed by WAVEFORM
     * MATCHING (Praat's cross-correlation method): the lag between PERIOD_SEARCH.from and .to of the local period (the
     * covering frame's F0) whose cycle best matches the cycle just ended, refined to a sub-sample lag by a parabola
     * through the correlation peak. Where that best match is under PERIOD_MATCH_MIN the run of marks ends and a new
     * one starts after the unmatched cycle, so no period is read across an onset or a creak.
     *
     * Matching whole cycles, not picking each cycle's highest sample: on his dev1 takes peak-picking hopped between two
     * near-equal peaks of a cycle and read jitter 0.055-0.10; matching read 0.017-0.051 (2026-11-06). On 300 clips
     * over our floors (2026-12-05), peak picking under Praat's rules read a median 207 % off Praat's jitter; these
     * marks read 11.5 %. On all 9,393 comparison clips (r326-a, 2026-12-09) they read 15.07 % before the sub-cycle run
     * share and 12.11 % with it (9.51 % over the jitter floor); mean F0, HNR and shimmer are unchanged.
     * @param {Float32Array} audioData - Full recording PCM data.
     * @returns {Array<Array<{pos: number}>>} each run of marks: the cycle boundaries, in samples.
     */
    periodMarks(audioData) {
        const frames = this.voicedFrames(audioData);
        const runs = [];
        let run = [];
        for (const f of frames) {
            if (run.length && f.start - run[run.length - 1].start !== PITCH_HOP_SAMPLES) { runs.push(run); run = []; }
            run.push(f);
        }
        if (run.length) runs.push(run);

        const marked = [];
        for (const r of runs) {
            const a = r[0].start, b = r[r.length - 1].start + PITCH_FRAME_SAMPLES;
            const periodAt = (pos) => {
                const k = Math.max(0, Math.min(r.length - 1, Math.round((pos - a - PITCH_FRAME_SAMPLES / 2) / PITCH_HOP_SAMPLES)));
                return this.sampleRate / r[k].pitch;
            };
            const T0 = Math.round(periodAt(a));
            let first = a, top = -1;
            for (let i = a; i < a + T0 && i < b; i++) if (Math.abs(audioData[i]) > top) { top = Math.abs(audioData[i]); first = i; }
            // One walk over the run. takeSubcycle: each cycle whose sub-cycle qualifies ends at the sub-cycle.
            // Either way the walk counts its cycles and those whose sub-cycle qualifies.
            const walk = (takeSubcycle) => {
                const out = [];
                let p = first, marks = [{ pos: p }], cycles = 0, calls = 0;
                for (;;) {
                    const T = periodAt(p), L = Math.round(T);
                    const lo = Math.ceil(PERIOD_SEARCH.from * T), hi = Math.floor(PERIOD_SEARCH.to * T);
                    const ip = Math.floor(p);
                    if (ip + hi + L >= b) break;
                    const corr = (lag, len = L) => {
                        let c = 0, e1 = 0, e2 = 0;
                        for (let i = 0; i < len; i++) { const u = audioData[ip + i], v = audioData[ip + lag + i]; c += u * v; e1 += u * u; e2 += v * v; }
                        return e1 > 0 && e2 > 0 ? c / Math.sqrt(e1 * e2) : 0;
                    };
                    const cs = [];
                    let best = lo;
                    for (let lag = lo; lag <= hi; lag++) { cs.push(corr(lag)); if (cs[cs.length - 1] > cs[best - lo]) best = lag; }
                    const k = best - lo, y0 = cs[k - 1] ?? cs[k], y1 = cs[k], y2 = cs[k + 1] ?? cs[k], den = y0 - 2 * y1 + y2;
                    let P = best + (den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)) : 0);
                    // A SUB-CYCLE near P/2 QUALIFIES when it matches the next one within SUBCYCLE_MATCH of the whole
                    // match and its two halves carry like energy (within AMPLITUDE_FACTOR², Praat's amplitude factor:
                    // a glottal pulse's ringing and its decayed tail match in shape once normalised, and are not two
                    // cycles).
                    cycles++;
                    const lo2 = Math.max(Math.ceil(this.sampleRate / PITCH.MAX_FREQ), Math.ceil(0.4 * P)), hi2 = Math.floor(0.6 * P);
                    if (lo2 <= hi2) {
                        const cs2 = [];
                        let best2 = lo2;
                        for (let lag = lo2; lag <= hi2; lag++) { cs2.push(corr(lag, lag)); if (cs2[cs2.length - 1] > cs2[best2 - lo2]) best2 = lag; }
                        const k2 = best2 - lo2, z0 = cs2[k2 - 1] ?? cs2[k2], z1 = cs2[k2], z2 = cs2[k2 + 1] ?? cs2[k2], den2 = z0 - 2 * z1 + z2;
                        let h1 = 0, h2 = 0;
                        for (let i = 0; i < best2; i++) { h1 += audioData[ip + i] ** 2; h2 += audioData[ip + best2 + i] ** 2; }
                        const alike = h1 > 0 && h2 > 0 && Math.max(h1, h2) / Math.min(h1, h2) <= AMPLITUDE_FACTOR ** 2;
                        if (alike && z1 >= SUBCYCLE_MATCH * y1) {
                            calls++;
                            if (takeSubcycle) P = best2 + (den2 < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (z0 - z2) / den2)) : 0);
                        }
                    }
                    p += P;
                    if (y1 < PERIOD_MATCH_MIN) {
                        if (marks.length > 1) out.push(marks);
                        marks = [];
                    }
                    marks.push({ pos: p });
                }
                if (marks.length > 1) out.push(marks);
                return { out, cycles, calls };
            };
            // THE CYCLE, NOT TWO OF THEM, AND NOT HALF OF ONE (r326-a, 2026-12-09). A voice whose periods alternate
            // (T·1.01, T·0.99, ...) is periodic at 2T, and the tracker may read 2T (corrected r(2T) = 1 beats r(T) ≈
            // 0.93-0.98, which Praat's octave cost does not overturn): there every cycle's sub-cycle qualifies, and the
            // run is marked at its sub-cycles. A voice with two comparable peaks in a cycle qualifies on some cycles
            // only, and marking those at the sub-cycle put a mark halfway through the cycle (Ed's voice-lab take
            // 2026-12-09: 364 of 1350 periods at half the track's period, jitter 0.036 against Praat's 0.029). So the
            // run is marked at its whole matched cycles unless at least SUBCYCLE_RUN_SHARE of them qualify.
            const whole = walk(false);
            marked.push(...(whole.cycles && whole.calls >= SUBCYCLE_RUN_SHARE * whole.cycles ? walk(true).out : whole.out));
        }
        return marked;
    }

    /**
     * LOCAL JITTER, the standard definition: the mean absolute difference between consecutive glottal periods divided
     * by the mean period — period by period on periodMarks, by Praat's "Get jitter (local)" rules (Ed's ruling,
     * 2026-12-05; go-forward only, cut over at VoiceAnalyticsService.JITTER_PRAAT_SINCE): a pair of consecutive periods
     * counts when both lie inside PITCH.MIN_FREQ..MAX_FREQ and within PERIOD_FACTOR of each other; the mean period is
     * over the periods Praat calls periods (in range, and within PERIOD_FACTOR of each neighbour, a run's edge being a
     * neighbour that fails). Pairs never span two runs of marks.
     *
     * It replaced (2026-11-06) the period-to-period difference of whole 30 ms WINDOWS' integer-lag pitch estimates on
     * a 7.5 ms hop, unvoiced windows included — the variation of the pitch contour and its quantization, not of the
     * glottal cycle (the real clip read 0.167; a healthy voice reads under ~0.01).
     * @param {Float32Array} audioData - Full recording PCM data.
     * @param {Array} [marks] - periodMarks(audioData), when the caller has them.
     * @returns {number|null} jitter as a fraction (0.01 = 1 %); null under three periods.
     */
    calculateJitter(audioData, marks = this.periodMarks(audioData)) {
        const METHOD_NAME = 'calculateJitter';
        const u = this.periodPairs(marks);
        const periods = u.periods.length, pairs = u.diffs.length;
        let periodSum = 0, diffSum = 0;
        for (const P of u.periods) periodSum += P;
        for (const d of u.diffs) diffSum += d;
        if (periods < 3 || pairs < 1) {
            AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Not enough glottal periods for jitter calculation');
            return null;
        }
        const jitter = (diffSum / pairs) / (periodSum / periods);
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Jitter (local): ${jitter.toFixed(4)} (${periods} periods, ${pairs} pairs)`);
        return jitter;
    }

    /**
     * The glottal periods (samples) calculateJitter averages and the |difference| of each consecutive pair it counts —
     * the units daily pooling reads. Pairs lie inside one run of marks, so a pair never spans two runs (or two answers).
     * @param {Array} marks - periodMarks(...)
     * @returns {{periods: number[], diffs: number[]}}
     */
    periodPairs(marks) {
        const minP = this.sampleRate / PITCH.MAX_FREQ, maxP = this.sampleRate / PITCH.MIN_FREQ;
        const inRange = (P) => P >= minP && P <= maxP;
        const close = (p, q) => Math.max(p, q) / Math.min(p, q) <= PERIOD_FACTOR;
        const periods = [], diffs = [];
        for (const run of marks) {
            const P = [];
            for (let k = 1; k < run.length; k++) P.push(run[k].pos - run[k - 1].pos);
            for (let k = 0; k < P.length; k++) {
                if (inRange(P[k]) && k > 0 && k < P.length - 1 && close(P[k - 1], P[k]) && close(P[k + 1], P[k])) periods.push(P[k]);
                if (k > 0 && inRange(P[k - 1]) && inRange(P[k]) && close(P[k - 1], P[k])) diffs.push(Math.abs(P[k] - P[k - 1]));
            }
        }
        return { periods, diffs };
    }

    /**
     * The amplitudes calculateShimmer averages and the |difference| of each consecutive pair it counts — the units
     * daily pooling reads; pairs never span two runs of marks. Praat's AmplitudeTier from a point process: a mark gets
     * an amplitude when the periods on both sides are inside PITCH.MIN_FREQ..MAX_FREQ and within PERIOD_FACTOR of each
     * other; the amplitude is the Hann-weighted RMS from AMPLITUDE_HALF_SPAN of the period before to AMPLITUDE_HALF_SPAN
     * of the period after. Consecutive amplitudes pair within AMPLITUDE_FACTOR.
     * @param {Float32Array} audioData - The buffer the marks were placed on.
     * @param {Array} marks - peakMarks(audioData)
     * @returns {{amps: number[], diffs: number[]}}
     */
    amplitudePairs(audioData, marks) {
        const minP = this.sampleRate / PITCH.MAX_FREQ, maxP = this.sampleRate / PITCH.MIN_FREQ;
        const inRange = (P) => P >= minP && P <= maxP;
        const amps = [], diffs = [];
        for (const run of marks) {
            let prev = null;
            for (let i = 1; i < run.length - 1; i++) {
                const t = run[i].pos, p1 = t - run[i - 1].pos, p2 = run[i + 1].pos - t;
                if (!(inRange(p1) && inRange(p2) && Math.max(p1, p2) / Math.min(p1, p2) <= PERIOD_FACTOR)) { prev = null; continue; }
                const a0 = t - AMPLITUDE_HALF_SPAN * p1, b0 = t + AMPLITUDE_HALF_SPAN * p2;
                let s = 0, ws = 0;
                for (let j = Math.max(0, Math.ceil(a0)); j <= Math.min(audioData.length - 1, Math.floor(b0)); j++) {
                    const ph = j < t ? (j - a0) / (t - a0) : (b0 - j) / (b0 - t);
                    const w = 0.5 - 0.5 * Math.cos(Math.PI * ph);
                    s += w * audioData[j] * audioData[j]; ws += w;
                }
                const amp = ws > 0 ? Math.sqrt(s / ws) : 0;
                if (!(amp > 0)) { prev = null; continue; }
                amps.push(amp);
                if (prev !== null && Math.max(amp, prev) / Math.min(amp, prev) <= AMPLITUDE_FACTOR) diffs.push(Math.abs(amp - prev));
                prev = amp;
            }
        }
        return { amps, diffs };
    }

    /**
     * LOCAL SHIMMER, the standard definition: the mean absolute difference between consecutive amplitudes divided by
     * the mean amplitude, by Praat's "Get shimmer (local)" rules (Ed's ruling, 2026-12-05; go-forward only, cut over at
     * VoiceAnalyticsService.SHIMMER_PRAAT_SINCE): amplitudes as amplitudePairs reads them, a pair counting only within
     * AMPLITUDE_FACTOR of each other, never across two runs of marks, read at peakMarks. A ratio of amplitudes, so the
     * mic's gain cancels. It replaced each cc cycle's peak |sample| with the pairs unguarded by the periods (3,911 clips
     * over our floors, 2026-12-05: a median 5.2 % off Praat's shimmer then, 3.6 % now).
     *
     * It replaced (2026-11-06) the difference of consecutive 10 ms RMS windows over the whole region, silence and
     * syllable envelopes included — the loudness contour, not the cycle (the real clip read 0.55).
     * @param {Float32Array} audioData - Full recording PCM data.
     * @param {Array} [marks] - peakMarks(audioData), when the caller has them.
     * @returns {number|null} shimmer as a fraction (0.04 = 4 %); null under three amplitudes.
     */
    calculateShimmer(audioData, marks = this.peakMarks(audioData)) {
        const METHOD_NAME = 'calculateShimmer';
        const u = this.amplitudePairs(audioData, marks);
        const peaks = u.amps.length, pairs = u.diffs.length;
        let ampSum = 0, diffSum = 0;
        for (const a of u.amps) ampSum += a;
        for (const d of u.diffs) diffSum += d;
        if (peaks < 3 || pairs < 1) {
            AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Not enough glottal peaks for shimmer calculation');
            return null;
        }
        const shimmer = (diffSum / pairs) / (ampSum / peaks);
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Shimmer (local): ${shimmer.toFixed(4)} (${peaks} peaks, ${pairs} pairs)`);
        return shimmer;
    }

    // ==================================================
    // VOLUME METRICS (Amplitude & Dynamic Range Analysis)
    // ==================================================
    
    /**
     * Volume: the ACTIVE 20 ms windows (activeSpeechLevel, ITU-T P.56 style), each window's level in plain dBFS (0 =
     * full scale; a full-scale sine is −3). mean_db is the active speech level; p5_db and p95_db the 5th and 95th
     * percentiles of the active windows' levels (dBFS); std_dev and p5_p95_range_db spreads between levels, in dB.
     * @returns {{mean_db: number|null, std_dev: number|null, p5_db: number|null, p95_db: number|null,
     *   p5_p95_range_db: number|null, sample_count: number}} all null (nothing stored) when under three windows are active.
     */
    calculateVolumeMetrics(audioData) {
        const METHOD_NAME = 'calculateVolumeMetrics';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Calculating volume metrics for ${audioData.length} samples`);
        
        const windowSize = Math.floor(this.sampleRate * 0.02);

        // The whole buffer (Ed's ruling, 2026-11-06): it read at most 2 s from the loudest 20 ms window, so a long
        // answer never gained volume windows past 2 s. measurePcm hands this the speech span.
        const speechData = audioData;

        // THE ACTIVE WINDOWS, P.56 style (Ed's ruling, 2026-11-06): the windows over the activity threshold that
        // activeSpeechLevel finds by scanning up from the quietest. They were the windows within DEPTH_DB.VOICED of the
        // single loudest one, so one loud moment moved which windows counted and so the mean — halves of one answer
        // read -9.1 against -19.9 dBFS at the top.
        const { powers, asl, dbValues } = this.activeWindowLevels(speechData, windowSize);

        // No reading is null, never 0: 0 dBFS is full scale, a real (and the loudest) level.
        const noReading = { mean_db: null, std_dev: null, p5_db: null, p95_db: null, p5_p95_range_db: null, sample_count: 0 };
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Volume: ${powers.length} windows, ${dbValues.length} active (threshold ${asl ? (10 * Math.log10(asl.thresholdPower)).toFixed(1) : '-'} dBFS)`);
        if (dbValues.length < 3) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'Not enough energy data for volume metrics analysis');
            return noReading;
        }

        // mean: the active speech level, the active windows' mean POWER in dBFS (a full-scale sine reads -3). The
        // spread and the percentiles are over the active windows' levels in dB.
        const meanDb = 10 * Math.log10(asl.levelPower);
        const meanOfDb = dbValues.reduce((sum, val) => sum + val, 0) / dbValues.length;
        const volumeStdDev = Math.sqrt(dbValues.reduce((sum, val) => sum + Math.pow(val - meanOfDb, 2), 0) / dbValues.length);
        const p5 = percentile(dbValues, 5), p95 = percentile(dbValues, 95);

        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Volume: active level ${meanDb.toFixed(1)} dBFS, P5-P95 ${p5.toFixed(1)} to ${p95.toFixed(1)} dBFS, StdDev ${volumeStdDev.toFixed(1)} dB`);

        return {
            mean_db: Number(meanDb.toFixed(1)),
            std_dev: Number(volumeStdDev.toFixed(1)),
            p5_db: Number(p5.toFixed(1)),
            p95_db: Number(p95.toFixed(1)),
            p5_p95_range_db: Number((p95 - p5).toFixed(1)),
            sample_count: dbValues.length
        };
    }

    /**
     * The 20 ms windows' mean powers, their active speech level (activeSpeechLevel) and the active windows' levels in
     * dBFS — what calculateVolumeMetrics reads, and the units daily pooling reads.
     * @returns {{powers: number[], asl: object|null, dbValues: number[]}}
     */
    activeWindowLevels(audioData, windowSize = Math.floor(this.sampleRate * 0.02)) {
        const powers = [];
        for (let i = 0; i < audioData.length - windowSize; i += windowSize) powers.push(meanPower(audioData, i, i + windowSize));
        const asl = activeSpeechLevel(powers);
        const dbValues = asl ? powers.filter((p, i) => asl.active[i]).map((p) => 10 * Math.log10(p)) : [];
        return { powers, asl, dbValues };
    }

    /**
     * Calculate a single representative volume level in dB for the recording.
     *
     * Identifies the highest-energy 20 ms window, then computes the RMS level over
     * an 8 000-sample analysis window centred on that region.  The RMS is converted
     * to dB with a +96 dB offset so that typical speech falls in the audible 40–80 dB
     * range.  Result is clamped to [0, 100].
     *
     * For per-window volume statistics (min, max, std-dev) use `calculateVolumeMetrics()`.
     *
     * @param {Float32Array} audioData - Full recording PCM data.
     * @returns {number} Volume in dB, clamped to [0, 100].  Returns 0 for silent input.
     */
    calculateVolume(audioData) {
        const METHOD_NAME = 'calculateVolume';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Calculating volume for ${audioData.length} samples`);
        
        if (audioData.length === 0) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'No audio data for volume calculation');
            return 0;
        }
        
        // Find highest energy section
        const windowSize = Math.floor(this.sampleRate * 0.02);
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Using window size: ${windowSize} samples`);
        
        let maxEnergy = 0;
        let bestStartIndex = 0;
        let energyCount = 0;
        
        for (let i = 0; i < audioData.length - windowSize; i += windowSize) {
            let energy = 0;
            for (let j = i; j < i + windowSize && j < audioData.length; j++) {
                energy += audioData[j] * audioData[j];
            }
            energyCount++;
            if (energy > maxEnergy) {
                maxEnergy = energy;
                bestStartIndex = i;
            }
        }
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Analyzed ${energyCount} energy windows, max energy: ${maxEnergy.toFixed(6)} at index ${bestStartIndex}`);
        
        // Analyze larger window around speech
        const analysisWindowSize = Math.min(8000, audioData.length - bestStartIndex);
        const speechData = audioData.slice(bestStartIndex, bestStartIndex + analysisWindowSize);
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Analysis window size: ${analysisWindowSize} samples`);
        
        let sum = 0;
        for (let i = 0; i < speechData.length; i++) {
            sum += speechData[i] * speechData[i];
        }
        const rms = Math.sqrt(sum / speechData.length);
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `RMS in speech window: ${rms.toFixed(6)}`);
        
        if (rms > 0) {
            const db = 20 * Math.log10(rms) + 96;
            AppLogger.debug(MODULE_NAME, METHOD_NAME, `Volume calculated: ${db.toFixed(1)} dB`);
            return Math.max(0, Math.min(100, Math.round(db)));
        }
        
        AppLogger.warn(MODULE_NAME, METHOD_NAME, 'RMS is zero - no volume detected');
        return 0;
    }

    // ==================================================
    // DERIVED METRICS (Composite Analysis)
    // ==================================================
    
    /**
     * Compute a composite vocal expressiveness score on a 0–10 scale.
     *
     * Combines three sub-metrics with the following weighting:
     *   - 50% pitch variation    — the semitone spread (pitch.variation_st) as the share of F0 it spans above the
     *                              median, 2^(st/12) − 1 (inflectionScoreOf; most perceptually salient).
     *   - 30% voice quality      — harmonic share of the power, from the HNR (dB) of `calculateVoiceQualityMetrics()`.
     *   - 20% volume variation   — dB spread over the mean level above the 16-bit floor (dBFS + 96).
     *
     * Scores < 1.5 suggest monotone or fatigue-related speech; scores ≥ 7 indicate
     * highly animated delivery.  Returns 5.0 (neutral) for empty input.
     *
     * @param {Float32Array} audioData - Full recording PCM data.
     * @returns {number} Inflection score in [0, 10], rounded to one decimal place.
     */
    calculateInflection(audioData) {
        const METHOD_NAME = 'calculateInflection';
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Calculating inflection for ${audioData.length} samples`);
        
        if (audioData.length === 0) {
            AppLogger.warn(MODULE_NAME, METHOD_NAME, 'No audio data for inflection calculation');
            return null;
        }
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Calculating inflection components...');
        
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Calculating pitch metrics...');
        const pitchMetrics = this.calculatePitchMetrics(audioData);
        // Every term needs its own reading: a missing one is not a 0 (nothing is computed to fill a row, 2026-11-06).
        if (!(pitchMetrics.mean_hz > 0) || pitchMetrics.variation_st == null) return null;

        AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Calculating voice quality metrics...');
        const voiceQualityMetrics = this.calculateVoiceQualityMetrics(audioData);
        // The tone term is the harmonic SHARE of the power, 0-1, x10 — what the old ratio claimed to be. HNR (dB)
        // gives it back exactly: share = 1 / (1 + 10^(−HNR/10)).
        const hnrDb = voiceQualityMetrics.harmonic_to_noise;
        if (hnrDb === null) return null;

        AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Calculating volume metrics...');
        const volumeMetrics = this.calculateVolumeMetrics(audioData);
        // The volume CV is taken against the level above the 16-bit floor, as it always was (INFLECTION_VOLUME_FLOOR_DB).
        if (volumeMetrics.mean_db === null) return null;
        const result = inflectionScoreOf({ variationSt: pitchMetrics.variation_st, hnrDb, volumeMeanDb: volumeMetrics.mean_db, volumeStdDb: volumeMetrics.std_dev });
        AppLogger.debug(MODULE_NAME, METHOD_NAME, 'Weighting: Pitch 50% (most noticeable), Tone 30% (richness), Volume 20% (emphasis)');
        AppLogger.debug(MODULE_NAME, METHOD_NAME, `Inflection calculated: ${result}/10`);
        return result;
    }

    // ==================================================
    // UTILITY METHODS (Shared Analysis Functions)
    // ==================================================

    /**
     * Compute the Root Mean Square energy of a magnitude or PCM array.
     *
     * Shared utility used by virtually every method in this class — cadence pause
     * detection, SNR estimation, volume metrics, jitter/shimmer calculation, and
     * the VAD energy comparisons inside `calculatePitchMetrics()`.
     *
     * @param {Float32Array|number[]} audioData - PCM samples or magnitude values.
     * @returns {number} RMS value ≥ 0.  Returns 0 for an empty array.
     */
    calculateRMSEnergy(audioData) {
        if (audioData.length === 0) return 0;
        
        let sum = 0;
        for (let i = 0; i < audioData.length; i++) {
            sum += audioData[i] * audioData[i];
        }
        return Math.sqrt(sum / audioData.length);
    }

    /**
     * Compute the spectral centroid (centre of mass) of a magnitude spectrum.
     *
     * The centroid represents the "brightness" of the sound — higher values indicate
     * more high-frequency energy.  Typical conversational speech centroids fall in
     * the 1 000–3 000 Hz range.  Used by `calculateSpectralClaritySimple()` and
     * `calculateAverageSpectralCentroid()`.
     *
     * @param {number[]} spectrum - Magnitude spectrum array from `calculateSpectrum()`,
     *                              where index `i` maps to frequency
     *                              `i * sampleRate / (2 * spectrum.length)` Hz.
     * @returns {number} Centroid frequency in Hz.  Returns 0 for a zero-magnitude spectrum.
     */
    calculateSpectralCentroid(spectrum) {
        let weightedSum = 0;
        let magnitudeSum = 0;
        
        for (let i = 0; i < spectrum.length; i++) {
            const frequency = i * this.sampleRate / (2 * spectrum.length);
            weightedSum += frequency * spectrum[i];
            magnitudeSum += spectrum[i];
        }
        
        return magnitudeSum > 0 ? weightedSum / magnitudeSum : 0;
    }
    
    /**
     * Find the spectral rolloff frequency — the frequency below which 85% of the
     * total spectral energy is contained.
     *
     * A useful proxy for the upper bandwidth of speech.  Clearer, higher-quality
     * recordings tend to have a higher rolloff.  Used by `calculateSpectralClaritySimple()`.
     *
     * @param {number[]} spectrum - Magnitude spectrum array from `calculateSpectrum()`.
     * @returns {number} Rolloff frequency in Hz.  Returns `sampleRate / 2` (Nyquist)
     *                   if the threshold is never reached.
     */
    calculateSpectralRolloff(spectrum) {
        const totalEnergy = spectrum.reduce((sum, mag) => sum + mag * mag, 0);
        const threshold = totalEnergy * 0.85;
        
        let cumulativeEnergy = 0;
        for (let i = 0; i < spectrum.length; i++) {
            cumulativeEnergy += spectrum[i] * spectrum[i];
            if (cumulativeEnergy >= threshold) {
                return i * this.sampleRate / (2 * spectrum.length);
            }
        }
        
        return this.sampleRate / 2;
    }
    
    /**
     * Compute the magnitude spectrum of an audio window via a naive DFT.
     *
     * Returns an array of length `audioWindow.length / 2` where each element is the
     * magnitude `√(real² + imag²)` at the corresponding frequency bin.  Bin `k` maps
     * to `k * sampleRate / audioWindow.length` Hz.
     *
     * Note: This is an O(n²) DFT, not an FFT.  It is intentionally kept simple for
     * portability and correctness at the window sizes used here (≤ 1 024 samples).
     * Do not call on large buffers.
     *
     * @param {Float32Array|number[]} audioWindow - PCM samples for one analysis window.
     *                                              Length should be a power of two for
     *                                              consistent bin spacing.
     * @returns {number[]} Magnitude spectrum of length `audioWindow.length / 2`.
     */
    calculateSpectrum(audioWindow) {
        // A power-of-two window (every caller's 1024) takes the FFT: the same bins as the DFT below, in O(n log n) — the
        // centroid now reads every window of the speech span, ~1 400 windows for 45 s (Ed's ruling, 2026-11-06).
        const L = audioWindow.length;
        if (L >= 2 && (L & (L - 1)) === 0) return magnitudeSpectrumFft(audioWindow);
        const spectrum = new Array(audioWindow.length / 2).fill(0);
        
        for (let k = 0; k < spectrum.length; k++) {
            let real = 0, imag = 0;
            
            for (let n = 0; n < audioWindow.length; n++) {
                const angle = -2 * Math.PI * k * n / audioWindow.length;
                real += audioWindow[n] * Math.cos(angle);
                imag += audioWindow[n] * Math.sin(angle);
            }
            
            spectrum[k] = Math.sqrt(real * real + imag * imag);
        }
        
        return spectrum;
    }
}