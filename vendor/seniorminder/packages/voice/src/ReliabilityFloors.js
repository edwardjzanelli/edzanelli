// ==================================================
// 📄 src/voice/ReliabilityFloors.js
// ==================================================
//
// ══ A MEASURE THAT ISN'T RELIABLE ON THE EVIDENCE IT HAS IS NOT RECORDED (Ed's ruling, 2026-11-06) ═════════════════
//
// Every row-B metric names the ONE evidence it stands on (span seconds, words, voiced frames, glottal periods, volume
// windows, centroid windows, rate windows) and the minimum of it, and applyReliabilityFloors — the one place the
// floors are enforced, called once by VoiceAnalyticsService.analyzeAudio — nulls exactly the metrics under their own
// floor. Each metric is judged on its own evidence: one metric under its floor never suppresses another that meets
// its own (Ed's addendum), so a short phrase still stores the pitch and volume its voiced frames support. A null is
// not stored (VoiceMetricsRecorder skips it): no row. Nothing is computed to fill one.
//
// THE FLOORS ARE MEASURED, NOT GUESSED, two ways (FLOORS says which set each): repeat pairs, and an alternating
// split-half on longer real speech (--split-half, Ed's rulings). The pairs: scripts/voice-health-floors.mjs runs analyzeAudio's own measurePcm on the nine
// dev1 enrollment takes (three phrases, three times each), cut to growing lengths, and sets each floor at the least
// evidence above which repeats of the same phrase at the same effort agree within the tolerance stated beside it.
//
// A METRIC ALSO NEEDS REAL SPEECH (Ed's ruling, 2026-11-06): pauses, speaking_time_ratio, rate variability and wpm
// measure a span, and a span of keyboard clicks is a span; volume and centroid windows pass on clicks too. Each is
// recorded only when the clip holds SPEECH.words transcript words or SPEECH.voicedFrames voiced frames, besides its
// own floor.
// Pure, no imports.

/**
 * The floors. `evidence` is a key of measurePcm's `evidence`; a metric is recorded when that evidence ≥ `min`.
 * `min: Infinity` is a floor the takes never reached (repeats never agreed within `tolerance`): not recorded until
 * longer repeats show where it is. `derived` says where the number came from.
 */
