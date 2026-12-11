#!/usr/bin/env sh
set -eu

export DATA_DIR="${DATA_DIR:-/app/data}"
export VISION_PORT="${VISION_PORT:-8001}"
export PORT="${PORT:-3001}"
export HOST="${HOST:-0.0.0.0}"
export VISION_SERVICE_URL="${VISION_SERVICE_URL:-http://127.0.0.1:${VISION_PORT}}"
export WEB_DIST_DIR="${WEB_DIST_DIR:-/app/apps/web/dist}"

mkdir -p "$DATA_DIR"

uvicorn --app-dir /app/services/vision api:app --host 127.0.0.1 --port "$VISION_PORT" &
VISION_PID=$!

node /app/apps/api/dist/server.js &
API_PID=$!

cleanup() {
  kill -TERM "$API_PID" 2>/dev/null || true
  kill -TERM "$VISION_PID" 2>/dev/null || true
  wait "$API_PID" 2>/dev/null || true
  wait "$VISION_PID" 2>/dev/null || true
}

trap cleanup INT TERM

while kill -0 "$VISION_PID" 2>/dev/null && kill -0 "$API_PID" 2>/dev/null; do
  sleep 1
done

cleanup
exit 1
