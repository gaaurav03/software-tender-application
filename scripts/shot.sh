#!/usr/bin/env bash
# Usage: scripts/shot.sh <out.png> <path> [width] [height] [email]
# Headless Edge screenshot of a dashboard page, signed in through the demo ?as= shortcut.
set -euo pipefail
export MSYS_NO_PATHCONV=1
OUT="$1"; PATH_="$2"; W="${3:-1440}"; H="${4:-1000}"; EMAIL="${5:-vikram@northwind.example}"
EDGE="/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
PROFILE="$(mktemp -d)"
NEXT=$(node -e "console.log(encodeURIComponent(process.argv[1]))" "$PATH_")
"$EDGE" --headless=new --disable-gpu --hide-scrollbars --no-first-run --user-data-dir="$PROFILE" \
  --window-size="$W,$H" --virtual-time-budget=9000 --screenshot="$OUT" \
  "http://localhost:3000/login?as=${EMAIL}&next=${NEXT}" >/dev/null 2>&1 || true
rm -rf "$PROFILE"
echo "$OUT"
