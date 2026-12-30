# DeskLens

**English** · [简体中文](README.zh-CN.md)

**Let AI see what you mean.**

Equations on paper, handwritten notes, and information on your screen. No more moving them back and forth between tools.

DeskLens brings your camera, windows, and screen into one visual workspace. Annotate what matters, select and copy it into AI, or record the view and your explanation to preserve your thinking.

Your records stay in the local folder you choose. You decide what to share with AI, and when.

**Turn today’s thinking into knowledge you can reuse tomorrow.**

![DeskLens demo: mark a paper problem, select and copy it, freeze a camera view, then record a window](docs/assets/desklens-demo.gif)

[Watch or download the 19-second MP4 demo](docs/assets/desklens-demo.mp4) · Actual DeskLens UI with synthetic paper/window sources and a simulated clipboard target.

## What you can do

- **Bring your view in.** Use a USB camera, compatible iPhone Continuity Camera, or a browser-selected screen, window, or tab. One active source at a time.
- **Explain visually.** Draw with adjustable pen width, rectangles, circles and text; erase, undo, zoom, pan, rotate and adjust image quality. Presentation mode freezes a camera view so you can annotate without moving the paper. Screen/window sources remain live.
- **Capture and share.** Save a full view or selected region and copy the image to the clipboard. Paste into any app that accepts images. Reopen recent captures or copy them directly.
- **Preserve the explanation.** Record the current view and annotations with an optional microphone (off by default). The local WebM file is written progressively, not buffered as one large browser blob.
- Work in normal, fullscreen or clean presentation mode; choose English or Simplified Chinese in Settings.

## Get started

**Requirements:** Node.js 20+, a compatible desktop browser (Chrome recommended), and a camera or supported screen-sharing API. FFmpeg on macOS is required for native camera access when WebRTC is unavailable, including compatible iPhone Desk View. No npm packages, AI account, or API key are required.

```bash
git clone https://github.com/JackweiStud/DeskLens.git
cd DeskLens
npm start
```

Open `http://localhost:8731` if the browser does not open automatically. Choose a camera, or **Screen / Window**, then Start. Grant the requested browser/OS permissions and select the source. If Continuity Camera is not discovered wirelessly, try a cable.

1. Annotate what matters; click the stroke-width icon to adjust the pen.
2. Click **Select & copy**, drag a region and confirm, or **Capture** for the current view.
3. Paste into ChatGPT or another image-capable app. For a video, click **Record**, optionally enable the microphone, then Stop.

**Settings → Save folder** changes the archive location to an existing writable folder. Default: `captures/`. The environment override `DESKLENS_OUTPUT_DIR` (legacy: `CAMERA_CAPTURE_OUTPUT_DIR`) takes precedence. Screenshots are JPG with JSON metadata, recordings WebM with JSON metadata. Open images/videos from History. Shortcut: `P` toggles Presentation, Esc cancels current operations or exits modes, `⌘/Ctrl+S` captures.

## Local by design

DeskLens binds its server to loopback and does not upload your captures or call AI services. Screen sharing is user-selected; the browser handles permissions, and stopping sharing releases the source. The microphone is opt-in. When you paste into a cloud AI app, that service handles your content according to its own settings. No automatic screenshots are saved when exiting a frozen presentation, and stopped sources clear transient annotations without deleting archived files.

## Measured resource use

Development measurements on one Apple Silicon Mac; synthetic moving camera video through real Chrome and FFmpeg, not guarantees for every device or final release benchmark. RSS sums process trees (including the browser and potentially shared memory), not DeskLens-only memory.

| Scenario | Observed |
| --- | --- |
| 720p, 30 min preview (v1.1 baseline) | Mean 19.89 fps; CPU ~44% of one logical core; median total RSS ~522 MiB |
| 720p, 60 min recording + synthetic audio (v1.2 baseline) | 759 MB; preview 19.89 fps; output 15.22 fps; mean CPU ~65% of one core; median total RSS ~1,101 MiB, first/last 5-minute medians ~1,220/1,094 MiB |
| Real browser-window recording (v1.3 user acceptance) | 26.51 s, 3840×1662, 4.87 MB, VP8/Opus |

These runs showed no sustained memory increase during the hour. Size and frame rate depend on source content, resolution, browser and hardware. Camera capabilities and wireless Continuity Camera vary by device. WebM is efficient for local browser recording; some players may not show the total duration from the container itself (history stores measured duration), and MP4 export is not included. Use a browser or WebM-capable player.

## Scope

DeskLens is a local visual bridge to AI, not an OCR tool, automatic grader, AI integration, video editor or multi-source streaming studio.

## Development

```bash
npm test
```

MIT · [LICENSE](LICENSE)
