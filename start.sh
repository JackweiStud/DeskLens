#!/usr/bin/env bash
# Start DeskLens. Captures default to ./captures next to this script.
# Override with DESKLENS_OUTPUT_DIR (CAMERA_CAPTURE_OUTPUT_DIR remains a compatible alias).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-8731}"
URL="http://localhost:${PORT}"

echo "Starting DeskLens..."
echo "Output directory: ${DESKLENS_OUTPUT_DIR:-${CAMERA_CAPTURE_OUTPUT_DIR:-${SCRIPT_DIR}/captures}}"
echo "Open: ${URL}"
echo "Press Ctrl+C to stop"
echo "----------------------------------------"

cd "${SCRIPT_DIR}"
node src/server.cjs
