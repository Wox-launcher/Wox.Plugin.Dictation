import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import ts from "typescript"

// Run the production capture code in the temporary directory with each test's simulated audio backend.
export async function compileCaptureWorker(root: string, prelude = ""): Promise<string> {
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
  for (const name of ["capture-tail", "engine-worker"]) {
    const source = await readFile(join(process.cwd(), "src", name + ".ts"), "utf8")
    const code = ts.transpileModule(source, { compilerOptions }).outputText
    await writeFile(join(root, name + ".js"), (name === "engine-worker" ? prelude : "") + code)
  }
  return join(root, "engine-worker.js")
}
