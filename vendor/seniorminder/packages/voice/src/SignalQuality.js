// ==================================================
// 📄 src/voice/SignalQuality.js
// ==================================================
//
// ══ TWO RECORDING FAULTS THE VOICE-QUALITY METRICS CANNOT SURVIVE: CLIPPING AND NOISE (Ed, 2026-12-06) ══════════════
//
// Clipping flattens the tops of the cycles, which adds harmonics (the centroid rises) and changes each cycle's peak (the
// amplitude shimmer reads) and waveform (the cross-correlation jitter's marks and the autocorrelation HNR reads). Noise
// fills the gaps between the harmonics (HNR falls) and moves the period marks and amplitudes (jitter and shimmer rise).
// Pitch, timing and words survive both far better, so only the voice-quality metrics are withheld:
//   clipped over CLIPPING.maxFraction   HNR, jitter, shimmer and centroid read "not recorded (clipped)";
//   SNR under NOISE.minSnrDb            HNR, jitter and shimmer read "not recorded (noisy)".
// Both thresholds were DERIVED, not chosen: scripts/voice-signal-quality-thresholds.mjs clips clean recordings
// progressively, and adds white noise to them at falling SNR, and finds where each metric moves beyond its own floor
// tolerance (ReliabilityFloors.FLOORS). See CLIPPING and NOISE for the numbers: clipped over 0.49 % of the speech span's
// samples, or SNR under 21 dB.
//
// Withholding is not a change of value: a metric that is recorded reads what it always read. Pure, no imports.

/** A sample counts as clipped when it is within this many dB of digital full scale (|x| >= 10^(-0.1/20) = 0.98855). */
export const CLIP_MARGIN_DB = 0.1;
/** ...and it sits in a run of at least this many consecutive such samples (one or two can be a genuine peak). */
export const CLIP_MIN_RUN = 3;

/**
 * THE CLIPPING RULE. `maxFraction`: a recording whose clipped fraction (clippedFraction) is above it has its
 * voice-quality metrics withheld. Derived by scripts/voice-signal-quality-thresholds.mjs --clip (see the derivation
 * line); `metrics` are the ones withheld.
 */
export const CLIPPING = Object.freeze({
    maxFraction: 0.0049,
    derived: '2026-12-06, 44 recordings (the 38 the floors were derived on and 6 synthetic voices) clipped at 8 levels '
        + '(352 recording-levels): nothing moved up to 0.2 % clipped; the smallest clipped fraction that moved any metric '
        + 'was 0.492 % (HNR), the largest under it at which nothing moved 0.490 %',
    metrics: Object.freeze(['voiceQuality.harmonic_to_noise', 'voiceQuality.jitter', 'voiceQuality.shimmer', 'voiceQuality.spectral_centroid']),
});

/**
 * THE NOISE RULE. `minSnrDb`: a recording whose SNR (snrOf) is under it has HNR, jitter and shimmer withheld. A
 * recording with no non-speech, non-zero frame has no SNR to judge (null) and is not withheld: unknown is not noisy.
 */
export const NOISE = Object.freeze({
    minSnrDb: 21,
    derived: '2026-12-06, the same 44 recordings with white noise added at 40 to 5 dB SNR (352 recording-levels): '
        + 'nothing moved with noise at 25 dB or more; the highest measured SNR at which any metric moved was 20.1 dB '
        + '(HNR), so 21 dB is the lowest whole dB at or above which nothing moved',
    metrics: Object.freeze(['voiceQuality.harmonic_to_noise', 'voiceQuality.jitter', 'voiceQuality.shimmer']),
});

/**
 * The fraction of samples that are clipped: in a run of CLIP_MIN_RUN or more consecutive samples whose magnitude is
 * within CLIP_MARGIN_DB of full scale (1.0). 0 for an empty buffer. Pure.
 * @param {Float32Array|number[]} x - samples, full scale 1.0
 * @returns {number} 0..1
 */
export function clippedFraction(x) {
    const n = x.length;
    if (!n) return 0;
    const near = 10 ** (-CLIP_MARGIN_DB / 20);
    let clipped = 0, run = 0;
    for (let i = 0; i < n; i++) {
        if (Math.abs(x[i]) >= near) run++;
        else { if (run >= CLIP_MIN_RUN) clipped += run; run = 0; }
    }
    if (run >= CLIP_MIN_RUN) clipped += run;
    return clipped / n;
}

/**
 * THE RECORDING'S SNR, in dB: the active speech level minus the noise floor.
 *   speech  the active speech level of the whole recording's 20 ms frames, as the loudness metric computes it
 *           (activeSpeechLevel, passed in so this module stays pure);
 *   noise   the noise floor the speech span already uses (noiseFloorOf, passed in): the 10th-percentile mean power of
 *           the recording's NON-ZERO 10 ms windows. The quietest tenth is non-speech in any answer with a lead-in, a
 *           tail or a pause, and the speakerphone's digital-silence zeros are its gate, not the room.
 * Why not the frames P.56 calls inactive: once noise is within P.56's 15.9 dB margin of the speech, every frame is
 * "active" and none is left to measure the noise by, so the SNR vanished exactly where it is needed (2026-12-06, in
 * the derivation: no reading at all at 15 dB and below). Null when the recording has no active frame or no non-zero
 * window. A recording with no pause at all reads its quietest speech as the floor, so its SNR reads LOW: the rule
 * then withholds, never wrongly records.
 * @param {Float32Array} x - the whole recording
 * @param {number} sampleRate
 * @param {(powers: number[]) => ({levelPower: number}|null)} activeSpeechLevel
 * @param {(powers: number[]) => number} noiseFloorOf
 * @returns {{snrDb: number|null, speechDb: number|null, noiseDb: number|null}}
 */
