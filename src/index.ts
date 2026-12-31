import { ModelManager } from "./modelManager"
import { modelPage, type PageAPI } from "./modelPage"
import { actionIcons } from "./actionIcons"
import type { Context, Plugin, PublicAPI, Query, RestoreQueryResultRequest, Result, WoxImage } from "@wox-launcher/wox-plugin"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { Downloads, exists, models } from "./downloads"
import { Engine, type Device } from "./engine"
import { Store, type Action, type History } from "./store"
import { DictationWindow } from "./window"
import { Controller, type DictationAPI } from "./controller"

let api: DictationAPI, store: Store, engine: Engine, controller: Controller
let manager: ModelManager
let visibleModel: { ctx: Context; ids: Map<string, string> } | undefined
const icon = { ImageType: "relative" as const, ImageData: "images/app.svg" }

// All UI entry points share failure reporting, including restored results.
function guarded(ctx: Context, work: () => Promise<void>): () => Promise<void> {
  return async () => {
    try {
      await work()
    } catch (error) {
      await api.ShowToastMsg(ctx, { Message: String(error) })
    }
  }
}
function historyResult(ctx: Context, item: History): Result {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  const group = item.timestamp >= today.getTime() ? "today" : item.timestamp >= yesterday.getTime() ? "yesterday" : "history"
  return {
    Title: [...item.content].slice(0, 80).join(""),
    SubTitle: new Date(item.timestamp).toLocaleString(),
    Icon: icon,
    IdentityKey: `history:${item.id}`,
    Restore: {
      Data: { kind: "history", historyId: item.id },
      Dynamic: false
    },
    Score: item.timestamp,
    Group: `i18n:plugin_dictation_group_${group}`,
    GroupScore: group === "today" ? 90 : group === "yesterday" ? 80 : 70,
    Preview: { PreviewType: "text", PreviewData: item.originalContent ? `${item.content}\n\nOriginal transcript:\n${item.originalContent}` : item.content },
    Actions: [
      {
        Name: "Copy",
        Icon: actionIcons.copy,
        Action: guarded(ctx, async () => {
          await api.Copy(ctx, { type: "text", text: item.content })
        })
      },
      {
        Name: "Delete",
        Icon: actionIcons.delete,
        Action: guarded(ctx, async () => {
          await store.deleteHistory(item.id)
          await api.RefreshQuery(ctx, { PreserveSelectedIndex: true })
        })
      }
    ]
  }
}
function actionResult(action: Action, selection = ""): Result {
  const restorable = !selection && !action.disabled && !action.prompt.includes("{wox:selected_text}")
  return {
    Title: `Start ${action.name}`,
    SubTitle: action.output === "input" ? "Offline recognition" : `Offline recognition • ${action.output}`,
    Icon: icon,
    IdentityKey: restorable ? `action:${action.id}` : undefined,
    Restore: restorable ? { Data: { kind: "action", actionId: action.id }, Dynamic: false } : undefined,
    Actions: [{
      Name: "Start dictation",
      Icon: actionIcons.mic,
      Action: context => guarded(context, () => controller.start(action, { selection }))()
    }]
  }
}
function row(ctx: Context, title: string, subtitle: string, work: () => Promise<void>, actionIcon: WoxImage = actionIcons.open): Result {
  return { Title: title, SubTitle: subtitle, Icon: icon, Actions: [{ Name: title, Icon: actionIcon, Action: guarded(ctx, work) }] }
}

async function modelResult(ctx: Context, model: (typeof models)[number], id: string): Promise<Result> {
  const ready = manager.ready(model)
  const active = manager.selected(model)
  const transfer = manager.transfer?.model === model ? manager.transfer : undefined
  const subtitle = transfer ? transfer.cancelling ? "Cancelling…" : transfer.status || "Starting download…"
    : ready ? "Downloaded • select to use" : manager.errors.get(model.id) || `${model.size} MB • download speech model`
  const result = row(ctx, model.name, subtitle, async () => {
    if (transfer) manager.cancel(model)
    else if (ready) await manager.change(model, "select")
    else await manager.start(model)
  }, ready ? actionIcons.check : actionIcons.download)
  if (transfer) result.Actions![0].Name = "Cancel download"
  result.Id = id
  result.IdentityKey = `model:${model.id}`
  result.Restore = {
    Data: { kind: "model", modelId: model.id },
    Dynamic: true,
    ExcludeFromHomepage: true
  }
  result.Tails = ready && store.settings.model === model.id ? [{ Type: "text", Text: "Selected", TextCategory: "success" }] : []
  result.Actions![0].PreventHideAfterAction = true
  if (ready && (!active || manager.count === 1)) result.Actions!.push({
    Name: "Delete downloaded model",
    Icon: actionIcons.delete,
    PreventHideAfterAction: true,
    Action: guarded(ctx, async () => {
      if (manager.count !== 1) return manager.change(model, "delete")
      await api.UpdateResult(ctx, {
        Id: id, SubTitle: "Deleting the last model requires another download before dictation can resume.",
        Actions: [
          { Name: "Cancel", PreventHideAfterAction: true, Action: guarded(ctx, () => api.RefreshQuery(ctx, { PreserveSelectedIndex: true })) },
          { Name: "Delete last model", Icon: actionIcons.delete, PreventHideAfterAction: true, Action: guarded(ctx, () => manager.change(model, "delete", true)) }
        ]
      })
    })
  })
  return result
}

