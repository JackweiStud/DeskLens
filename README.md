# DeskLens

**English** · [简体中文](README.zh-CN.md)

DeskLens turns any USB webcam or old iPhone (Continuity Camera) into a local, zero-dependency, zero-API-key document camera and region-crop stage for live vision AI tutoring. Works with Grok Bot, ChatGPT, Gemini Live, Doubao, and similar tools. 100% offline.

## Before / After

| Before | After |
| --- | --- |
| Photograph a page, transfer the file, crop in another app, then paste into a vision chat | Open DeskLens, frame the page, crop the region, paste with `⌘V` |
| Cloud OCR or grading tools that need accounts and API keys | Local JPG + JSON archive, no keys, no upload |
| Separate camera apps that fight screen sharing | Clean projection mode for live tutoring and short demos |

## 60-second Quick Start

1. Clone and enter the repo:

```bash
git clone https://github.com/JackweiStud/DeskLens.git && cd DeskLens
```

2. Start the local server (Node.js 20+; no `npm install`):

```bash
npm start
```

3. Allow the camera, crop the region you want, then paste with `⌘V` into any vision AI.

The UI defaults to `http://localhost:8731`. Captures land in `captures/` next to the repo.

## Core features

- USB webcams and iPhone Continuity Camera (browser WebRTC first, optional macOS AVFoundation/ffmpeg fallback)
- Bilingual **EN / 中文** UI with one-click switching and `localStorage` persistence
- Clean projection mode (`P`, `Esc` to exit) that hides side panels and logs
- Real-time annotation: rectangle, circle, pen, eraser, and text
- Region crop that saves a JPG and copies the image to the clipboard
- Hardware/software image controls plus overexposure / underexposure warnings
- Local `JPG + JSON` archive grouped by date

## Output format

Each capture writes a pair of files:

```text
captures/YYYY-MM-DD/YYYYMMDD-HHMMSS-<device>-001.jpg
captures/YYYY-MM-DD/YYYYMMDD-HHMMSS-<device>-001.json
```

The JSON sidecar includes `status: "unprocessed"` for downstream tools. Date folders and timestamps use the machine's local timezone.

Override the output directory with `DESKLENS_OUTPUT_DIR`. `CAMERA_CAPTURE_OUTPUT_DIR` remains a backward-compatible alias.

```bash
DESKLENS_OUTPUT_DIR=/absolute/path/to/captures npm start
```

## Non-goals

DeskLens does not do OCR, auto-grading, cloud sync, or built-in API keys. It is a local camera stage: capture, annotate, crop, paste.

## Tests

```bash
npm test
```

## License

MIT. See [LICENSE](LICENSE).