export function snrOf(x, sampleRate, activeSpeechLevel, noiseFloorOf) {
    const framePowers = (w) => {
        const p = [];
        for (let i = 0; i + w <= x.length; i += w) { let s = 0; for (let j = i; j < i + w; j++) s += x[j] * x[j]; p.push(s / w); }
        return p;
    };
    const asl = activeSpeechLevel(framePowers(Math.floor(sampleRate * 0.02)));
    if (!asl) return { snrDb: null, speechDb: null, noiseDb: null };
    const speechDb = 10 * Math.log10(asl.levelPower);
    const floor = noiseFloorOf(framePowers(Math.floor(sampleRate * 0.01)));
    if (!(floor > 0)) return { snrDb: null, speechDb, noiseDb: null };
    const noiseDb = 10 * Math.log10(floor);
    return { snrDb: speechDb - noiseDb, speechDb, noiseDb };
}

/**
 * The verdict on one recording's evidence: clipped (clippedFraction over CLIPPING.maxFraction) and noisy (snrDb under
 * NOISE.minSnrDb). An unknown reading (not a finite number) is neither. Pure.
 * @param {{clippedFraction?: number, snrDb?: number|null}} ev
 * @param {{clipping?: object, noise?: object}} [rules]
 * @returns {{clipped: boolean, noisy: boolean}}
 */
export function signalQualityOf(ev, { clipping = CLIPPING, noise = NOISE } = {}) {
    return {
        clipped: Number.isFinite(clipping.maxFraction) && Number.isFinite(ev?.clippedFraction) && ev.clippedFraction > clipping.maxFraction,
        noisy: Number.isFinite(noise.minSnrDb) && Number.isFinite(ev?.snrDb) && ev.snrDb < noise.minSnrDb,
    };
}

/**
 * THE SAME RULE FOR DAILY POOLING: an answer's units (Pooling.answerUnits) without the voice-quality units its verdict
 * withholds, so a clipped or noisy answer adds nothing to the day's HNR, jitter, shimmer (and, clipped, centroid). Its
 * glottal periods go too: they are jitter's and shimmer's evidence. Pitch, volume, pauses and rate units stay. Returns a
 * new object; `units` is not changed.
 * @param {object} units
 * @param {{clipped: boolean, noisy: boolean}} verdict
 * @returns {object}
 */
export function withholdUnits(units, { clipped, noisy }) {
    if (!units || (!clipped && !noisy)) return units;
    return {
        ...units,
        hnr: { db: [] },
        jitter: { periods: [], diffs: [] },
        shimmer: { amps: [], diffs: [] },
        glottalPeriods: 0,
        centroid: clipped ? [] : units.centroid,
        withheld: clipped ? 'clipped' : 'noisy',
    };
}

/**
 * Withholds the voice-quality metrics a clipped or noisy recording cannot support. Returns a copy of `result` and the
 * list of what was withheld and why, in applyReliabilityFloors' shape plus `reason` ('clipped' or 'noisy'). A metric
 * already null is not listed. Inflection reads HNR, so applyReliabilityFloors (run after this) withholds it too.
 * @param {object} result - measurePcm's result, with evidence.clippedFraction and evidence.snrDb
 * @param {{clipping?: object, noise?: object}} [rules]
 * @returns {{result: object, withheld: Array<{metric: string, evidence: string, have: number|null, need: string, reason: string}>}}
 */
export function applySignalQuality(result, { clipping = CLIPPING, noise = NOISE } = {}) {
    const out = structuredClone(result);
    const ev = out.evidence || {};
    const withheld = [];
    const get = (p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), out);
    const clear = (p) => { const ks = p.split('.'); let t = out; for (const k of ks.slice(0, -1)) t = t?.[k]; if (t) t[ks[ks.length - 1]] = null; };
    const { clipped, noisy } = signalQualityOf(ev, { clipping, noise });
    for (const m of clipping.metrics) {
        if (!clipped || get(m) == null) continue;
        clear(m);
        withheld.push({ metric: m, evidence: 'clippedFraction', have: ev.clippedFraction, need: `at most ${clipping.maxFraction}`, reason: 'clipped' });
    }
    for (const m of noise.metrics) {
        if (!noisy || get(m) == null) continue;
        clear(m);
        withheld.push({ metric: m, evidence: 'snrDb', have: ev.snrDb, need: `at least ${noise.minSnrDb} dB`, reason: 'noisy' });
    }
    return { result: out, withheld };
}
