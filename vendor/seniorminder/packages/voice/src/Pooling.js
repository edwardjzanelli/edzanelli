// ==================================================
// 📄 src/voice/Pooling.js
// ==================================================
//
// ══ A DAY'S ANSWERS, POOLED (Ed's ruling, 2026-11-08) ═════════════════════════════════════════════════════════════
//
// One check-in answer is too short for several metrics (ReliabilityFloors: HNR needs 527 voiced frames, the
// p95 pitch 701 voiced frames, the rate variability more 1 s windows than any answer has); a day of his answers is not.
// Each answer's measurement (measurePcm with `units: true`) also emits its UNITS — the frames, windows, periods and
// pauses its own per-answer metrics are computed from — and measurePooled computes the same metrics from the units of
// a day's answers, judged on the pooled evidence by applyReliabilityFloors with POOLED_FLOORS.
//
// THE RULE THE UNITS OBEY: NO UNIT SPANS TWO ANSWERS, AND THE GAP BETWEEN ANSWERS IS NEVER A PAUSE. Every unit is
// made inside one answer: a period pair inside one voiced run of it, a pause inside its speech span, a rate window
// inside one of its stretches, a word group inside it. The units that are read against a reference are read against
// THAT ANSWER's own: pitch variation is each voiced frame's semitones from the answer's own median F0, volume
// variation each active window's dB from the answer's own active level — so a day's answers at different pitches or
// mic distances do not read as variation. The levels (pitch mean / p5 / p95, volume mean / p5 / p95) pool the raw
// values. Per-answer metrics are unchanged; pooling reads units, never audio.
//
// WHAT POOLS is the caller's decision, not this module's: the nightly job (NightlyVoicePool.answersOfDay) pools every
// accepted flow answer of the day (VoiceMeasurementGate: a flow turn, his turn, accepted as the answer), whatever its
// voiceprint verdict, which is logged only (Ed's ruling, 2026-11-08). Ambient audio and ad hoc captures never enter
// (the ambient-audio ruling, 2026-09-13). The day is the senior's LOCAL calendar day (his IANA time zone), never UTC.
// Sentiment and words per minute are not pooled: wpm stays per answer.
//
// Pure: no state, no logger, no I/O.

import { percentile, inflectionScoreOf, PITCH_SPREAD_STATISTIC } from './MetricsCalculator.js';
import { applyReliabilityFloors, POOLED_FLOORS, POOLED_SPEECH, POOLED_METRIC_PATHS } from './ReliabilityFloors.js';

/**
 * The version of the units' shape: a pool refuses units of another version (they would not mean the same). 2
 * (2026-12-05): HNR units are Praat's per-frame dB (hnr.db), shimmer's amplitudes Praat's windowed RMS at peakMarks.
 */
export const UNITS_VERSION = 2;

/**
 * SYLLABLES OF ONE WRITTEN WORD, from its spelling: vowel groups (y a vowel except initial), less a silent final e
 * (not after a consonant + l: "-le" is sounded). On the 29 known-text clips (112 words) it reads 0.045 syllables per
 * word off (it reads evening 3, safety 3, pm 1). Pure.
 * @param {string} token
 * @returns {number}
 */
export function syllablesOfWord(token) {
    let w = String(token).toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return /[0-9]/.test(token) ? 1 : 0;
    w = w.replace(/^y/, '');
    let n = (w.match(/[aeiouy]+/g) || []).length;
    if (/[^aeiouy]le$/.test(w)) { /* -le: the e is sounded with the l */ }
    else if (/[^aeiouy]e$/.test(w) && n > 1) n -= 1;
    return Math.max(1, n);
}

/**
 * WORD-GROUP RATES (rate candidate B): the answer's timed words (Whisper word timestamps) split into runs where two
 * neighbours are more than 0.1 s apart or a pause (analyzePauses) lies between their centres; each run cut into groups
 * of three words (a last group of two counts, of one does not); a group's rate is its spelled syllables over the time
 * from its first word's start to its last word's end. Pure.
 * @param {Array<{text: string, start: number, end: number}>} words - clip seconds, in order.
 * @param {Array<[number, number]>} pauses - the answer's pauses, clip seconds.
 * @returns {number[]} syllables per second.
 */
