Full local dictation for Wox

![](./screenshot.png)

https://github.com/user-attachments/assets/81115486-d610-44a5-b3f9-2a425946d51f

# Install

`wpm install dictation`

## Model management

Model management requires Wox 2.5.5 or later. In plugin settings, choose **Recognition model → Manage**. Downloads continue when you close the dialog while Wox and the plugin are running. You can cancel a download or retry a failed one. Select a downloaded model to use it. Switch to another installed model before deleting your current one. Deleting the last model requires confirmation and leaves dictation unavailable until you download another model.

## TinyASR

Run `dictate model`, download **TinyASR · English** or **TinyASR · 简体中文**, then select the downloaded model. Each model uses a fixed recognition language. Switch languages in the same menu. The model download includes the [TinyASR WebAssembly engine](https://github.com/dkaraush/tinyasr) and [model weights and voice activity detector](https://huggingface.co/TelegramMessenger/TinyASR). Recognition runs locally. The plugin still uses its shared audio runtime for capture and resampling.
