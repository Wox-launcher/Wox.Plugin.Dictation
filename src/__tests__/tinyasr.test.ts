import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Downloads, models } from "../downloads"
import { tinyAsrModelForPath } from "../tinyasr-models"
import { TinyAsrTranscript } from "../tinyasr-transcript"

test("streaming revisions replace provisional words and preserve Chinese and Latin word boundaries", () => {
  const text = new TinyAsrTranscript()
  text.apply([{ type: "partial", open: [{ text: "打" }], tail: [{ text: "卡", join: true }] }])
  expect(text.visible).toBe("打卡")
  expect(text.committed).toBe("")
  text.apply([{ type: "commit", words: [{ text: "打" }, { text: "开", join: true }, { text: "GitHub" }] }, { type: "eou" }, { type: "partial", open: [{ text: "项目" }], tail: [] }])
  expect(text.visible).toBe("打开 GitHub 项目")
  expect(text.committed).toBe("打开 GitHub")
  text.apply([{ type: "commit", words: [{ text: "页面。" }] }])
  expect(text.visible).toBe("打开 GitHub 页面。")
  expect(text.committed).toBe(text.visible)
  text.apply([{ type: "replace", words: [{ text: "完成。" }] }])
  expect(text.committed).toBe("完成。")
})

test("a corrupted TinyASR module cannot publish a model or leave a partial installation", async () => {
  const root = await mkdtemp(join(tmpdir(), "tinyasr-download-"))
  const downloads = new Downloads(root)
  const model = models.find(item => item.kind === "tinyAsr")!
  const fetch = jest.spyOn(global, "fetch").mockResolvedValue(new Response("invalid wasm"))
  try {
    await expect(downloads.installModel(model, new AbortController().signal, () => {})).rejects.toThrow("integrity mismatch")
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/tinyasr\.wasm$/), expect.anything())
    expect(await downloads.ready(model)).toBe(false)
    expect(await readdir(join(root, "models"))).toEqual([])
  } finally {
    fetch.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test.each([
  ["tinyasr-en-v10", "en", "en-ru-uk.tzf"],
  ["tinyasr-zh-hans-v10", "zh-Hans", "zh.tzf"]
])("the installed %s directory selects its own weights and streaming language", (id, language, weights) => {
  const model = models.find(item => item.id === id)!
  const downloads = new Downloads("cache")
  expect(tinyAsrModelForPath(downloads.modelPath(model))).toMatchObject({ id, language, weights })
})

test("an unknown model never falls back to the wrong language", () => {
  expect(() => tinyAsrModelForPath(join("models", "unknown"))).toThrow("Unknown TinyASR model")
})

test("a pause qualifies only after seven seconds of pending speech and native commits reset the clock", () => {
  const text = new TinyAsrTranscript()
  const partial = { type: "partial" as const, open: [{ text: "preview" }], tail: [] }
  text.push(16000 * 12, [])
  text.push(320, [partial])
  expect(text.canSplit).toBe(false)
  text.push(16000 * 7 - 1, [partial])
  expect(text.canSplit).toBe(false)
  text.push(1, [{ type: "eou" }])
  expect(text.canSplit).toBe(true)
  text.push(320, [{ type: "commit", words: [{ text: "First." }] }, partial])
  expect(text.nativeCommits).toBe(1)
  expect(text.canSplit).toBe(false)
  text.push(16000 * 7, [])
  expect(text.canSplit).toBe(true)
  text.push(320, [{ type: "partial", open: [], tail: [] }])
  expect(text.canSplit).toBe(false)
  expect(text.committed).toBe("First.")
})

test("independent final passes keep earlier segments and discard provisional revisions", () => {
  const text = new TinyAsrTranscript()
  text.push(16000, [{ type: "partial", open: [{ text: "错误" }], tail: [] }])
  text.apply([{ type: "commit", words: [{ text: "第一句。" }] }])
  expect(text.audioMs).toBe(1000)
  text.seal()
  expect(text.audioMs).toBe(0)
  expect(text.canSplit).toBe(false)
  text.push(320, [{ type: "partial", open: [], tail: [{ text: "接着" }] }])
  expect(text.visible).toBe("第一句。接着")
  expect(text.committed).toBe("第一句。")
  text.apply([
    { type: "commit", words: [{ text: "临时" }] },
    { type: "replace", words: [{ text: "第二句。" }] }
  ])
  text.seal()
  text.apply([{ type: "commit", words: [{ text: "第三句。" }] }])
  expect(text.committed).toBe("第一句。第二句。第三句。")
  expect(text.segments).toBe(2)
})

test("English boundaries keep intentional repetition and word joins inside each segment", () => {
  const text = new TinyAsrTranscript()
  text.apply([{ type: "commit", words: [{ text: "Repeat." }] }])
  text.seal()
  text.apply([{ type: "partial", open: [{ text: "Repeat." }], tail: [{ text: "Okay?" }] }])
  expect(text.visible).toBe("Repeat. Repeat. Okay?")
  text.apply([{ type: "replace", words: [{ text: "Repeat." }, { text: "Done" }, { text: "!", join: true }] }])
  expect(text.committed).toBe("Repeat. Repeat. Done!")
})