export function wordGroupRates(words, pauses) {
    const runs = [];
    let run = [];
    for (let i = 0; i < words.length; i++) {
        if (run.length) {
            const p = words[i - 1], q = words[i], mp = (p.start + p.end) / 2, mq = (q.start + q.end) / 2;
            const paused = pauses.some(([a, b]) => (a + b) / 2 > mp && (a + b) / 2 < mq);
            if (q.start - p.end > 0.1 || paused) { runs.push(run); run = []; }
        }
        run.push(words[i]);
    }
    if (run.length) runs.push(run);
    const rates = [];
    for (const r of runs) {
        for (let k = 0; k < r.length; k += 3) {
            const g = r.slice(k, k + 3);
            if (g.length < 2) continue;
            const d = g[g.length - 1].end - g[0].start;
            if (!(d > 0)) continue;
            rates.push(g.reduce((s, w) => s + syllablesOfWord(w.text), 0) / d);
        }
    }
    return rates;
}

/**
 * THE UNITS OF ONE ANSWER, read through the same helpers its per-answer metrics are computed with (so they cannot
 * drift apart): measurePcm calls this when asked for `units`.
 * @param {import('./MetricsCalculator.js').MetricsCalculator} mc
 * @param {Float32Array} audioData - the answer's clip
 * @param {{found: boolean, speechStart: number, speechEnd: number, speechDuration: number}} span - speechSpanOf(audioData)
 * @param {Float32Array} speech - the speech-span buffer the pitch, volume and voice-quality metrics read
 * @param {{words?: number|null, wordTimings?: Array<{text: string, start: number, end: number}>|null}} [o]
 * @returns {object} the units (UNITS_VERSION)
 */
export function answerUnits(mc, audioData, span, speech, { words = null, wordTimings = null } = {}) {
    const sr = mc.sampleRate;
    const hasSpan = span.speechDuration > 0;
    // pauses: inside this answer's speech span only (cadence reads the span as calculateCadenceMetrics does)
    const pz = hasSpan ? mc.analyzePauses(audioData, span.speechStart, span.speechEnd) : null;
    const origin = hasSpan ? Math.floor(span.speechStart * sr) / sr : 0;
    // pitch: raw F0, and semitones from THIS answer's median
    const f0 = mc.voicedFrames(speech).map((f) => f.pitch);
    const median = f0.length ? percentile(f0, 50) : null;
    const st = f0.map((f) => 12 * Math.log2(f / median));
    // volume: the active windows in dBFS, and in dB from THIS answer's active level
    const { asl, dbValues } = mc.activeWindowLevels(speech);
    const levelDb = asl ? 10 * Math.log10(asl.levelPower) : null;
    // jitter / shimmer: period pairs and amplitude pairs inside this answer's voiced runs
    const marks = mc.periodMarks(speech);
    const jit = mc.periodPairs(marks), shim = mc.amplitudePairs(speech, mc.peakMarks(speech));
    // centroid: the voiced 1024-sample windows (calculateVoiceQualityMetrics reads none under 1024 samples)
    const centroid = speech.length >= 1024 ? mc.calculateAverageSpectralCentroid(speech, mc.voicedFrames(speech)).values : [];
    // rate: this answer's word groups (its timed words, never across its pauses); no timed words, no groups
    const pauseClip = pz ? pz.intervals.map(([a, b]) => [origin + a, origin + b]) : [];
    const wordGroups = Array.isArray(wordTimings) ? wordGroupRates(wordTimings, pauseClip) : null;
    // rate windows: the 1 s windows speech_rate_variability_windowed reads for this answer (speechRateWindows, the same
    // windows calculateCadenceMetrics reads), so the day can pool the windowed variability (r326-a, Ed's ruling
    // 2026-12-10: every voice metric reaches the caregiver daily)
    const rateWindows = hasSpan ? mc.speechRateWindows(audioData, span.speechStart, span.speechEnd) : [];
    return {
        version: UNITS_VERSION,
        spanSeconds: hasSpan ? span.speechEnd - span.speechStart : 0,
        words: Number.isFinite(words) ? words : null,
        pauses: pz ? pz.intervals.map(([a, b]) => b - a) : [],
        pitch: { f0, st },
        volume: { db: dbValues, rel: levelDb === null ? [] : dbValues.map((d) => d - levelDb) },
        hnr: { db: mc.harmonicityFrames(speech) },
        jitter: jit,
        shimmer: shim,
        glottalPeriods: marks.reduce((n, run) => n + Math.max(0, run.length - 1), 0),
        centroid,
        rate: { wordGroups, windows: rateWindows },
    };
}