export const FLOORS = Object.freeze({
    // Three derivations, all scripts/voice-health-floors.mjs, 2026-11-06, on measurePcm reading the whole speech span
    // (p5/p95 for min/max, the P.56 active level for volume, the centroid on voiced windows), tolerances fixed before
    // any ran:
    //   ACCURACY    wpm only (--wpm-accuracy): the least transcript words at or above which every one of the 29
    //               known-text clips reads within the tolerance of its known wpm. Split halves are the wrong test for
    //               wpm: they measure the rate change inside one answer and splice words at the joins (Ed's ruling).
    //   PAIRS       repeats of one phrase at one effort agree (dev1 takes 001+007, 003+009, 005+008; two phrases above)
    //   SPLIT-HALF  the two ALTERNATING halves of one recording agree (even and odd 0.5 s chunks): 38 recordings — 9
    //               60 s cuts of three LibriVox readers of A Tale of Two Cities ch. 1, 26 of Richard's clips that
    //               MATCH patient 3's record (12 session takes, 0.829 / 0.504) and 3 dev1 takes; two recordings above.
    // Every other metric carries the higher of PAIRS and SPLIT-HALF. "(n)" is the recordings above the floor.
    'cadence.wpm': { evidence: 'words', min: 6, tolerance: '±15 % of the rate' },   // accuracy: 28 of 29 within (Set the clock to 2pm read 5 words for 6); 4 clips at 6 words or more, all within
    'cadence.pause_duration_avg': { evidence: 'spanSeconds', min: 14.3, tolerance: '±0.10 s' },   // split-half (9)
    'cadence.speaking_time_ratio': { evidence: 'spanSeconds', min: 4.93, tolerance: '±0.10' },   // split-half (9)
    // The three below were re-derived 2026-11-08 when what they measure changed (the 2 s segment CV, the Hz standard
    // deviation and the inflection that read it needed 14 segments, 2062 and 147 voiced frames): the same split-half,
    // the same 38 recordings, the same tolerances; the old three re-measured in the same run read 14, 2062 and 147.
    // No pairs floor can raise them: the pair takes reach 108 voiced frames and one rate window.
    'cadence.speech_rate_variability_windowed': { evidence: 'rateWindows', min: 26, tolerance: '±0.10 CV' },   // split-half (2 of 12 with windows): the most windows any half reached; halves still differ at 25 (0.383 vs 0.265)
    'pitch.mean_hz': { evidence: 'voicedFrames', min: 625, tolerance: '±1 semitone' },   // split-half (9)
    'pitch.variation_st': { evidence: 'voicedFrames', min: 353, tolerance: '±35 %' },   // split-half (9); half the p10-p90 range (the MAD needed 625)
    'pitch.p5_hz': { evidence: 'voicedFrames', min: 364, tolerance: '±2 semitones' },   // split-half (9)
    'pitch.p95_hz': { evidence: 'voicedFrames', min: 701, tolerance: '±2 semitones' },   // pairs 20; raised by split-half (154.8 vs 186.5 Hz at 671)
    'pitch.p5_p95_range_hz': { evidence: 'voicedFrames', min: 448, tolerance: '±35 %' },   // split-half (9)
    'volume.mean_db': { evidence: 'volumeWindows', min: 85, tolerance: '±3 dB' },   // pairs 31; raised by split-half (-27.9 vs -24.4 dBFS at 84) (10)
    'volume.std_dev': { evidence: 'volumeWindows', min: 54, tolerance: '±1.5 dB' },   // split-half (15)
    'volume.p5_db': { evidence: 'volumeWindows', min: 85, tolerance: '±4 dB' },   // split-half (10)
    'volume.p95_db': { evidence: 'volumeWindows', min: 399, tolerance: '±3 dB' },   // pairs 28; raised by split-half (-22.2 vs -19.0 dBFS at 392) (9)
    'volume.p5_p95_range_db': { evidence: 'volumeWindows', min: 73, tolerance: '±4 dB' },   // split-half (11)
    // The three below were re-derived 2026-12-05 when HNR, jitter and shimmer moved to Praat's methods: the same pairs
    // and split-half, the same 38 recordings, the same tolerances (--metrics). The same run on the code before the
    // change read the old floors exactly (141, 458, 392), so the list is the one they were derived on. Inflection, which
    // reads HNR, was re-derived too and stays 110.
    'voiceQuality.harmonic_to_noise': { evidence: 'voicedFrames', min: 527, tolerance: '±2 dB' },   // split-half (9); was 141 under the tracker's r at its period
    'voiceQuality.spectral_centroid': { evidence: 'centroidWindows', min: 65, tolerance: '±15 %' },   // Hann window (12-06): pairs 5; raised by split-half (2126 vs 2549 Hz at 63) (10); untapered it was pairs 11, the same 65
    // Jitter and shimmer set again 2026-12-09 (r326-a) when periodMarks stopped marking half cycles, so glottalPeriods
    // no longer counts them. Ed's ruling: both are reported for at least 90 % of the live clips with 5 s of speech or
    // more. Of the 1,369 live-speech clips of the 9,393-clip Praat set (no TV, no synthesised voice; list outside the
    // repo, C:/tmp/r326-floors/list-real.json), 75 have >= 5 s; their counts run min 73, 10th percentile 229, median
    // 528, and 216 is the highest floor that 68 of them (90.7 %) reach. The price, on the split-half observations at
    // or above 216: halves of 23 of 87 recordings differ beyond ±0.01 jitter (median |difference| 0.004), and of 26 of
    // 87 beyond ±0.03 shimmer (median 0.015). Was 196 (pairs 62; raised by split-half) and 225 (split-half; amplitudes
    // at peakMarks).
    'voiceQuality.jitter': { evidence: 'glottalPeriods', min: 216, tolerance: '±0.01 (1 point of jitter)' },   // 90 % of >= 5 s clips; split-half disagrees in 23 of 87 above
    'voiceQuality.shimmer': { evidence: 'glottalPeriods', min: 216, tolerance: '±0.03 (3 points of shimmer)' },   // 90 % of >= 5 s clips; split-half disagrees in 26 of 87 above
    'inflection': { evidence: 'voicedFrames', min: 110, tolerance: '±1 on 0-10' },   // split-half (17), on pitch.variation_st; also needs every input recorded (pitch.mean_hz: 625 frames)
    // REMOVED (Ed's ruling: a metric that reaches no floor is not computed or stored): cadence.pause_count (halves 19
    // vs 26 pauses at 29.9 s each) and cadence.pause_duration_total (5.10 vs 5.53 s) — both grow with the span, so
    // halves of any length differ by more than ±1 pause and ±0.15 s.
});

