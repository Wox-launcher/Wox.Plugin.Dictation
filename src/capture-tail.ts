const frameSamples = 160 // 10 ms at 16 kHz
const minimumRms = 0.003
const maximumRms = 0.012

// Keep only two seconds of frame levels. Device callbacks can contain fractions of a frame or several frames.
export class CaptureTail {
  private readonly levels: number[] = []
  private energy = 0
  private samples = 0
  private releaseFrame?: number
  private frames = 0
  heardSound = false

  // Accumulate the meter and the detector in the same pass without changing the PCM sent to recognition.
  observe(pcm: Float32Array): number {
    let total = 0
    for (let i = 0; i < pcm.length; i++) {
      const power = pcm[i] * pcm[i]
      total += power
      this.energy += power
      if (++this.samples < frameSamples) continue
      const rms = Math.sqrt(this.energy / frameSamples)
      this.samples = this.energy = 0
      if (rms >= minimumRms) this.heardSound = true
      if (this.levels.length === 200) this.levels.shift()
      this.levels.push(rms)
      this.frames++
    }
    return Math.sqrt(total / Math.max(1, pcm.length))
  }

  // Test a candidate cut without marking the hotkey as released. Reject even a partial frame of new speech.
  hasPause(ms: number): boolean {
    const frames = Math.ceil(ms / 10)
    if (this.levels.length < frames) return false
    let peak = this.samples ? Math.sqrt(this.energy / this.samples) : 0
    for (let i = this.levels.length - 1; i >= this.levels.length - frames; i--) {
      peak = Math.max(peak, this.levels[i])
      if (peak >= maximumRms) return false
    }
    return peak < minimumRms || peak < this.noiseThreshold()
  }

  private noiseThreshold(): number {
    let threshold = minimumRms
    if (this.levels.length >= 50) {
      // Require a stable band among the six quietest frames and clear contrast with the speech level.
      const sorted = [...this.levels].sort((a, b) => a - b)
      const floor = sorted[2]
      if (sorted[1] >= sorted[5] * 0.8 && sorted[Math.floor(sorted.length * 0.9)] >= floor * 5) {
        threshold = Math.max(minimumRms, Math.min(maximumRms, floor * 1.5))
      }
    }
    return threshold
  }

  // Check at release and during the tail. Continuous speech may leave no usable noise sample until after release.
  check() {
    this.releaseFrame ??= this.frames
    const threshold = this.noiseThreshold()
    let quietMs = 0
    let resumed = false
    const releaseIndex = this.levels.length - (this.frames - this.releaseFrame)
    for (let i = 0; i < this.levels.length; i++) {
      if (this.levels[i] >= threshold) {
        if (i >= releaseIndex && quietMs >= 60) resumed = true
        quietMs = 0
      } else {
        quietMs += 10
      }
    }
    // An unfinished frame can veto an early stop, but can never count toward confirmed silence.
    if (this.samples && this.energy >= threshold ** 2 * this.samples) quietMs = 0
    return { quietMs, resumed, threshold }
  }
}
