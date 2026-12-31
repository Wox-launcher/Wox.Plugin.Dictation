import type { Context, PublicAPI, WoxViewElement, WoxViewSession } from "@wox-launcher/wox-plugin"
import type { Controller } from "../controller"
import type { Engine } from "../engine"
import type { Store } from "../store"
import { models, type Model } from "../downloads"
import { ModelManager } from "../modelManager"
import { modelPage } from "../modelPage"

function fixture() {
  const installed = new Set<Model>()
  const store = {
    settings: { model: "" },
    set: jest.fn(async (_key, value) => {
      store.settings.model = value
    })
  }
  const engine = {
    dispose: jest.fn(),
    downloads: {
      ready: async (model: Model) => installed.has(model),
      removeModel: jest.fn(async (model: Model) => installed.delete(model))
    }
  }
  let report!: (status: string) => void
  let finish!: () => void
  let fail!: (error: Error) => void
  const controller = {
    state: "idle",
    changingModel: false,
    cancelWarmup: jest.fn(),
    warmup: jest.fn(),
    download: jest.fn(
      (_id, progress) =>
        new Promise<void>((resolve, reject) => {
          report = progress
          finish = resolve
          fail = reject
        })
    ),
    cancelDownload: jest.fn(() => fail(new Error("cancelled")))
  }
  const update = jest.fn()
  const release = jest.fn(async () => {})
  const manager = new ModelManager(controller as unknown as Controller, engine as unknown as Engine, store as unknown as Store, update, async () => release)
  async function open() {
    const { Page } = await modelPage({} as Context, { GetTranslation: async (_ctx: Context, key: string) => key.split("_").pop() } as PublicAPI, manager)
    const session = { invalidate: jest.fn() } as unknown as WoxViewSession
    const close = Page.onMount(session)
    const tree = () => Page.render(session)
    function find(node: WoxViewElement, key: string): WoxViewElement | undefined {
      if (node.key === key) return node
      for (const child of node.children || []) {
        const match = find(child as WoxViewElement, key)
        if (match) return match
      }
      return undefined
    }
    return {
      close,
      session,
      tree,
      find: (key: string) => find(tree(), key),
      press: (key: string) => {
        const button = find(tree(), key)
        if ((button?.type !== "button" && button?.type !== "icon-button") || !button.props?.onPress || button.props.disabled) throw new Error(key)
        return button.props.onPress()
      }
    }
  }
  return { open, manager, release, store, installed, controller, update, report: (value: string) => report(value), finish: () => finish(), fail: () => fail(new Error("offline")) }
}
const settled = () => new Promise(resolve => setImmediate(resolve))

test("a new visit attaches to an existing transfer and can cancel and retry", async () => {
  const f = fixture()
  const page = await f.open()
  await page.press("download")
  f.report("45%")
  page.close()
  const calls = jest.mocked(page.session.invalidate).mock.calls.length
  f.report("72%")
  expect(page.session.invalidate).toHaveBeenCalledTimes(calls)
  expect(f.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "72%" }))
  const reopened = await f.open()
  expect(JSON.stringify(reopened.tree())).toContain("72%")
  await f.manager.start(models[1])
  expect(f.release).not.toHaveBeenCalled()
  expect(f.controller.download).toHaveBeenCalledTimes(1)
  await reopened.press("cancel")
  await settled()
  expect(f.manager.errors.size).toBe(0)
  expect(f.release).toHaveBeenCalledTimes(1)
  await reopened.press("download")
  f.fail()
  await settled()
  expect(JSON.stringify(reopened.tree())).toContain("retry")
  await reopened.press("download")
  f.installed.add(models[0])
  f.finish()
  await settled()
  expect(f.store.set).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(3)
  await reopened.press("select")
  expect(f.store.settings.model).toBe(models[0].id)
  reopened.close()
})

test("both entry points share selection protection and last-model confirmation", async () => {
  const f = fixture()
  f.installed.add(models[0]).add(models[1])
  f.store.settings.model = models[0].id
  const page = await f.open()
  await expect(f.manager.change(models[0], "delete", true)).rejects.toThrow(/Switch/)
  for (const state of ["recording", "processing"]) {
    f.controller.state = state
    await expect(f.manager.change(models[1], "select")).rejects.toThrow()
    await expect(f.manager.change(models[1], "delete")).rejects.toThrow()
  }
  f.controller.state = "idle"
  await f.manager.change(models[1], "select")
  await f.manager.change(models[0], "delete")
  await expect(f.manager.change(models[1], "delete")).rejects.toThrow(/Confirm/)
  expect(page.find("delete-last")).toMatchObject({ type: "icon-button", props: { confirmLabel: "confirm" } })
  expect(JSON.stringify(page.tree())).toContain("last")
  expect(f.installed.size).toBe(1)
  await page.press("delete-last")
  expect(f.installed.size).toBe(0)
  expect(f.store.settings.model).toBe("")
  page.close()
})

test("the inactive row delegates confirmation to one icon and only handles confirmed presses", async () => {
  const f = fixture()
  f.installed.add(models[0]).add(models[1])
  f.store.settings.model = models[0].id
  const page = await f.open()
  expect(page.find("delete")).toMatchObject({ type: "icon-button", props: { icon: "control.delete", label: "remove", confirmLabel: "confirm" } })
  expect(page.find("delete-last")).toBeUndefined()
  expect(JSON.stringify(page.tree())).not.toContain("confirm-dialog")
  f.controller.state = "recording"
  expect(page.find("delete")?.props).toMatchObject({ disabled: true })
  f.controller.state = "idle"
  await page.press("delete")
  expect(f.installed).toEqual(new Set([models[0]]))
  expect(f.store.settings.model).toBe(models[0].id)
  page.close()
})