const sum = (a) => { let s = 0; for (const v of a) s += v; return s; };
const cat = (list, f) => { const out = []; for (const u of list) { const v = f(u); if (v) for (const x of v) out.push(x); } return out; };
/**
 * THE POOLED RATE VARIABILITY, speech_rate_spread_words: half the p10-p90 range of the word groups' syllables per
 * second over their median. Two candidates were derived on pooled data (scripts/voice-pooled-floors.mjs, 2026-11-08)
 * and the one needing less speech kept: word groups (Whisper tiny.en word timestamps, spelled syllables) agreed between
 * halves from 46 groups — 54.2 s of speech at the least, 71.7 s median; 1 s windows with an onset needed 59 windows,
 * 74.5 s / 92.9 s. Null under two groups. Since RATE_SPREAD_WITHIN_ANSWER_SINCE the pool reads withinAnswerRateSpread
 * instead; this stays for the pooled-floor script's other candidate.
 */
export function halfRangeOverMedian(r) {
    if (r.length < 2) return null;
    const m = percentile(r, 50);
    return m > 0 ? (percentile(r, 90) - percentile(r, 10)) / 2 / m : null;
}

/**
 * THE POOLED RATE SPREAD, WITHIN EACH ANSWER (Ed's ruling, 2026-12-06: variation is measured within each answer, then
 * combined across the day, so pace differences between answers never count as variability). Each word group's rate is
 * taken relative to its own answer's rate, as the natural log ratio ln(r / m), where m is the median group rate of that
 * answer; then one spread over the day: half the p10-p90 range of every such log ratio. An answer with fewer than two
 * groups has no rate of its own to vary around and adds none. For small spreads ln(r / m) is close to (r - m) / m, so
 * the value reads on the old metric's scale (a fraction of the rate). Cut over at RATE_SPREAD_WITHIN_ANSWER_SINCE.
 * Pure.
 * @param {Array<number[]|null>} groupsByAnswer - each answer's word-group rates (syllables per second)
 * @returns {{spread: number|null, groups: number}} the spread (null under two groups) and the groups it read
 */
export function withinAnswerRateSpread(groupsByAnswer) {
    const rel = [];
    for (const g of groupsByAnswer) {
        const r = Array.isArray(g) ? g.filter((v) => v > 0) : [];
        if (r.length < 2) continue;
        const m = percentile(r, 50);
        for (const v of r) rel.push(Math.log(v / m));
    }
    if (rel.length < 2) return { spread: null, groups: rel.length };
    return { spread: (percentile(rel, 90) - percentile(rel, 10)) / 2, groups: rel.length };
}

/**
 * THE POOLED READINGS, before the floors: the per-answer metrics' own formulas over the pooled units. Units from one
 * answer give that answer's readings (test-voice-pooled-day.js pins it). Pure.
 * @param {object[]} unitsFromAnswers - answerUnits of each answer
 * @returns {object} cadence / pitch / volume / voiceQuality / inflection and `evidence`, shaped as measurePcm's.
 */
