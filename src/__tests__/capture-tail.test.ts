import { CaptureTail } from "../capture-tail"

const audio = (ms: number, amplitude: number) => new Float32Array(ms * 16).fill(amplitude)

test.each([73, 160, 512, 4096])("estimates the same background level with %i-sample callbacks", size => {
  const tail = new CaptureTail()
  const input = new Float32Array([...audio(300, 0.005), ...audio(600, 0.06), ...audio(100, 0.005)])
  for (let i = 0; i < input.length; i += size) tail.observe(input.subarray(i, i + size))
  const release = tail.check()
  expect(release.threshold).toBeCloseTo(0.0075, 5)
  expect(release.quietMs).toBe(100)
  tail.observe(audio(20, 0.006))
  expect(tail.check().quietMs).toBe(120)
  tail.observe(audio(10, 0.009))
  expect(tail.check().resumed).toBe(true)
  expect(tail.check().quietMs).toBe(0)
  expect(tail.check().threshold).toBeCloseTo(0.0075, 5)
})

test("short, changing or low-contrast signals cannot raise the gate over a soft ending", () => {
  for (const [duration, floor, voice] of [
    [100, 0.005, 0.05],
    [600, 0.005, 0.01],
    [600, 0, 0.05]
  ]) {
    const tail = new CaptureTail()
    tail.observe(audio(duration, voice))
    tail.observe(audio(60, floor))
    tail.observe(audio(200, 0.005))
    expect(tail.check()).toMatchObject({ threshold: 0.003, quietMs: 0 })
  }
})

test("loud background has a capped threshold and never reclassifies sustained speech as silence", () => {
  const tail = new CaptureTail()
  tail.observe(audio(800, 0.1))
  tail.observe(audio(200, 0.02))
  expect(tail.check()).toMatchObject({ threshold: 0.012, quietMs: 0 })
  tail.observe(audio(240, 0.02))
  expect(tail.check().quietMs).toBe(0)
})

test("only complete quiet frames count, and a partial loud frame blocks a short tail", () => {
  const tail = new CaptureTail()
  tail.observe(audio(50, 0.05))
  tail.observe(audio(65, 0))
  expect(tail.check().quietMs).toBe(60)
  tail.observe(audio(1, 0.04))
  expect(tail.check().quietMs).toBe(0)
  tail.observe(audio(4, 0))
  expect(tail.check().resumed).toBe(true)
})

test("a long pause preserves the earlier sound but an entirely silent recording is uncertain", () => {
  for (const voice of [false, true]) {
    const tail = new CaptureTail()
    if (voice) tail.observe(audio(100, 0.05))
    tail.observe(audio(3000, 0))
    expect(tail.heardSound).toBe(voice)
    expect(tail.check().quietMs).toBeGreaterThanOrEqual(200)
  }
})

test("continuous speech can establish a stable floor after release", () => {
  const tail = new CaptureTail()
  tail.observe(audio(2500, 0.05))
  expect(tail.check()).toMatchObject({ threshold: 0.003, quietMs: 0 })
  tail.observe(audio(120, 0.005))
  expect(tail.check()).toMatchObject({ quietMs: 120, resumed: false })
  tail.observe(audio(10, 0.05))
  tail.observe(audio(120, 0.005))
  expect(tail.check()).toMatchObject({ quietMs: 120, resumed: true })
})

test("streaming pause checks use the ambient level and leave the release detector untouched", () => {
  const tail = new CaptureTail()
  tail.observe(audio(900, 0.05))
  tail.observe(audio(170, 0.005))
  expect(tail.hasPause(180)).toBe(false)
  tail.observe(audio(10, 0.005))
  expect(tail.hasPause(180)).toBe(true)
  tail.observe(audio(1, 0.05))
  expect(tail.hasPause(180)).toBe(false)
  tail.observe(audio(19, 0.05))
  tail.observe(audio(120, 0.005))
  expect(tail.check()).toMatchObject({ resumed: false, quietMs: 120 })
})

test("a steady low voice without background contrast never becomes a segmentation pause", () => {
  const tail = new CaptureTail()
  tail.observe(audio(900, 0.006))
  expect(tail.hasPause(180)).toBe(false)
  tail.observe(audio(180, 0))
  expect(tail.hasPause(180)).toBe(true)
})
