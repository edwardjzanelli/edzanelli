// ==================================================
// 📄 src/voice/MeasuredWav.js
// ==================================================
//
// ══ THE EXACT SAMPLES A MEASUREMENT READ, AS A WAV (outside review, 2026-12-06) ════════════════════════════════════
//
// voice.html measures a Float32Array of 16 kHz mono samples (measureVoice). So that anyone can check a reading in
// Praat on the SAME samples, the page offers them as a file: a WAV of format 3 (IEEE float), 32 bits, 16 kHz, mono,
// with every sample's bits exactly as measured. No conversion: 16-bit PCM would round each sample, and the float WAV
// is what WavDecoder (the voice path's one decoder) and Praat both read back bit for bit. Pure, no imports, no Node
// Buffer: the browser bundle builds it in the page, and nothing is uploaded.

/** The sample rate and format every measured WAV has. */
export const MEASURED_WAV = Object.freeze({ sampleRate: 16000, channels: 1, bitsPerSample: 32, format: 3 });

/**
 * A 32-bit float, mono WAV of `samples` at `sampleRate` (default 16 kHz): a 44-byte RIFF header (fmt chunk of 16 bytes,
 * format 3) and the samples as little-endian IEEE floats, each exactly as given.
 * @param {Float32Array} samples
 * @param {number} [sampleRate=16000]
 * @returns {Uint8Array}
 */
export function measuredWav(samples, sampleRate = MEASURED_WAV.sampleRate) {
    if (!(samples instanceof Float32Array)) throw new TypeError('measuredWav: expected a Float32Array');
    const n = samples.length, bytes = 4 * n;
    const out = new Uint8Array(44 + bytes);
    const v = new DataView(out.buffer);
    const ascii = (at, s) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
    ascii(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); ascii(8, 'WAVE');
    ascii(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, MEASURED_WAV.format, true); v.setUint16(22, MEASURED_WAV.channels, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 4, true);
    v.setUint16(32, 4, true); v.setUint16(34, MEASURED_WAV.bitsPerSample, true);
    ascii(36, 'data'); v.setUint32(40, bytes, true);
    for (let i = 0; i < n; i++) v.setFloat32(44 + 4 * i, samples[i], true);
    return out;
}
