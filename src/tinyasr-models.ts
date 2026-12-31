import { basename } from "node:path"

// A weight file may contain several languages, but each streaming session needs one explicit language.
export const tinyAsrModels = [
  {
    id: "tinyasr-zh-hans-v10",
    name: "TinyASR · 简体中文",
    size: 40,
    integrity: "sha256:533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59",
    kind: "tinyAsr",
    weights: "zh.tzf",
    language: "zh-Hans"
  },
  {
    id: "tinyasr-en-v10",
    name: "TinyASR · English",
    size: 36,
    integrity: "sha256:5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
    kind: "tinyAsr",
    weights: "en-ru-uk.tzf",
    language: "en"
  }
] as const

// Downloads stores each model in a directory named after its stable catalog ID.
export function tinyAsrModelForPath(modelPath: string) {
  const id = basename(modelPath)
  const model = tinyAsrModels.find(item => item.id === id)
  if (!model) throw new Error(`Unknown TinyASR model: ${id}`)
  return model
}
