import { fork } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileCaptureWorker } from "../testing/capture-worker"

test.each(["senseVoice", "tinyAsr"])("%s reports finalization costs without leaking provisional or final text", async kind => {
  const root = await mkdtemp(join(tmpdir(), "dictation-asr-timing-"))
  try {
    const modules = join(root, "node_modules")
    await mkdir(join(modules, "sherpa-onnx-node"), { recursive: true })
    await mkdir(join(modules, "node-cpal"), { recursive: true })
    await writeFile(join(modules, "sherpa-onnx-node", "index.js"), `
      exports.OfflineRecognizer = { createAsync: async () => ({
        createStream: () => ({ acceptWaveform() {} }),
        decodeAsync: async () => { await new Promise(resolve => setTimeout(resolve, 20)); return { text: 'private transcript' } }
      }) };
      exports.Vad = class {
        constructor() { this.ready = false }
        acceptWaveform() { this.ready = true }
        isEmpty() { return !this.ready }
        front() { return { samples: new Float32Array(512) } }
        pop() { this.ready = false }
        flush() {}
      };
      exports.LinearResampler = class { resample(samples) { return samples } };
    `)
    await writeFile(join(modules, "node-cpal", "index.js"), `
      exports.convenience = {
        getDefaultInputDevice: () => ({ deviceId: 'mic' }),
        getDefaultInputConfig: () => ({ sampleRate: 16000, channels: 1 }),
        createInputStream: async options => {
          setTimeout(() => {
            if ("${kind}" === "tinyAsr") {
              options.onData(new Float32Array(128000).fill(0.05));
              options.onData(new Float32Array(2880));
              options.onData(new Float32Array(320));
            } else options.onData(new Float32Array(512));
          }, 20);
          return { close: async () => {} };
        }
      };
    `)
    await writeFile(
      join(root, "tinyasr-worker.js"),
      `
      const { parentPort } = require('node:worker_threads')
      parentPort.postMessage({ ready: true })
      let samples = 0, segments = 0
      parentPort.on('message', data => {
        if (data instanceof Float32Array) {
          samples += data.length
          parentPort.postMessage({ partial: "private preview" })
        }
        if (data === "pause") {
          parentPort.postMessage({ segment: ++segments, audioMs: samples / 16, finishMs: 101 })
          samples = 0
        }
        if (data === "finish") {
          setTimeout(() => parentPort.postMessage({ text: "private transcript", finishMs: 12, segments, nativeCommits: 0, tailAudioMs: samples / 16 }), 25)
        }
      })
    `
    )
    const worker = await compileCaptureWorker(root)
    const child = fork(worker, [], { env: { ...process.env, DICTATION_RUNTIME: root }, stdio: ["ignore", "ignore", "ignore", "ipc"] })
    try {
      type Message = { id?: number; event?: string; data?: unknown; error?: string; result?: { text: string } }
      const messages: Message[] = []
      child.on("message", (message: Message) => messages.push(message))
      const waitFor = async (predicate: (message: Message) => boolean) => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          const found = messages.find(predicate)
          if (found) return found
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        throw new Error("Timed out waiting for worker")
      }
      child.send({ id: 1, method: "start", option: { modelPath: root, kind, keepMicrophoneReady: true, traceId: "timing-test", traceStartedAt: Date.now() } })
      expect((await waitFor(message => message.id === 1)).error).toBeUndefined()
      await waitFor(message => message.event === "partial")
      child.send({ id: 2, method: "stop", option: {} })
      expect((await waitFor(message => message.id === 2)).result).toEqual({ text: "private transcript" })
      const timings = messages.filter(message => message.event === "diagnostic" && String(message.data).includes("session=timing-test")).map(message => String(message.data))
      if (kind === "tinyAsr") {
        const flush = timings.find(line => line.includes("stage=asr_flush_completed"))!
        expect(timings.filter(line => line.includes("stage=asr_segment_completed"))).toEqual([expect.stringContaining("kind=tinyAsr segment=1 audioMs=8180 finishMs=101")])
        expect(flush).toContain("segments=1 nativeCommits=0 tailAudioMs=20")
        const match = flush.match(/waitMs=(\d+) kind=tinyAsr queueMs=(\d+) finishMs=12/)
        expect(match).not.toBeNull()
        expect(Number(match![1])).toBe(Number(match![2]) + 12)
      } else {
        expect(timings.some(line => /stage=asr_segment_completed.*audioMs=\d+ queueMs=\d+ decodeMs=\d+/.test(line))).toBe(true)
        expect(timings.some(line => /stage=asr_flush_completed.*waitMs=\d+ segments=\d+/.test(line))).toBe(true)
      }
      expect(timings.every(line => !line.includes("private"))).toBe(true)
    } finally {
      const exited = new Promise(resolve => child.once("exit", resolve))
      child.kill()
      await exited
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
