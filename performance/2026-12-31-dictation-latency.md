# Time to start and paste on macOS

Skip the exit transition for automatic insertion, keep the native hide acknowledgement, and save history independently. Open the input stream during media lookup after permission is granted. Use the shorter tail only after sustained quiet on a healthy stream.

## Paired replay

On an Apple M3 Max running macOS 27.3 arm64 and Node 26.4, compare fc82ee8 with the local TinyASR integration before and after the latency changes. Compile both with the project's TypeScript configuration. Run a fresh controller, window, engine child and preloaded TinyASR worker per trial. Disable AI, sound and microphone standby. Use a simulated device that opens in 90 ms and supplies mono float PCM at 16 kHz in real-time 20 ms frames. Simulate a media lookup returning no playback after 82 ms, a 13 ms settings write and immediate window and paste acknowledgements.

Use one short and one longer synthesized sentence per language (Mandarin and English, about 1.5–5.3 s). Trigger stop 100 ms after or 160 ms before the last sample above 1% amplitude. Alternate baseline and candidate order. Each combination ran once per build. Values are medians in milliseconds with observed ranges.

| Interval | Pairs | Before | After |
| --- | ---: | ---: | ---: |
| Start request to recording | 8 | 176 (175–178) | 93 (92–93) |
| Stop to paste request, normal release | 4 | 772 (648–1,095) | 369 (235–706) |
| Stop to paste request, early release | 4 | 726.5 (702–1,187) | 566 (467–878) |
| Output ready to paste request | 8 | 221 (220–222) | 0 (0–1) |

All eight transcript pairs matched. Normal releases selected 80 ms and early releases retained 250 ms. The worker tests also cover 40 ms after longer silence and extending capture on resumed speech, gaps or a stall. The samples cannot establish accuracy on quiet voices or delayed Bluetooth input. No physical microphone, OS focus changes, application insertion, or AI latency was measured. A pending history write may briefly lag the output. Unload drains the write queue.

## TinyASR live finalization and adaptive silence

Compare the previous round above with the same four synthesized sentences, real TinyASR weights and the same simulated input and output. Run each build once per condition, alternating order. Use the last sample above 1% amplitude in the clean waveform as the time reference. Add deterministic uniform noise at RMS 0.005 in two conditions, including after the sentence. AI refinement stayed disabled. The table shows median time in milliseconds from the stop request to the simulated paste, with ranges.

| Release relative to speech end | Added noise | Pairs | Previous round | Adaptive tail and low CPU |
| --- | --- | ---: | ---: | ---: |
| At end | None | 4 | 576 (424–754) | 375.5 (311–599) |
| At end | Yes | 4 | 575.5 (415–713) | 374 (325–589) |
| 100 ms late | None | 4 | 366.5 (248–582) | 369.5 (262–542) |
| 100 ms late | Yes | 4 | 534.5 (408–724) | 357 (240–540) |
| 160 ms early | None | 4 | 487.5 (476–828) | 493.5 (422–699) |

All 20 pairs produced identical final text. Sixteen completed sooner. Clean late releases and early releases showed little change in median latency. Across the eight at-end pairs, median capture time went from 251 to 140 ms and median ASR flush time from 324 to 233 ms. Final decoding still took 157–461 ms across all conditions. These small paired replays cannot establish recognition accuracy or latency with a physical microphone, Bluetooth buffering, changing background noise, AI or a real target application.

The [pinned TinyASR session implementation](https://github.com/dkaraush/tinyasr/blob/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/src/session.rs#L343-L358) retains beam 4 for final passes in low CPU mode. Use that mode for live input only. A separate worker-only replay of the 5.3 s Mandarin sentence with identical PCM in each pair measured 131–197 ms of queued work and messaging before the final pass in the original mode and about 0 ms in low CPU mode. The first provisional Mandarin result moved from 367–400 to 689–706 ms across the two Mandarin samples. The listening window shows the meter. Final output always uses committed text. Queueing can still occur, reaching 114 ms in the paired replay. The logged queueMs includes the worker round trip. The logged finishMs covers final decoding, applying revisions and freeing the session.

A floor based on the 10th percentile before release often missed steady noise when speech occupied almost the entire window. Instead, recheck the quietest 10 ms frames during the tail and require a stable low band and speech contrast. Bound the RMS threshold to 0.003–0.012. If speech ends around release, require 120 ms of captured quiet. Keep the existing 40/80 ms paths for established pauses and the 250 ms allowance for continuing or resumed speech, missing input and capture gaps. This changes only the capture stop decision. Every accepted frame still reaches the recognizer.

## Long live TinyASR sessions

The decoder [commits some sentences while streaming](https://github.com/dkaraush/tinyasr/blob/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/src/session.rs#L418-L443). A 32 s Mandarin replay still reached release without any intermediate commits. For live input, signal one pause after 180 ms of quiet under the existing adaptive threshold. If provisional text has remained open for at least seven seconds, run the final pass on that segment, keep its confirmed text and reuse the model with a fresh session. Native commits reset the timer. Counting from decoder creation in an earlier trial turned two commas into full stops in the 32 s sample. Starting the timer with provisional text reduced this to one and excluded leading silence. Avoid forced mid-word cuts. Leave file decoding and the AI path unchanged.

Use the same environment, real-time simulated microphone and AI-disabled controller as the previous round. Release at the last sample above 1% amplitude in the clean recording. Use a synthetic Mandarin paragraph, the same paragraph followed by the two earlier Mandarin samples with added uniform noise at RMS 0.005, a continuous Mandarin sentence and two English samples. Durations are approximate. Each cell compares one previous-build run with one final-build run, in milliseconds. Other local runs overlapped some samples, so these are individual observations rather than controlled speedup estimates.

| Sample | Extra segments | Final pass before → after | Stop to simulated paste before → after |
| --- | ---: | ---: | ---: |
| Mandarin, 32 s | 3 | 1,901 → 345 | 2,464 → 506 |
| Mandarin, 40 s with noise | 3 | 2,406 → 907 | 2,540 → 1,045 |
| English, 15 s single sentence | 1 | 855 → 259 | 998 → 400 |
| English, 16 s with three native commits | 0 | 386 → 376 | 527 → 532 |
| Mandarin, 23 s continuous | 0 | 1,638 → 1,476 | 2,245 → 1,629 |

All five pairs retained the same words when ignoring punctuation and case. The split samples changed punctuation at a boundary and the English continuation started with a capital. Both unsplit pairs matched exactly. Timing differences in the unsplit cases include variation in queued work and cannot be attributed to segmentation. A release during an earlier segment's final pass can still wait for that pass. The same worker processes queued PCM in order. The 40 s sample left 11.62 s in the last decoder session. This is an example of the variable tail when pauses are sparse.

The segment diagnostics record durations and counts only. In the TinyASR flush event, segments counts additional finalized sessions, nativeCommits counts in-stream model commits, and tailAudioMs measures audio in the last decoder session, which can contain native commits. The replay does not measure physical microphone behavior, live target application latency, AI latency or general recognition accuracy.
