// The one entry of website/js/vendor/voice-lab-analysis.js (scripts/build-voice-lab.mjs).
//
// The Voice lab measures with measureVoice from voice-health-browser.js, the module the Voice page uses. To distort a
// recording it also needs what that measurement found along the way, which measureVoice does not return: where each
// glottal cycle starts (the period marks jitter is measured on), the pitch track, the pauses and the syllable onsets.
// This re-exports those pieces of SeniorMinder's metric code from the same vendored source, unchanged. Nothing here
// computes a metric of its own.

export { MetricsCalculator, inflectionScoreOf, percentile } from '../vendor/seniorminder/packages/voice/src/MetricsCalculator.js';
export { speechSpanOf, syllableOnsets, syllableFramePowers } from '../vendor/seniorminder/packages/voice/src/AudioProcessor.js';
export { levelGate, DEPTH_DB } from '../vendor/seniorminder/packages/voice/src/LevelGate.js';
export { VoiceConstants } from '../vendor/seniorminder/packages/voice/src/utils/Constants.js';
export { FLOORS } from '../vendor/seniorminder/packages/voice/src/ReliabilityFloors.js';
export { wordsIn } from '../vendor/seniorminder/packages/voice/src/WordCount.js';
