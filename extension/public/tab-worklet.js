// Collects the tab's sound into 20 ms pieces of 16-bit stereo (see ../tabAudio.ts).
const FRAMES = 960

class TabSound extends AudioWorkletProcessor {
  piece = new Int16Array(FRAMES * 2)
  filled = 0

  process([input]) {
    // A silent tab may have no channels at all; keep sending silence.
    const left = input[0]
    const right = input[1] ?? left
    const length = left?.length ?? 128
    for (let i = 0; i < length; i++) {
      this.piece[this.filled * 2] = left ? Math.max(-1, Math.min(1, left[i])) * 32767 : 0
      this.piece[this.filled * 2 + 1] = right ? Math.max(-1, Math.min(1, right[i])) * 32767 : 0
      if (++this.filled === FRAMES) {
        this.port.postMessage(this.piece.buffer, [this.piece.buffer])
        this.piece = new Int16Array(FRAMES * 2)
        this.filled = 0
      }
    }
    return true
  }
}

registerProcessor('tab-sound', TabSound)
