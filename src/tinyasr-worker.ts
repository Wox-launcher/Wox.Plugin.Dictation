/// <reference lib="dom" />
import { tinyAsrModelForPath } from "./tinyasr-models"
import { TinyAsrTranscript } from "./tinyasr-transcript"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parentPort, workerData } from "node:worker_threads"

// The pinned single-threaded SIMD module runs here so its full-context passes never block microphone callbacks.
interface TinyAsr {
  memory: WebAssembly.Memory
  tinyasr_alloc(size: number): number
  tinyasr_dealloc(pointer: number, size: number): void
  tinyasr_load(model: number, bytes: number, vad: number, vadBytes: number, error: number, capacity: number): number
  tinyasr_clock(): number
  tinyasr_session_new(model: number, language: number, clock: number, beam: number, lowCpu: number, error: number, capacity: number): number
  tinyasr_session_push(session: number, pcm: number, count: number): number
  tinyasr_session_finish(session: number): number
  tinyasr_session_free(session: number): void
}

const port = parentPort!
const config = tinyAsrModelForPath(workerData)
const binary = readFileSync(join(workerData, "tinyasr.wasm"))
const api = new WebAssembly.Instance(new WebAssembly.Module(binary), { env: { now: () => performance.now() / 1000 } }).exports as unknown as TinyAsr

// Allocations can grow the WASM memory, invalidating any previously created views.
function copy(bytes: Uint8Array): number {
  const pointer = api.tinyasr_alloc(bytes.length)
  new Uint8Array(api.memory.buffer, pointer, bytes.length).set(bytes)
  return pointer
}

function readString(pointer: number): string {
  const memory = Buffer.from(api.memory.buffer)
  return memory.toString("utf8", pointer, memory.indexOf(0, pointer))
}

// The module copies the weights during load. Keep the model handle for the lifetime of this worker.
function loadModel(): number {
  const weights = readFileSync(join(workerData, config.weights))
  const vad = readFileSync(join(workerData, "silero_vad.onnx"))
  const asr = copy(weights),
    detector = copy(vad)
  const handle = api.tinyasr_load(asr, weights.length, detector, vad.length, errorBuffer, 512)
  api.tinyasr_dealloc(asr, weights.length)
  api.tinyasr_dealloc(detector, vad.length)
  if (!handle) throw new Error(readString(errorBuffer) || "TinyASR model load failed")
  return handle
}

const errorBuffer = api.tinyasr_alloc(512)
const model = loadModel()
const language = copy(Buffer.from(config.language + "\0"))
let session = 0
let transcript = new TinyAsrTranscript()

// Keep the loaded model and reset only the decoder. Sentence ends and finish always use beam 4.
function openSession(live: boolean): void {
  session = api.tinyasr_session_new(model, language, api.tinyasr_clock(), 4, live ? 1 : 0, errorBuffer, 512)
  if (!session) throw new Error(readString(errorBuffer) || "TinyASR session creation failed")
}

// The final pass can revise the entire open segment. Never seal the provisional text.
function closeSession(finish: boolean): number {
  const started = performance.now()
  if (finish) transcript.apply(JSON.parse(readString(api.tinyasr_session_finish(session))))
  api.tinyasr_session_free(session)
  session = 0
  return Math.round(performance.now() - started)
}

// FIFO control messages delimit recordings. A pause follows its PCM and precedes the next utterance.
port.on("message", (message: Float32Array | "start" | "start-file" | "pause" | "finish" | "cancel") => {
  if (message === "start" || message === "start-file") {
    if (session) closeSession(false)
    transcript = new TinyAsrTranscript()
    openSession(message === "start")
    return
  }
  if (message === "pause") {
    // TinyASR may already have frozen a sentence. Only split a long, still-open stretch of speech.
    if (!transcript.canSplit) return
    const before = transcript.visible
    const finishMs = closeSession(true)
    const audioMs = transcript.audioMs
    transcript.seal()
    port.postMessage({ segment: transcript.segments, audioMs, finishMs })
    openSession(true)
    if (transcript.visible !== before) port.postMessage({ partial: transcript.visible })
    return
  }
  if (message === "finish" || message === "cancel") {
    const finishMs = closeSession(message === "finish")
    const { committed, segments, nativeCommits, audioMs } = transcript
    port.postMessage({ text: message === "finish" ? committed : "", finishMs, segments, nativeCommits, tailAudioMs: audioMs })
    transcript = new TinyAsrTranscript()
    return
  }
  if (!message.length) return
  const before = transcript.visible
  const pcm = copy(new Uint8Array(message.buffer, message.byteOffset, message.byteLength))
  const events = JSON.parse(readString(api.tinyasr_session_push(session, pcm, message.length)))
  api.tinyasr_dealloc(pcm, message.byteLength)
  transcript.push(message.length, events)
  if (transcript.visible !== before) port.postMessage({ partial: transcript.visible })
})
port.postMessage({ ready: true })
