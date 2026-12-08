/* Voice: the capture AudioWorklet. It runs on the audio thread, mixes the microphone's channels to mono, and hands
   the samples to the page in blocks of BLOCK frames, untouched otherwise: no gain, no filter. The page keeps them
   for the measurement and shows the meter from them. */

const BLOCK = 2048;   // about 43 ms at 48 kHz: often enough for a smooth meter, few enough messages

class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(BLOCK);
    this.filled = 0;
  }

  /* An input with no channels is how Web Audio hands over silence from a source that is not actively processing
     (Firefox hands a track that carries nothing over this way). It is recorded as what it is, a quantum of exact
     zeros, so the recording keeps real time and the page's dead-input guard reads it as the digital silence it is,
     rather than as samples that never came. */
  process(inputs, outputs) {
    const channels = inputs[0] && inputs[0].length ? inputs[0] : null;
    const frames = channels ? channels[0].length : (outputs[0] && outputs[0][0] ? outputs[0][0].length : 128);
    for (let i = 0; i < frames; i++) {
      let v = 0;
      if (channels) {
        for (let c = 0; c < channels.length; c++) v += channels[c][i];
        v /= channels.length;
      }
      this.block[this.filled++] = v;
      if (this.filled === BLOCK) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(BLOCK);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("voice-capture", VoiceCapture);