/**
 * REAL SPEECH (Ed's ruling, 2026-11-06). A metric in `metrics` is recorded only when the clip has at least `words`
 * transcript words, or at least `voicedFrames` voiced frames. `voicedFrames` from scripts/voice-health-floors.mjs
 * --voiced-floor on 106 recordings on mimma (Richard's 27 MATCH clips, the 9 dev1 takes, mimma's 70 captures): one
 * more than the most any recording Whisper read no words in reached — the desk clip's keyboard clicks, 9 frames. Real
 * speech read 18 ("Good.", 0.25 s) and up.
 *
 * The ruling names the span metrics (pauses, speaking_time_ratio, rate variability, wpm). The volume metrics and the
 * centroid are here too: over the whole span the desk clip's clicks fill 48 volume windows, past the volume std and
 * range floors, and "keyboard clicks must record nothing". Pitch, HNR, jitter and shimmer stand on voiced frames or
 * the periods inside them, at floors of 127 and up, so this never decides them; they are listed so the rule is one.
 */
export const SPEECH = Object.freeze({
    words: 2,
    voicedFrames: 10,
    metrics: Object.freeze(['cadence.wpm', 'cadence.pause_duration_avg', 'cadence.speaking_time_ratio', 'cadence.speech_rate_variability_windowed',
        'pitch.mean_hz', 'pitch.variation_st', 'pitch.p5_hz', 'pitch.p95_hz', 'pitch.p5_p95_range_hz',
        'volume.mean_db', 'volume.std_dev', 'volume.p5_db', 'volume.p95_db', 'volume.p5_p95_range_db',
        'voiceQuality.harmonic_to_noise', 'voiceQuality.spectral_centroid', 'voiceQuality.jitter', 'voiceQuality.shimmer']),
});

/** Where each row-B metric lives in the analysis result. */
export const METRIC_PATHS = Object.freeze({
    'cadence.wpm': ['cadence', 'wpm'],
    'cadence.pause_duration_avg': ['cadence', 'pause_duration_avg'],
    'cadence.speaking_time_ratio': ['cadence', 'speaking_time_ratio'],
    'cadence.speech_rate_variability_windowed': ['cadence', 'speech_rate_variability_windowed'],
    'pitch.mean_hz': ['pitch', 'mean_hz'],
    'pitch.variation_st': ['pitch', 'variation_st'],
    'pitch.p5_hz': ['pitch', 'p5_hz'],
    'pitch.p95_hz': ['pitch', 'p95_hz'],
    'pitch.p5_p95_range_hz': ['pitch', 'p5_p95_range_hz'],
    'volume.mean_db': ['volume', 'mean_db'],
    'volume.std_dev': ['volume', 'std_dev'],
    'volume.p5_db': ['volume', 'p5_db'],
    'volume.p95_db': ['volume', 'p95_db'],
    'volume.p5_p95_range_db': ['volume', 'p5_p95_range_db'],
    'voiceQuality.harmonic_to_noise': ['voiceQuality', 'harmonic_to_noise'],
    'voiceQuality.spectral_centroid': ['voiceQuality', 'spectral_centroid'],
    'voiceQuality.jitter': ['voiceQuality', 'jitter'],
    'voiceQuality.shimmer': ['voiceQuality', 'shimmer'],
    'inflection': ['inflection'],
});

