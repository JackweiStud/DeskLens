# DeskLens

[English](README.md) · **简体中文**

DeskLens 把任意 USB 摄像头或旧 iPhone（连续互通相机）变成一台本地、零依赖、零 API Key 的实物展台与区域裁切台，适合实时视觉 AI 辅导。可与 Grok Bot、ChatGPT、Gemini Live、豆包等工具配合使用。全程离线。

## 使用前后对比

| 之前 | 现在 |
| --- | --- |
| 先拍照、再传文件、再用别的软件裁切，最后贴进视觉对话 | 打开 DeskLens，对准纸面，框选区域，用 `⌘V` 粘贴 |
| 需要账号和 API Key 的云端 OCR / 批改工具 | 本地 JPG + JSON 归档，无密钥、不上传 |
| 普通相机应用不利于投屏讲解 | 纯净投屏模式，适合实时辅导和短演示 |

## 60 秒上手

1. 克隆并进入仓库：

```bash
git clone https://github.com/JackweiStud/DeskLens.git && cd DeskLens
```

2. 启动本地服务（需要 Node.js 20+，无需 `npm install`）：

```bash
npm start
```

3. 允许摄像头，框选要讲解的区域，然后用 `⌘V` 粘贴到任意视觉 AI。

默认地址是 `http://localhost:8731`。拍摄结果保存在仓库旁的 `captures/`。

## 核心功能

- USB 摄像头与 iPhone 连续互通相机（优先浏览器 WebRTC，macOS 可选 AVFoundation/ffmpeg 兜底）
- **EN / 中文** 双语界面，一键切换，并用 `localStorage` 记住选择
- 纯净投屏模式（`P` 进入，`Esc` 退出），隐藏侧栏和日志
- 实时标注：矩形、圆形、画笔、橡皮、文字
- 区域裁切后保存 JPG，并自动复制图片到剪贴板
- 硬件/软件画质调节，以及过曝 / 过暗提示
- 按日期归档的本地 `JPG + JSON`

## 输出格式

每次拍摄生成一对文件：

```text
captures/YYYY-MM-DD/YYYYMMDD-HHMMSS-<device>-001.jpg
captures/YYYY-MM-DD/YYYYMMDD-HHMMSS-<device>-001.json
```

JSON 元数据包含 `status: "unprocessed"`，方便下游工具接手。日期目录和时间戳使用本机时区。

可用 `DESKLENS_OUTPUT_DIR` 指定输出目录。`CAMERA_CAPTURE_OUTPUT_DIR` 仍作为兼容别名保留。

```bash
DESKLENS_OUTPUT_DIR=/absolute/path/to/captures npm start
```

## 明确不做的事

DeskLens 不做 OCR、自动批改、云同步，也不内置 API Key。它只负责本地取景、标注、裁切和粘贴。

## 测试

```bash
npm test
```

## 许可证

MIT。见 [LICENSE](LICENSE)。
