import type { Controller } from "./controller"
import { models, type Model } from "./downloads"
import type { Engine } from "./engine"
import type { Store } from "./store"

type Transfer = { model: Model; status: string; cancelling: boolean }

// The plugin owns transfers. Closing a page removes only its listener.
export class ModelManager {
  transfer?: Transfer
  readonly errors = new Map<string, string>()
  private listeners = new Set<() => void>()
  private installed = new Set<string>()
  private scan = 0

  constructor(
    private controller: Controller,
    private engine: Engine,
    private store: Store,
    private updateQuery: (progress?: Transfer) => void,
    private keepAlive: () => Promise<() => Promise<void>>
  ) {
    controller.onStateChange = () => this.notify()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    listener()
    return () => this.listeners.delete(listener)
  }

  notify(): void {
    for (const listener of this.listeners) listener()
  }

  get busy(): boolean {
    return this.controller.state !== "idle" || this.controller.changingModel
  }

  get count(): number {
    return this.installed.size
  }

  ready(model: Model): boolean {
    return this.installed.has(model.id)
  }

  selected(model: Model): boolean {
    return this.ready(model) && this.store.settings.model === model.id
  }

  // A slow scan from a previous visit must not overwrite a completed transfer.
  async refresh(): Promise<void> {
    const scan = ++this.scan
    const installed = await Promise.all(models.map(model => this.engine.downloads.ready(model)))
    if (scan === this.scan) {
      this.installed = new Set(models.filter((_, index) => installed[index]).map(model => model.id))
      this.notify()
    }
  }

  async start(model: Model): Promise<void> {
    if (this.transfer) return
    if (this.ready(model) || this.controller.changingModel) return
    this.errors.delete(model.id)
    const transfer: Transfer = { model, status: "", cancelling: false }
    this.transfer = transfer
    this.notify()
    this.updateQuery()
    // Acquire while the initiating click is still an interactive host callback.
    try {
      const release = await this.keepAlive()
      void this.run(transfer).finally(release)
    } catch (error) {
      this.transfer = undefined
      this.errors.set(model.id, String(error))
      this.notify()
      this.updateQuery()
    }
  }

  private async run(transfer: Transfer): Promise<void> {
    const { model } = transfer
    try {
      if (transfer.cancelling) return
      await this.controller.download(model.id, status => {
        if (this.transfer !== transfer || transfer.cancelling || status === transfer.status) return
        transfer.status = status
        this.notify()
        this.updateQuery(transfer)
      })
    } catch (error) {
      if (!transfer.cancelling) this.errors.set(model.id, String(error))
    } finally {
      await this.refresh().catch(error => this.errors.set(model.id, String(error)))
      this.transfer = undefined
      if (this.ready(model)) this.controller.warmup()
      this.notify()
      this.updateQuery()
    }
  }

  cancel(model: Model): void {
    if (this.transfer?.model !== model || this.transfer.cancelling) return
    this.transfer.cancelling = true
    this.controller.cancelDownload()
    this.notify()
    this.updateQuery()
  }

  // Keep the idle check and the recording guard paired across asynchronous disk and setting writes.
  async change(model: Model, action: "select" | "delete", confirmedLast = false): Promise<void> {
    if (this.busy) throw new Error("Stop dictation before changing models")
    this.controller.changingModel = true
    this.notify()
    try {
      await this.refresh()
      if (!this.ready(model)) throw new Error("Download this model first")
      if (action === "delete") {
        if (this.count > 1 && this.selected(model)) throw new Error("Switch to another model before deleting this one")
        if (this.count === 1 && !confirmedLast) throw new Error("Confirm deletion of the last model")
      }
      this.controller.cancelWarmup()
      this.engine.dispose("model " + action)
      if (action === "select") {
        await this.store.set("model", model.id)
      } else {
        await this.engine.downloads.removeModel(model)
        this.scan++
        this.installed.delete(model.id)
        if (this.store.settings.model === model.id) await this.store.set("model", "")
      }
    } finally {
      this.controller.changingModel = false
      this.controller.warmup()
      this.notify()
      this.updateQuery()
    }
  }
}