/** inflection_score is computed from these; it is recorded only when every one of them is (its own evidence). */
export const INFLECTION_INPUTS = Object.freeze(['pitch.mean_hz', 'pitch.variation_st','voiceQuality.harmonic_to_noise', 'volume.mean_db', 'volume.std_dev']);

/**
 * DAILY POOLING (Pooling.js, Ed's ruling 2026-11-08): where each pooled metric lives in measurePooled's result. Every
 * per-answer metric (r326-a, Ed's ruling 2026-12-10: never remove care information, every voice metric reaches the
 * caregiver daily; wpm, the windowed rate variability and the mean pause were per answer only until then), plus the
 * pooled rate spread and the MEDIAN pause.
 */
export const POOLED_METRIC_PATHS = Object.freeze({
    ...METRIC_PATHS,
    'cadence.pause_duration_median': ['cadence', 'pause_duration_median'],
    'cadence.speech_rate_spread_words': ['cadence', 'speech_rate_spread_words'],
});

/**
 * THE POOLED TOLERANCE, PER METRIC (Ed, 2026-11-08): the multiple of today's agreement tolerance each pooled metric's
 * floor is taken at — 1 (today's), 1.5, 2 or 3. CHOOSING IS A ONE-LINE CHANGE HERE: POOLED_FLOORS reads its floor
 * from POOLED_FLOOR_CURVE at this multiple. The pool is ONE local day; a metric under its floor that day is empty.
 * Chosen 2026-11-08 (Ed): loosened where it lets most of the first senior's days clear while the band still means
 * something (no ±35 % band at 3x; pause length stays 1x, it clears almost no day at any multiple).
 */
export const POOLED_TOLERANCE = Object.freeze({
    'cadence.pause_duration_median': 1,
    'cadence.speaking_time_ratio': 2,
    'cadence.speech_rate_spread_words': 2,
    'pitch.mean_hz': 2,
    'pitch.variation_st': 1,
    'pitch.p5_hz': 1.5,
    'pitch.p95_hz': 1.5,
    'pitch.p5_p95_range_hz': 1,
    'volume.mean_db': 1,
    'volume.std_dev': 1,
    'volume.p5_db': 1,
    'volume.p95_db': 1.5,
    'volume.p5_p95_range_db': 1,
    'voiceQuality.harmonic_to_noise': 1.5,
    'voiceQuality.spectral_centroid': 1,
    'voiceQuality.jitter': 1,
    'voiceQuality.shimmer': 1.5,
    'inflection': 1,
});

