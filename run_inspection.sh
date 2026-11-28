#!/bin/bash
set -e

APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_FILE="$APP_DIR/config/inspection_pi.env"

if [ ! -r "$CONFIG_FILE" ]; then
    echo "Cannot read Pi configuration: $CONFIG_FILE" >&2
    exit 1
fi

set -a
source "$CONFIG_FILE"
set +a

exec python3 "$APP_DIR/run_camera.py" --headless --tb-mqtt --no-csi --camera-index 0 --width 640 --height 480