export function poolReadings(unitsFromAnswers) {
    const list = unitsFromAnswers.filter(Boolean);
    for (const u of list) if (u.version !== UNITS_VERSION) throw new Error(`poolReadings: units version ${u.version}, expected ${UNITS_VERSION}`);

    // cadence: pauses inside answers; the span is the answers' spans summed — the gaps between answers are not in it
    const span = sum(list.map((u) => u.spanSeconds));
    const pauses = cat(list, (u) => u.pauses);
    const pauseTotal = sum(pauses);
    // rate spread: each group against its own answer's median rate (withinAnswerRateSpread), never across answers
    const anyGroups = list.some((u) => Array.isArray(u.rate.wordGroups));
    const rate = withinAnswerRateSpread(list.map((u) => u.rate.wordGroups));
    // THE THREE PER-ANSWER CADENCE METRICS, POOLED (r326-a, Ed's ruling 2026-12-10: every voice metric reaches the
    // caregiver daily). Each is the per-answer formula over the day's units:
    //   wpm: the day's words over its speech-active time (each answer's span less its pauses), as calculateCadenceMetrics
    //        divides one answer's words (WPM_ACTIVE_DIVISOR_SINCE); only answers whose words are known count, in both sums.
    //   pause_duration_avg: the mean of every pause in the day's answers (0 when there is none, as per answer).
    //   speech_rate_variability_windowed: within each answer, as the rate spread (Ed, 2026-12-06): each 1 s window's
    //        rate over its own answer's mean window rate, then the coefficient of variation of all of them. An answer
    //        under two windows, or with no syllable onset, adds none.
    const counted = list.filter((u) => Number.isFinite(u.words));
    const countedActive = sum(counted.map((u) => u.spanSeconds - sum(u.pauses)));
    const countedWords = sum(counted.map((u) => u.words));
    const relRates = [];
    for (const u of list) {
        const w = Array.isArray(u.rate?.windows) ? u.rate.windows : [];
        if (w.length < 2) continue;
        const m = sum(w) / w.length;
        if (m > 0) for (const r of w) relRates.push(r / m);
    }
    const relMean = relRates.length ? sum(relRates) / relRates.length : 0;
    const relCv = relRates.length >= 2 && relMean > 0 ? Math.sqrt(sum(relRates.map((r) => (r - relMean) ** 2)) / relRates.length) / relMean : null;
    const cadence = span > 0 ? {
        wpm: counted.length && countedActive > 0 ? Math.round((countedWords * 60) / countedActive) : null,
        pause_duration_avg: Number((pauses.length ? pauseTotal / pauses.length : 0).toFixed(2)),
        speech_rate_variability_windowed: relCv === null ? null : Number(relCv.toFixed(3)),
        // the MEDIAN pause (Ed, 2026-11-08): the pooled mean never settled (halves still 0.34 vs 0.22 s at 77 s) —
        // one long pause in a day moves the mean, not the median. Both are pooled since r326-a (Ed, 2026-12-10).
        pause_duration_median: Number((pauses.length ? percentile(pauses, 50) : 0).toFixed(2)),
        speaking_time_ratio: Number(Math.max(0, Math.min(1, (span - pauseTotal) / span)).toFixed(3)),
        speech_rate_spread_words: anyGroups && rate.spread !== null ? Number(rate.spread.toFixed(3)) : null,
    } : { wpm: null, pause_duration_avg: null, speech_rate_variability_windowed: null, pause_duration_median: null, speaking_time_ratio: null, speech_rate_spread_words: null };

    // pitch: levels from the raw F0; variation from each answer's semitones off its own median
    const f0 = cat(list, (u) => u.pitch.f0), st = cat(list, (u) => u.pitch.st);
    let pitch;
    if (f0.length < 3) {
        pitch = { mean_hz: null, variation_st: null, p5_hz: null, p95_hz: null, p5_p95_range_hz: null, sample_count: f0.length };
    } else {
        const p5 = percentile(f0, 5), p95 = percentile(f0, 95);
        // the statistic of pitchSpreadSemitones, on semitones already taken from each answer's own median
        const spread = PITCH_SPREAD_STATISTIC === 'mad' ? percentile(st.map(Math.abs), 50) : (percentile(st, 90) - percentile(st, 10)) / 2;
        pitch = { mean_hz: Number((sum(f0) / f0.length).toFixed(1)), variation_st: Number(spread.toFixed(2)),
            p5_hz: Number(p5.toFixed(1)), p95_hz: Number(p95.toFixed(1)), p5_p95_range_hz: Number((p95 - p5).toFixed(1)), sample_count: f0.length };
    }

    // volume: the level and its percentiles from the absolute dBFS; the spread from each answer's dB off its own level
    const db = cat(list, (u) => u.volume.db), rel = cat(list, (u) => u.volume.rel);
    let volume;
    if (db.length < 3) {
        volume = { mean_db: null, std_dev: null, p5_db: null, p95_db: null, p5_p95_range_db: null, sample_count: 0 };
    } else {
        const level = 10 * Math.log10(sum(db.map((d) => 10 ** (d / 10))) / db.length);
        const mRel = sum(rel) / rel.length;
        const sd = Math.sqrt(sum(rel.map((v) => (v - mRel) ** 2)) / rel.length);
        volume = { mean_db: Number(level.toFixed(1)), std_dev: Number(sd.toFixed(1)),
            p5_db: Number(percentile(db, 5).toFixed(1)), p95_db: Number(percentile(db, 95).toFixed(1)),
            p5_p95_range_db: Number((percentile(rel, 95) - percentile(rel, 5)).toFixed(1)), sample_count: db.length };
    }

    // voice quality
    // HNR: the mean of every answer's per-frame dB, as calculateHarmonicToNoiseRatio averages one answer's
    const hdb = cat(list, (u) => u.hnr.db);
    const hnr = hdb.length ? Number((sum(hdb) / hdb.length).toFixed(1)) : null;
    const periods = cat(list, (u) => u.jitter.periods), pDiffs = cat(list, (u) => u.jitter.diffs);
    const jitter = periods.length < 3 || pDiffs.length < 1 ? null : Number(((sum(pDiffs) / pDiffs.length) / (sum(periods) / periods.length)).toFixed(4));
    const amps = cat(list, (u) => u.shimmer.amps), aDiffs = cat(list, (u) => u.shimmer.diffs);
    const shimmer = amps.length < 3 || aDiffs.length < 1 ? null : Number(((sum(aDiffs) / aDiffs.length) / (sum(amps) / amps.length)).toFixed(4));
    const cents = cat(list, (u) => u.centroid);
    const glottal = sum(list.map((u) => u.glottalPeriods));
    const voiceQuality = { harmonic_to_noise: hnr, spectral_centroid: cents.length ? Number((sum(cents) / cents.length).toFixed(0)) : null,
        jitter, shimmer, voiced_frames: f0.length, glottal_periods: glottal, centroid_windows: cents.length };

    // inflection from the pooled inputs (calculateInflection's rule: every input has a reading)
    const inflection = pitch.mean_hz > 0 && pitch.variation_st != null && hnr !== null && volume.mean_db !== null
        ? inflectionScoreOf({ variationSt: pitch.variation_st, hnrDb: hnr, volumeMeanDb: volume.mean_db, volumeStdDb: volume.std_dev })
        : null;

    const wordsKnown = list.filter((u) => Number.isFinite(u.words));
    return {
        answers: list.length,
        cadence, pitch, volume, voiceQuality, inflection,
        evidence: {
            answers: list.length,
            spanFound: span > 0,
            spanSeconds: span,
            words: wordsKnown.length ? sum(wordsKnown.map((u) => u.words)) : null,
            wordGroups: rate.groups,
            rateWindows: relRates.length,
            voicedFrames: f0.length,
            glottalPeriods: glottal,
            volumeWindows: db.length,
            centroidWindows: cents.length,
        },
    };
}