/**
 * THE POOLED FLOORS ON THE TOLERANCE CURVE, on the pooled evidence (measurePooled's `evidence`: each count summed over
 * the day's answers). Derived 2026-11-08 by the same alternating split-half as FLOORS, across answer-like pieces
 * instead of 0.5 s chunks (scripts/voice-pooled-floors.mjs; the curve: scripts/voice-pooled-tolerance-curve.mjs), at
 * 1x, 1.5x, 2x and 3x today's tolerance; 1x is the floor POOLED_FLOORS held before the curve (the script checks it).
 * The pieces: each of the 38 recordings cut at its pauses into 3-12 s pieces (96 pieces); a speaker's pieces are one
 * pool — the three LibriVox readers (21, 21, 25 pieces; 168-173 s each), Richard (26 pieces, 57.6 s, from several
 * days) and the dev1 takes (3 pieces, 4.0 s). A floor at the least evidence any pool's halves reached (106 voiced
 * frames, 49 volume windows, 23 centroid windows, 129 periods: 1.3 s) is not lower than that only because no half
 * was shorter. Several 1x floors are higher than the per-answer floors: alternating 0.5 s chunks of one recording share
 * its content; alternating answers do not. Pause length is the median pause; at 1x-2x it is not reached (librivox v1's
 * whole-pool halves, 75.6 s, read 0.35 vs 0.57 s).
 * `tolerance` is what the halves agree within at that multiple; a ±35 % tolerance at 3x (105 %) admits any two
 * positive values.
 * Jitter and shimmer were re-derived 2026-12-05 when they moved to Praat's rules (voice-pooled-floors.mjs --no-words
 * --scales 1,1.5,2,3 on the same 96 pieces; the code before the change re-read this whole curve exactly): jitter
 * {1: 233, 1.5: 129, 2: 129, 3: 129} became the row below, shimmer {1: 1453, 1.5: 129, 2: 129, 3: 129} too (its
 * amplitudes at peakMarks; at the cc marks the row read {1: 296, 1.5: 111, 2: 111, 3: 111}). HNR under Praat's method
 * and inflection re-read their rows unchanged.
 * The spectral centroid was re-derived 2026-12-06 when its windows took a Hann taper with the mean removed
 * (CENTROID_HANN_SINCE; voice-pooled-floors.mjs --no-words --scales 1,1.5,2,3, same 96 pieces; the code before the
 * change re-read {1: 83, 1.5: 23, 2: 23, 3: 23} exactly): 1x rose to 118 (Richard's first two pieces, 101 windows,
 * read 1063 vs 896 Hz); 1.5x to 3x are unchanged, and every other metric's row re-read the same.
 * The rate spread over word groups was re-derived 2026-12-06 when it moved within each answer
 * (RATE_SPREAD_WITHIN_ANSWER_SINCE; voice-pooled-floors.mjs --measure --scales 1,1.5,2,3, the same 96 pieces with tiny.en
 * word timestamps; the code before the change re-read {1: 46, 1.5: 46, 2: 18, 3: 9} against the {1: 46, 1.5: 29, 2: 17,
 * 3: 9} in force): the row below. The 2026-11-08 row is reproduced exactly by the 2026-12-05 code (7291d753); the
 * span cutover (b5851b2f, SPEECH_SPAN_NONZERO_FLOOR_SINCE) moved one of the 96 pieces' pauses, and with them its word groups.
 * HNR, jitter and shimmer re-derived 2026-12-06 on the current code: the rows in force had not been re-derived after the
 * clipping and noise rule (4e938209, SignalQuality.withholdUnits), which withholds their units from 6 of the 96 pieces
 * (5 LibriVox, 1 of Richard's). The script is deterministic and reproduces every earlier row on its own commit; the
 * change is the input. With Richard's noisy piece withheld, his first six pieces' halves still disagree (shimmer 0.163
 * vs 0.12, jitter 0.028 vs 0.015 at 621 periods; HNR at 1.5x), so the floors in force rose: HNR (1.5x) 120 to 802 voiced
 * frames, jitter (1x) 172 to 641 periods, shimmer (1.5x) 111 to 485 periods. The 2026-12-06 centroid run reported every
 * other row unchanged; that was wrong for these three. pitch.mean_hz 1.5x moved 1284 to 1287 with the span cutover
 * (its 2x, in force, is unchanged).
 */