async function updateModel(model: (typeof models)[number]): Promise<void> {
  const visible = visibleModel
  const id = visible?.ids.get(model.id)
  if (!visible || !id) return
  const result = await modelResult(visible.ctx, model, id)
  if (visibleModel !== visible) return
  await api.UpdateResult(visible.ctx, { Id: id, Title: result.Title, SubTitle: result.SubTitle, Tails: result.Tails, Actions: result.Actions })
}

export const plugin: Plugin = {
  init: async (ctx, params) => {
    const hostAPI = params.API as DictationAPI
    if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Dictation requires Node.js 22 or later")
    if (typeof hostAPI.CreateWindow !== "function" || typeof hostAPI.OnHotkey !== "function" || typeof hostAPI.Paste !== "function")
      throw new Error("This version of Wox does not support dictation. Please update Wox.")
    api = hostAPI
    store = new Store(api, ctx)
    await store.load()
    engine = new Engine(new Downloads(await api.GetCacheFolder(ctx)), params.PluginDirectory)
    const view = new DictationWindow(api, ctx)
    controller = new Controller(api, ctx, store, engine, view)
    manager = new ModelManager(controller, engine, store, progress => {
      const visible = visibleModel
      if (!visible) return
      if (progress) {
        const id = visible.ids.get(progress.model.id)
        if (id) void api.UpdateResult(visible.ctx, { Id: id, SubTitle: progress.status }).catch(() => {})
      } else {
        void Promise.all(models.map(updateModel)).catch(() => {})
      }
    }, async () => {
      const lease = await api.AcquireKeepAlive(ctx, { Reason: "Downloading a recognition model" })
      if (!lease.Success) throw new Error(lease.ErrMsg)
      return async () => {
        await api.ReleaseKeepAlive(ctx, { LeaseID: lease.LeaseID }).catch(() => {})
      }
    })
    const pageAPI = api as DictationAPI & PageAPI
    const pageRegistration = await pageAPI.RegisterSettingPage(ctx, { Key: "models", OnOpen: context => modelPage(context, api, manager) })
    if (!pageRegistration.Success) throw new Error(pageRegistration.ErrMsg || "Unable to register model settings")
    await api.OnGetDynamicSetting(ctx, (async (_context: Context, key: string) => {
      if (key === "inputDevice") {
        let available: Device[] = []
        const runtimeReady = await exists(join(engine.downloads.runtimePath(), ".complete"))
        if (runtimeReady) {
          const discovery = new Engine(engine.downloads, params.PluginDirectory)
          try {
            await discovery.prepare(new AbortController().signal, () => {})
            available = await discovery.request<Device[]>("devices", {}, 10000)
          } catch (error) {
            await api.Log(ctx, "Warning", `Could not list microphones: ${String(error)}`).catch(() => {})
          } finally {
            discovery.dispose()
          }
        }
        const selected = store.settings.inputDevice || ""
        const options = [{ Label: "i18n:plugin_dictation_system_default", Value: "" }, ...available.map(device => ({ Label: device.name, Value: device.deviceId }))]
        if (selected && !available.some(device => device.deviceId === selected)) options.splice(1, 0, { Label: `Unavailable: ${selected}`, Value: selected })
        return {
          Type: "select", IsPlatformSpecific: true, DisabledInPlatforms: [],
          Value: { Key: "inputDevice", Label: "i18n:plugin_dictation_input_device", Tooltip: runtimeReady ? "i18n:plugin_dictation_input_device_tooltip" : "i18n:plugin_dictation_input_device_requires_model", DefaultValue: "", Options: options }
        }
      }
      if (key === "dictionary" && (store.actions[0].aiRefineEnabled ?? store.settings.defaultAIRefineEnabled === "true")) {
        return {
          Type: "table", IsPlatformSpecific: false, DisabledInPlatforms: [],
          Value: { Key: "dictionary", DefaultValue: "[]", Title: "i18n:plugin_dictation_dictionary", Tooltip: "i18n:plugin_dictation_dictionary_tooltip", MaxHeight: 260,
            Columns: [{ Key: "phrase", Label: "i18n:plugin_dictation_dictionary_phrase", Type: "text", TextMaxLines: 1, Validators: [{ Type: "not_empty", Value: {} }] }] }
        }
      }
      return {} as never
    }) as unknown as Parameters<PublicAPI["OnGetDynamicSetting"]>[1])
    await api.OnUnload(ctx, async () => {
      controller.cancelDownload()
      controller.cancelWarmup()
      await controller.cancel()
      controller.cancelWarmup()
      engine.dispose("plugin unload")
      await Promise.all([view.destroy(), store.flushHistory()])
    })
    await api.OnSettingChanged(ctx, async (_context, key, value) => {
      try {
        store.changed(key, value)
        if (key === "model") manager.notify()
        if ((key === "model" || key === "inputDevice" || key === "keepMicrophoneReady") && controller.state === "idle") {
          controller.cancelWarmup()
          engine.dispose(`${key} changed`)
          controller.warmup()
        }
      } catch (error) {
        await api.ShowToastMsg(ctx, { Message: String(error) })
      }
    })
    const hotkeys = await api.OnHotkey(ctx, { Callback: (context, event) => guarded(context, () => controller.onHotkey(event))() })
    if (!hotkeys.Success) throw new Error(hotkeys.ErrMsg || "Unable to subscribe to hotkeys")
    await api.OnDeepLink(ctx, async (context, data) => {
      await guarded(context, async () => {
        if (data.command === "stop") await controller.stop()
        else if (data.command === "cancel") await controller.cancel()
        else if (data.command === "start") await controller.start(store.actions[0])
      })()
    })
    const registration = await api.RegisterPluginTool(ctx, {
      Tool: {
        Name: "search_history",
        Description: "Search saved dictation transcripts without opening UI",
        InputSchema: { type: "object", properties: { search: { type: "string" } }, additionalProperties: false },
        OutputSchema: { type: "object", properties: { entries: { type: "array", items: { type: "object" } } }, required: ["entries"] },
        Annotations: { ReadOnly: true, Destructive: false, Idempotent: true, RequiresUI: false }
      },
      Handler: async (_context, input) => ({ Output: { entries: store.history.filter(h => h.content.toLowerCase().includes(String(input.Arguments.search || "").toLowerCase())).slice(0, 20) } })
    })
    if (registration.Error) throw new Error(registration.Error.Message)
    controller.warmup()
    void view.prepare().catch(error => api.Log(ctx, "Warning", `Could not prepare dictation window: ${String(error)}`).catch(() => {}))
  },
  query: async (ctx: Context, query: Query) => {
    visibleModel = undefined
    if (query.Type === "selection") {
      if (query.Selection?.Type !== "text" || !query.Selection.Text?.trim()) return { Results: [] }
      return {
        Results: store.actions
          .filter(action => action.type === "custom" && !action.disabled)
          .map(action => actionResult(action, query.Selection.Text))
      }
    }
    const search = [query.Command, query.Search].filter(Boolean).join(" ").trim()
    if (search === "model") {
      await manager.refresh()
      const visible = { ctx, ids: new Map(models.map(model => [model.id, randomUUID()])) }
      visibleModel = visible
      return { Results: await Promise.all(models.map(model => modelResult(ctx, model, visible.ids.get(model.id)!))) }
    }
    if (!search) {
      const selected = models.find(model => model.id === store.settings.model) || models[0]
      if (!(await engine.downloads.ready(selected))) {
        const result = row(ctx, "Download an offline speech model first", "Press Enter to choose a model", () =>
          api.ChangeQuery(ctx, { QueryType: "input", QueryText: "dictate model " }))
        result.Actions![0].PreventHideAfterAction = true
        return { Results: [result] }
      }
    }
    if (!search && !store.history.length) return { Results: [{ Title: "i18n:plugin_dictation_history_empty_title", SubTitle: "i18n:plugin_dictation_history_empty_subtitle", Icon: icon }] }
    return { Results: store.history.filter(h => `${h.content} ${h.originalContent || ""}`.toLowerCase().includes(search.toLowerCase())).map(h => historyResult(ctx, h)) }
  },
  restoreQueryResult: async (ctx: Context, request: RestoreQueryResultRequest): Promise<Result | null> => {
    const kind = request.Data?.kind
    if (kind === "history" || request.Data?.historyId || request.IdentityKey.startsWith("history:")) {
      const historyId = request.Data?.historyId || request.IdentityKey.slice("history:".length)
      const item = store.history.find(h => h.id === historyId)
      return item ? historyResult(ctx, item) : null
    }
    if (kind === "model" || request.Data?.modelId || request.IdentityKey.startsWith("model:")) {
      await manager.refresh()
      const modelId = request.Data?.modelId || request.IdentityKey.slice("model:".length)
      const model = models.find(m => m.id === modelId)
      return model ? modelResult(ctx, model, randomUUID()) : null
    }
    if (kind === "action" || request.Data?.actionId || request.IdentityKey.startsWith("action:")) {
      const actionId = request.Data?.actionId || request.IdentityKey.slice("action:".length)
      const action = store.actions.find(a => a.id === actionId && !a.disabled && !a.prompt.includes("{wox:selected_text}"))
      return action ? actionResult(action) : null
    }
    return null
  }
}
