interface Word {
  text: string
  join?: boolean
}
type RecognitionEvent = { type: "partial"; open: Word[]; tail: Word[] } | { type: "commit" | "replace"; words: Word[] } | { type: "eou" }

// A replacement from the current decoder must never erase earlier, independently finalized segments.
export class TinyAsrTranscript {
  private prefix = ""
  private pendingSamples = 0
  private segmentSamples = 0
  committed = ""
  visible = ""
  segments = 0
  nativeCommits = 0

  get audioMs(): number {
    return Math.round(this.segmentSamples / 16)
  }

  get canSplit(): boolean {
    return this.pendingSamples >= 7 * 16000
  }

  // Count from the first provisional words, excluding leading silence and anything TinyASR already finalized.
  push(samples: number, events: RecognitionEvent[]): void {
    const pending = this.visible !== this.committed
    this.segmentSamples += samples
    const commits = this.apply(events)
    this.nativeCommits += commits
    if (!pending || commits || this.visible === this.committed) this.pendingSamples = 0
    else this.pendingSamples += samples
  }

  // Call only after a final pass. Provisional words must never cross into the next decoder session.
  seal(): void {
    this.prefix = this.committed
    this.visible = this.committed
    this.segments++
    this.segmentSamples = this.pendingSamples = 0
  }

  apply(events: RecognitionEvent[]): number {
    let commits = 0
    for (const event of events) {
      if (event.type === "eou") continue
      if (event.type === "partial") {
        this.visible = this.append(this.append(this.committed, event.open), event.tail)
      } else {
        this.committed = this.append(event.type === "replace" ? this.prefix : this.committed, event.words)
        this.visible = this.committed
        if (event.words.length) commits++
      }
    }
    return commits
  }

  // A new decoder has no preceding word to guide spacing. Inside a segment, preserve the model's join flags.
  private append(text: string, words: Word[]): string {
    for (const word of words) {
      const boundary = text && text === this.prefix
      const join = boundary ? /[\p{Script=Han}。！？…，、：；]$/u.test(text) || /^\p{Script=Han}/u.test(word.text) : word.join
      text += (text && !join ? " " : "") + word.text
    }
    return text
  }
}