export const POOLED_FLOOR_CURVE = Object.freeze({
    'cadence.pause_duration_median': { evidence: 'spanSeconds', min: { 1: Infinity, 1.5: Infinity, 2: Infinity, 3: 57.35 }, tolerance: { 1: '±0.10 s', 1.5: '±0.15 s', 2: '±0.20 s', 3: '±0.30 s' } },
    'cadence.speaking_time_ratio': { evidence: 'spanSeconds', min: { 1: 37.69, 1.5: 27.62, 2: 20.95, 3: 4.12 }, tolerance: { 1: '±0.10', 1.5: '±0.15', 2: '±0.20', 3: '±0.30' } },
    'cadence.speech_rate_spread_words': { evidence: 'wordGroups', min: { 1: 64, 1.5: 45, 2: 23, 3: 12 }, tolerance: { 1: '±0.10', 1.5: '±0.15', 2: '±0.20', 3: '±0.30' } },
    'pitch.mean_hz': { evidence: 'voicedFrames', min: { 1: 2929, 1.5: 1287, 2: 428, 3: 120 }, tolerance: { 1: '±1 semitone', 1.5: '±1.5 semitones', 2: '±2 semitones', 3: '±3 semitones' } },
    'pitch.variation_st': { evidence: 'voicedFrames', min: { 1: 1103, 1.5: 106, 2: 106, 3: 106 }, tolerance: { 1: '±35 %', 1.5: '±52.5 %', 2: '±70 %', 3: '±105 %' } },
    'pitch.p5_hz': { evidence: 'voicedFrames', min: { 1: 2929, 1.5: 1103, 2: 802, 3: 802 }, tolerance: { 1: '±2 semitones', 1.5: '±3 semitones', 2: '±4 semitones', 3: '±6 semitones' } },
    'pitch.p95_hz': { evidence: 'voicedFrames', min: { 1: 696, 1.5: 428, 2: 106, 3: 106 }, tolerance: { 1: '±2 semitones', 1.5: '±3 semitones', 2: '±4 semitones', 3: '±6 semitones' } },
    'pitch.p5_p95_range_hz': { evidence: 'voicedFrames', min: { 1: 802, 1.5: 106, 2: 106, 3: 106 }, tolerance: { 1: '±35 %', 1.5: '±52.5 %', 2: '±70 %', 3: '±105 %' } },
    'volume.mean_db': { evidence: 'volumeWindows', min: { 1: 222, 1.5: 222, 2: 49, 3: 49 }, tolerance: { 1: '±3 dB', 1.5: '±4.5 dB', 2: '±6 dB', 3: '±9 dB' } },
    'volume.std_dev': { evidence: 'volumeWindows', min: { 1: 49, 1.5: 49, 2: 49, 3: 49 }, tolerance: { 1: '±1.5 dB', 1.5: '±2.25 dB', 2: '±3 dB', 3: '±4.5 dB' } },
    'volume.p5_db': { evidence: 'volumeWindows', min: { 1: 108, 1.5: 49, 2: 49, 3: 49 }, tolerance: { 1: '±4 dB', 1.5: '±6 dB', 2: '±8 dB', 3: '±12 dB' } },
    'volume.p95_db': { evidence: 'volumeWindows', min: { 1: 294, 1.5: 222, 2: 222, 3: 49 }, tolerance: { 1: '±3 dB', 1.5: '±4.5 dB', 2: '±6 dB', 3: '±9 dB' } },
    'volume.p5_p95_range_db': { evidence: 'volumeWindows', min: { 1: 49, 1.5: 49, 2: 49, 3: 49 }, tolerance: { 1: '±4 dB', 1.5: '±6 dB', 2: '±8 dB', 3: '±12 dB' } },
    'voiceQuality.harmonic_to_noise': { evidence: 'voicedFrames', min: { 1: 1103, 1.5: 802, 2: 802, 3: 106 }, tolerance: { 1: '±2 dB', 1.5: '±3 dB', 2: '±4 dB', 3: '±6 dB' } },
    'voiceQuality.spectral_centroid': { evidence: 'centroidWindows', min: { 1: 118, 1.5: 23, 2: 23, 3: 23 }, tolerance: { 1: '±15 %', 1.5: '±22.5 %', 2: '±30 %', 3: '±45 %' } },
    'voiceQuality.jitter': { evidence: 'glottalPeriods', min: { 1: 641, 1.5: 111, 2: 111, 3: 111 }, tolerance: { 1: '±0.01', 1.5: '±0.015', 2: '±0.02', 3: '±0.03' } },
    'voiceQuality.shimmer': { evidence: 'glottalPeriods', min: { 1: 641, 1.5: 485, 2: 485, 3: 111 }, tolerance: { 1: '±0.03', 1.5: '±0.045', 2: '±0.06', 3: '±0.09' } },
    // inflection's own floor; it is also recorded only when every input is (pitch.mean_hz is the long one)
    'inflection': { evidence: 'voicedFrames', min: { 1: 106, 1.5: 106, 2: 106, 3: 106 }, tolerance: { 1: '±1 on 0-10', 1.5: '±1.5 on 0-10', 2: '±2 on 0-10', 3: '±3 on 0-10' } },
});

