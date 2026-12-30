#!/bin/sh
# Runs the ADR 0006 master-format benchmark on real screenshots. It READS the first 60 PNG, JPEG and HEIC files
# in SCREENSHOT_DIR, so files evicted from iCloud Drive are downloaded. Nothing is copied into the repo.
set -eu

SCREENSHOT_DIR="${SCREENSHOT_DIR:-$HOME/Library/Mobile Documents/com~apple~CloudDocs/screenshots}"
SCRATCH_DIR="${SCRATCH_DIR:-/tmp/cfcms-adr6/real}"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"

mkdir -p "$SCRATCH_DIR/sharp"
if [ ! -d "$SCRATCH_DIR/sharp/node_modules/sharp" ]; then
	echo '{"private": true}' > "$SCRATCH_DIR/sharp/package.json"
	(cd "$SCRATCH_DIR/sharp" && npm install --no-audit --no-fund sharp@0.35.6)
fi

uv run --with numpy --with scikit-image --with pillow python -I "$REPO_DIR/analysis/avif_master_bench.py" \
	"$SCRATCH_DIR" "$SCRATCH_DIR/sharp" "$SCRATCH_DIR/crops" "$SCREENSHOT_DIR"
