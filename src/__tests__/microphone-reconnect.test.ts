import { fork } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ts from "typescript"

type Message = { id?: number; event?: string; error?: string; data?: unknown }
interface CaptureWorker {
  messages: Message[]
  request(id: number, method: string, option?: object): Promise<Message>
  setMode(mode: string): Promise<void>
  waitFor(predicate: () => boolean): Promise<void>
}

// Exercise the same serialized worker commands used by recording and microphone warmup.
async function withCaptureWorker(run: (worker: CaptureWorker) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "dictation-reconnect-"))
  try {
    const modules = join(root, "node_modules")
    await mkdir(join(modules, "sherpa-onnx-node"), { recursive: true })
    await mkdir(join(modules, "node-cpal"), { recursive: true })
    await writeFile(
      join(modules, "sherpa-onnx-node", "index.js"),
      `
      exports.OfflineRecognizer = { createAsync: async () => ({}) };
      exports.Vad = class { acceptWaveform() {} isEmpty() { return true } flush() {} };
      exports.LinearResampler = class { resample(samples) { return samples } };
    `
    )
    await writeFile(
      join(modules, "node-cpal", "index.js"),
      `
      const fs = require('fs'), path = require('path');
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const mode = () => fs.readFileSync(path.join(process.env.DICTATION_RUNTIME, 'mode'), 'utf8');
      let attempts = 0;
      exports.backend = host => ({
        getDevices: () => mode() === 'missing' ? [] : [{ deviceId: 'wireless' }],
        getDefaultInputDevice: options => {
          if (host !== 'alsa' && options.hostId !== host) throw new Error('incorrect audio host');
          process.send({ event: 'default_used', data: host });
          return { deviceId: host + ':default' };
        },
        getDefaultInputConfig: () => {
          if (mode() === 'alsa-only' && host !== 'alsa') throw new Error('server offline');
          return { sampleRate: 16000, channels: 1 };
        },
        createInputStream: async options => {
          attempts++;
          process.send({ event: 'open_attempt', data: options.deviceId });
          if (mode() === 'com') throw new Error('os error -2147417850');
          if (mode() === 'reconnect' && attempts < 3) throw new Error('device not ready');
          if (mode() === 'pulseaudio-only' && host === 'pipewire') throw new Error('device not ready');
          let failed = false;
          const timer = setInterval(() => {
            if (mode() === 'lost' && !failed) { failed = true; options.onError(new Error('disconnected')); }
            if (!failed && mode() !== 'stall') options.onData(new Float32Array(512));
          }, 20);
          return { close: async () => { clearInterval(timer); process.send({ event: 'closed' }) } };
        }
      });
      exports.convenience = exports.backend('alsa');
    `
    )
    for (const host of ["pipewire", "pulseaudio"]) {
      await writeFile(join(modules, "node-cpal", `backend-${host}.js`), `exports.convenience = require('./index.js').backend('${host}');`)
    }
    const source = await readFile(join(process.cwd(), "src/engine-worker.ts"), "utf8")
    const worker = join(root, "worker.js")
    await writeFile(worker, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText)
    const setMode = (mode: string) => writeFile(join(root, "mode"), mode)
    const child = fork(worker, [], { env: { ...process.env, DICTATION_RUNTIME: root }, stdio: ["ignore", "ignore", "ignore", "ipc"] })
    try {
      const messages: Message[] = []
      child.on("message", (message: Message) => messages.push(message))
      const waitFor = async (predicate: () => boolean) => {
        const deadline = Date.now() + 5000
        while (!predicate()) {
          if (Date.now() > deadline) throw new Error("Timed out waiting for microphone")
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
      const request = async (id: number, method: string, option: object = {}) => {
        child.send({ id, method, option })
        await waitFor(() => messages.some(message => message.id === id))
        return messages.find(message => message.id === id)!
      }
      await run({ request, messages, setMode, waitFor })
    } finally {
      const exited = new Promise(resolve => child.once("exit", resolve))
      child.kill()
      await exited
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("retries reconnects, reopens a failed warm stream, and never switches the chosen microphone", async () => {
  await withCaptureWorker(async ({ request, messages, setMode, waitFor }) => {
    await setMode("reconnect")
    const start = { modelPath: ".", kind: "senseVoice", deviceId: "wireless", keepMicrophoneReady: true }
    expect((await request(1, "start", start)).error).toBeUndefined()
    expect(messages.filter(message => message.event === "open_attempt")).toHaveLength(3)
    await request(2, "cancel", { keepMicrophoneReady: true })
    await setMode("lost")
    await waitFor(() => messages.some(message => message.event === "warning" && String(message.data).includes("disconnected")))
    await setMode("ready")
    expect((await request(3, "start", start)).error).toBeUndefined()
    expect(messages.filter(message => message.event === "open_attempt")).toHaveLength(4)
    expect(messages.filter(message => message.event === "closed")).toHaveLength(1)
    await request(4, "cancel", { keepMicrophoneReady: false })
    await setMode("missing")
    expect((await request(5, "start", start)).error).toContain("MICROPHONE_UNAVAILABLE: Input device wireless:")
    expect(messages.some(message => message.event === "default_used")).toBe(false)
    await setMode("com")
    const before = messages.filter(message => message.event === "open_attempt").length
    expect((await request(6, "start", start)).error).toContain("-2147417850")
    expect(messages.filter(message => message.event === "open_attempt")).toHaveLength(before + 1)
    await setMode("stall")
    expect((await request(7, "start", start)).error).toBeUndefined()
    await request(8, "cancel", { keepMicrophoneReady: true })
    await new Promise(resolve => setTimeout(resolve, 2100))
    const staleAttempts = messages.filter(message => message.event === "open_attempt").length
    expect((await request(9, "start", start)).error).toBeUndefined()
    expect(messages.filter(message => message.event === "open_attempt")).toHaveLength(staleAttempts + 1)
    await request(10, "cancel", { keepMicrophoneReady: false })
  })
})

test("system default uses PipeWire for warmup and falls back through PulseAudio to ALSA", async () => {
  await withCaptureWorker(async ({ request, messages, setMode }) => {
    const start = { modelPath: ".", kind: "senseVoice" }
    const openAttempts = () => messages.filter(message => message.event === "open_attempt").map(message => message.data)

    await setMode("ready")
    expect((await request(1, "warm-microphone")).error).toBeUndefined()
    expect((await request(2, "start", start)).error).toBeUndefined()
    expect(openAttempts()).toEqual(["pipewire:default"])
    await request(3, "cancel")

    await setMode("pulseaudio-only")
    expect((await request(4, "start", start)).error).toBeUndefined()
    expect(openAttempts().slice(1)).toEqual(["pipewire:default", "pulseaudio:default"])
    await request(5, "cancel")

    await setMode("alsa-only")
    expect((await request(6, "start", start)).error).toBeUndefined()
    expect(openAttempts().slice(3)).toEqual(["alsa:default"])
    await request(7, "cancel")
  })
})