/**
 * THE POOLED FLOORS SET BY COVERAGE (r326-a, Ed's ruling 2026-12-10: never remove care information; every voice metric
 * reaches the caregiver daily). Each is the highest floor at which the metric still has a value on at least 90 % of
 * the first senior's days with speech: prod1's 52 local days, 2026-08-25 to 2026-11-06 (623 answers, his clips in
 * C:/tmp/voiceprint/prod1 and prod1-checkins, outside the repository; America/Los_Angeles), each day pooled as the
 * nightly job pools it (tiny.en word timings, measurePcm units). 90 % of 52 is 47 days: the floor is the 47th-largest
 * day's evidence (the five days under it are the shortest). These replace the curve's rows for the metrics below;
 * the curve stays as derived. The tolerance and scale are the ones the metric's halves are compared at.
 * What each costs, on the same days: their alternating halves (answers 0, 2, 4, ... against 1, 3, 5, ..., each pooled),
 * over the days whose halves both hold at least the floor, disagree beyond the tolerance in (disagreeing / pairs):
 *   wpm 5/16, pause_duration_avg 15/18, speech_rate_variability_windowed 24/34, pause_duration_median 9/18,
 *   speaking_time_ratio 6/18, speech_rate_spread_words 18/30, pitch.variation_st 1/12, pitch.p5_hz 1/12.
 * Inflection keeps its curve floor (106 voiced frames): what holds it back is its inputs (INFLECTION_INPUTS), and
 * pitch.variation_st here is one of them.
 */
export const POOLED_COVERAGE_FLOORS = Object.freeze({
    'cadence.wpm': Object.freeze({ evidence: 'words', min: 27, tolerance: '±15 % of the rate', scale: 1 }),                 // was not pooled
    'cadence.pause_duration_avg': Object.freeze({ evidence: 'spanSeconds', min: 10.2, tolerance: '±0.10 s', scale: 1 }),    // was not pooled
    'cadence.speech_rate_variability_windowed': Object.freeze({ evidence: 'rateWindows', min: 2, tolerance: '±0.10 CV', scale: 1 }),   // was not pooled
    'cadence.pause_duration_median': Object.freeze({ evidence: 'spanSeconds', min: 10.2, tolerance: '±0.10 s', scale: 1 }), // was Infinity (1x)
    'cadence.speaking_time_ratio': Object.freeze({ evidence: 'spanSeconds', min: 10.2, tolerance: '±0.20', scale: 2 }),     // was 20.95 (2x)
    'cadence.speech_rate_spread_words': Object.freeze({ evidence: 'wordGroups', min: 4, tolerance: '±0.20', scale: 2 }),    // was 23 (2x)
    'pitch.variation_st': Object.freeze({ evidence: 'voicedFrames', min: 972, tolerance: '±35 %', scale: 1 }),              // was 1103 (1x)
    'pitch.p5_hz': Object.freeze({ evidence: 'voicedFrames', min: 972, tolerance: '±3 semitones', scale: 1.5 }),            // was 1103 (1.5x)
});

/** The pooled floors in force: each metric's floor on the curve at its POOLED_TOLERANCE, unless set by coverage. */
export const POOLED_FLOORS = Object.freeze({
    ...Object.fromEntries(Object.entries(POOLED_FLOOR_CURVE).map(([m, c]) => {
        const k = POOLED_TOLERANCE[m];
        if (!(k in c.min)) throw new Error(`POOLED_TOLERANCE ${m}: ${k}x is not on the curve (${Object.keys(c.min).join(', ')})`);
        return [m, Object.freeze({ evidence: c.evidence, min: c.min[k], tolerance: c.tolerance[k], scale: k })];
    })),
    ...POOLED_COVERAGE_FLOORS,
});

/** The real-speech rule on a pool: the same SPEECH, over the pooled words and voiced frames, for the pooled span metrics. */
export const POOLED_SPEECH = Object.freeze({
    words: SPEECH.words,
    voicedFrames: SPEECH.voicedFrames,
    metrics: Object.freeze([...SPEECH.metrics.filter((m) => m in POOLED_METRIC_PATHS), 'cadence.pause_duration_median', 'cadence.speech_rate_spread_words']),
});

/** A floor's minimum as it is written into the analysis (JSON has no Infinity). */
const needOf = (floor) => (Number.isFinite(floor.min) ? floor.min : 'not reached (no floor on the measured speech)');
const get = (o, p) => p.reduce((v, k) => (v == null ? undefined : v[k]), o);
const set = (o, p, v) => { let t = o; for (const k of p.slice(0, -1)) t = t[k] ?? (t[k] = {}); t[p[p.length - 1]] = v; };

