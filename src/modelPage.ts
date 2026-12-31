import type { Context, CreateWoxViewOption, PublicAPI, WoxViewElement, WoxViewSession } from "@wox-launcher/wox-plugin"
import { models } from "./downloads"
import type { ModelManager } from "./modelManager"

// The pinned SDK predates host-mounted WoxView settings pages.
type Page = CreateWoxViewOption & { onMount(session: WoxViewSession): () => void }
export type PageAPI = {
  RegisterSettingPage(ctx: Context, option: { Key: string; OnOpen(ctx: Context): Promise<{ Page: Page }> }): Promise<{ Success: boolean; ErrMsg?: string }>
}

const keys = ["download", "retry", "cancel", "canceling", "starting", "failed", "use", "active", "installed", "remove", "last", "switch", "busy", "available", "confirm"] as const

function label(text: string, color = "$textSecondary"): WoxViewElement {
  return { type: "text", props: { text, style: { color, fontSize: "$fontSm" } } }
}

function button(key: string, text: string, onPress: () => void, disabled = false): WoxViewElement {
  return { type: "button", key, props: { label: text, disabled, variant: "secondary", onPress } }
}

// Reopening reads the current transfer and disk state.
export async function modelPage(ctx: Context, api: PublicAPI, manager: ModelManager): Promise<{ Page: Page }> {
  const translations = await Promise.all(keys.map(async key => [key, await api.GetTranslation(ctx, "plugin_dictation_models_" + key)] as const))
  const t = Object.fromEntries(translations)
  await manager.refresh()
  let message = ""

  function render(session: WoxViewSession): WoxViewElement {
    const children: WoxViewElement[] = []
    if (manager.busy) children.push(label(t.busy))
    if (message) children.push(label(message, "$error"))
    for (const model of models) {
      const active = manager.selected(model)
      const ready = manager.ready(model)
      const transfer = manager.transfer?.model === model ? manager.transfer : undefined
      const error = manager.errors.get(model.id)
      const locked = active && manager.count > 1
      const actions: WoxViewElement[] = []
      const details: WoxViewElement[] = [{ type: "text", props: { text: model.name, style: { fontWeight: "semibold" } } }]
      const change = async (action: "select" | "delete", last = false) => {
        message = ""
        try {
          await manager.change(model, action, last)
        } catch (error) {
          message = String(error)
          session.invalidate()
        }
      }
      let status = t.available
      if (transfer) {
        status = transfer.cancelling ? t.canceling : transfer.status || t.starting
        actions.push(button("cancel", t.cancel, () => manager.cancel(model), transfer.cancelling))
      } else if (ready) {
        status = active ? t.active : t.installed
        if (!active) actions.push(button("select", t.use, () => change("select"), manager.busy))
        if (!locked) {
          const last = manager.count === 1
          // Wox confirms locally. A change in the consequences must reset the armed button.
          const props = {
            icon: "control.delete",
            iconColorMode: "tint" as const,
            style: { color: "$textSecondary" },
            label: t.remove,
            confirmLabel: t.confirm,
            disabled: manager.busy,
            onPress: () => change("delete", last)
          }
          actions.push({ type: "icon-button", key: last ? "delete-last" : "delete", props })
        }
      } else {
        if (error) status = t.failed
        actions.push(button("download", error ? t.retry : t.download, () => manager.start(model), !!manager.transfer))
      }
      details.push(label(model.size + " MB  ·  " + status, active ? "$success" : error ? "$error" : "$textSecondary"))
      if (locked) details.push(label(t.switch))
      if (ready && manager.count === 1) details.push(label(t.last))
      if (transfer) {
        const percent = transfer.status.match(/(\d+)%$/)
        details.push({ type: "progress", props: percent ? { value: Number(percent[1]) / 100 } : { indeterminate: true } })
      }
      if (children.length) children.push({ type: "divider" })
      children.push({
        type: "row",
        key: model.id,
        props: { style: { gap: 10, alignItems: "center", padding: { vertical: 6 } } },
        children: [{ type: "column", props: { style: { gap: 5, flex: 1 } }, children: details }, ...actions]
      })
    }
    return { type: "column", props: { style: { gap: 12 } }, children }
  }
  return {
    Page: {
      render,
      onMount: session => manager.subscribe(() => session.invalidate()),
      onError: error => {
        void api.ShowToastMsg(ctx, { Message: error.message })
      }
    }
  }
}
