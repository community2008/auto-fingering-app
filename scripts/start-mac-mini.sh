#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PYTHON_BIN="${PYTHON_BIN:-python3}"
if [[ -x "$ROOT_DIR/.venv/bin/python3" ]]; then
  PYTHON_BIN="$ROOT_DIR/.venv/bin/python3"
elif [[ -x "/root/venv-314/bin/python3" ]]; then
  PYTHON_BIN="/root/venv-314/bin/python3"
fi

MODEL_DIR="${FINGERING_MODEL_DIR:-$ROOT_DIR/models/local-service}"
HOST="${FINGERING_HOST:-127.0.0.1}"
PORT="${FINGERING_PORT:-8765}"
WEB_PORT="${WEB_PORT:-4173}"

if [[ ! -f "$MODEL_DIR/manifest.json" ]]; then
  echo "Weights not found in $MODEL_DIR, downloading from HuggingFace..."
  "$PYTHON_BIN" scripts/fingering/download_weights.py --target-dir "$MODEL_DIR"
fi

FINGERING_MODEL_DIR="$MODEL_DIR" \
  "$PYTHON_BIN" -m uvicorn server.fingering_service:app --host "$HOST" --port "$PORT" --log-level info &
PY_PID=$!

cleanup() {
  if kill -0 "$PY_PID" 2>/dev/null; then
    kill "$PY_PID" || true
  fi
}
trap cleanup EXIT INT TERM

for _ in $(seq 1 60); do
  if curl -fsS "http://$HOST:$PORT/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo "Fingering service ready on http://$HOST:$PORT; starting LAN server on :$WEB_PORT"
FINGERING_API_TARGET="http://$HOST:$PORT" npm run preview -- --host 0.0.0.0 --port "$WEB_PORT"