/**
 * THE ONE PLACE THE FLOORS ARE ENFORCED. Returns a copy of `raw` (measurePcm's result) with every metric under its
 * own floor set to null, and the list of what was floored and why. Metrics that were already null stay null and are
 * not listed (they had no reading to floor). The timing rows stand on the span existing: measurePcm already reports
 * them null when no span was found, and they are measurements of the span, not estimates from it.
 * @param {object} raw
 * A span metric (SPEECH.metrics) that meets its floor is still nulled when the clip is not real speech (SPEECH).
 * @param {object} [floors] - FLOORS (a pin may pass its own)
 * @param {object} [speech] - SPEECH (a pin may pass its own)
 * @param {object} [paths] - METRIC_PATHS; POOLED_METRIC_PATHS for a pool (measurePooled)
 * @param {{absentIsFloored?: boolean}} [opts] - absentIsFloored: a metric with no reading is FLOORED, listed with its
 *   evidence, rather than skipped. A pool sets it (Ed's ruling, 2026-11-08): a day with no evidence for a metric
 *   never cleared its floor, so it is stored as floored, never as a bare null. The per-answer path keeps the default.
 * @returns {{result: object, floored: Array<{metric: string, evidence: string, have: number|string|null, need: number|string}>}}
 */
export function applyReliabilityFloors(raw, floors = FLOORS, speech = SPEECH, paths = METRIC_PATHS, { absentIsFloored = false } = {}) {
    const result = structuredClone(raw);
    const ev = raw.evidence || {};
    const floored = [];
    // real speech, for the span metrics: enough words, or enough voiced frames
    const isSpeech = (Number.isFinite(ev.words) && ev.words >= speech.words) || (Number.isFinite(ev.voicedFrames) && ev.voicedFrames >= speech.voicedFrames);
    for (const [metric, path] of Object.entries(paths)) {
        if (metric === 'inflection') continue;
        const floor = floors[metric];
        const value = get(result, path);
        if (!floor) continue;
        const have = ev[floor.evidence];
        if (value == null) {
            if (absentIsFloored) floored.push({ metric, evidence: floor.evidence, have: Number.isFinite(have) ? have : null, need: needOf(floor) });
            continue;
        }
        if (!(Number.isFinite(have) && have >= floor.min)) {
            set(result, path, null);
            floored.push({ metric, evidence: floor.evidence, have: Number.isFinite(have) ? have : null, need: needOf(floor) });
        } else if (speech.metrics.includes(metric) && !isSpeech) {
            set(result, path, null);
            floored.push({ metric, evidence: 'speech (words or voicedFrames)', have: `${ev.words ?? 0} words, ${ev.voicedFrames ?? 0} voiced frames`,
                need: `${speech.words} words or ${speech.voicedFrames} voiced frames` });
        }
    }
    // inflection_score: its own floor, and every input recorded
    if (result.inflection != null) {
        const missing = INFLECTION_INPUTS.filter((m) => get(result, paths[m]) == null);
        const floor = floors.inflection;
        const have = floor ? ev[floor.evidence] : null;
        if (missing.length || (floor && !(Number.isFinite(have) && have >= floor.min))) {
            result.inflection = null;
            floored.push({ metric: 'inflection', evidence: missing.length ? `inputs (${missing.join(', ')})` : floor.evidence,
                have: missing.length ? null : have, need: floor ? needOf(floor) : null });
        }
    } else if (absentIsFloored && 'inflection' in paths) {
        const missing = INFLECTION_INPUTS.filter((m) => get(result, paths[m]) == null);
        const floor = floors.inflection;
        const have = floor ? ev[floor.evidence] : null;
        floored.push({ metric: 'inflection', evidence: missing.length ? `inputs (${missing.join(', ')})` : (floor ? floor.evidence : 'no reading'),
            have: missing.length ? null : (Number.isFinite(have) ? have : null), need: floor ? needOf(floor) : null });
    }
    return { result, floored };
}