/**
 * THE POOLED METRICS OF A DAY'S ANSWERS: poolReadings, then applyReliabilityFloors on the pooled evidence with
 * POOLED_FLOORS. Pure. Every pooled metric without a value is FLOORED, including every metric of an empty pool (Ed's
 * ruling, 2026-11-08: a metric with no evidence never cleared its floor), so `floored` names each null metric.
 * @param {object[]} unitsFromAnswers - answerUnits of each pooled answer (the nightly job chooses them)
 * @returns {object} the readings with `evidence` and `floored` (what was nulled and why)
 */
export function measurePooled(unitsFromAnswers) {
    const { result, floored } = applyReliabilityFloors(poolReadings(unitsFromAnswers), POOLED_FLOORS, POOLED_SPEECH, POOLED_METRIC_PATHS, { absentIsFloored: true });
    result.floored = floored;
    return result;
}

/**
 * THE SENIOR'S LOCAL CALENDAR DAY of an instant, 'YYYY-MM-DD'. Never UTC by default: no time zone, no day.
 * @param {number|string|Date} at - the answer's instant
 * @param {string} timeZone - his IANA zone (patient_setting PATIENT_TIMEZONE)
 * @returns {string}
 */
export function localDayOf(at, timeZone) {
    if (typeof timeZone !== 'string' || !timeZone) throw new Error('localDayOf: the senior\'s time zone is required (the day is his local day, never UTC)');
    const d = at instanceof Date ? at : new Date(at);
    if (Number.isNaN(d.getTime())) throw new Error(`localDayOf: not an instant: ${at}`);
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
    const p = (t) => parts.find((x) => x.type === t).value;
    return `${p('year')}-${p('month')}-${p('day')}`;
}

