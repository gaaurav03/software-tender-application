#!/usr/bin/env bash
# Usage: scripts/shot.sh <out.png> <path> [width] [height] [email]
# Headless Edge screenshot of a dashboard page, signed in through the demo ?as= shortcut.
set -euo pipefail
export MSYS_NO_PATHCONV=1
OUT="$1"; PATH_="$2"; W="${3:-1440}"; H="${4:-1000}"; EMAIL="${5:-vikram@northwind.example}"
EDGE="/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
# Keep the throwaway browser profile inside the project (var/ is git-ignored), not on C:.
mkdir -p var/tmp
PROFILE="$(mktemp -d -p var/tmp edge.XXXXXX)"
NEXT=$(node -e "console.log(encodeURIComponent(process.argv[1]))" "$PATH_")
"$EDGE" --headless=new --disable-gpu --hide-scrollbars --no-first-run --user-data-dir="$PROFILE" \
  --window-size="$W,$H" --virtual-time-budget=9000 --screenshot="$OUT" \
  "http://localhost:3000/login?as=${EMAIL}&next=${NEXT}" >/dev/null 2>&1 || true
# Edge's helper processes keep the profile locked for a while after the screenshot, so wait
# for them to exit (up to a minute) before deleting it.
NAME="$(basename "$PROFILE")"
for _ in $(seq 1 60); do
  powershell -NoProfile -Command "@(Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { \$_.CommandLine -like '*$NAME*' }).Count" 2>/dev/null | grep -qx 0 && break
  sleep 1
done
rm -rf "$PROFILE" 2>/dev/null || true
echo "$OUT"
