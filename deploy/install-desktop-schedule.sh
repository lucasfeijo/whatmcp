#!/bin/bash
# Per-user macOS timer. Installing it never grants permission to capture.
set -euo pipefail
app=/Applications/WhatMCP.app
domain="gui/$(id -u)"
label=com.whatmcp.desktop.sync
legacy=com.whatmcp.sync
agents="$HOME/Library/LaunchAgents"
here="$(cd "$(dirname "$0")" && pwd)"
source="$here/$label.plist"
wake=com.whatmcp.desktop.wake
support="$HOME/Library/Application Support/com.whatmcp.desktop"
target="$agents/$label.plist"
if [[ "$(uname -s)" != Darwin || ! -x "$app/Contents/MacOS/whatmcp-desktop" ||
      ! -f "$app/Contents/Resources/runtime/src/desktop/scheduled.ts" ]]; then
  echo 'Install WhatMCP.app with scheduled sync in Applications first.' >&2
  exit 1
fi
codesign --verify --deep --strict "$app"
plutil -lint "$source" "$here/$wake.plist"
bash -n "$here/retry-after-wake.sh"
mkdir -p "$agents"
if [[ -e "$agents/$legacy.plist" ]] || launchctl print "$domain/$legacy" >/dev/null 2>&1; then
  echo 'Stop and archive the old com.whatmcp.sync agent first to avoid running both.' >&2
  exit 1
fi
if [[ -e "$agents/$wake.plist" ]] && ! cmp -s "$here/$wake.plist" "$agents/$wake.plist"; then
  echo 'Another wake helper is installed.' >&2
  exit 1
fi
if [[ -e "$target" ]]; then
  cmp -s "$source" "$target" || { echo 'Another version of the timer is already installed.' >&2; exit 1; }
else
  install -m 600 "$source" "$target"
fi
if ! launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootstrap "$domain" "$target"
fi
mkdir -p "$support"
install -m 700 "$here/retry-after-wake.sh" "$support/retry-after-wake.sh"
if [[ ! -e "$agents/$wake.plist" ]]; then
  install -m 600 "$here/$wake.plist" "$agents/$wake.plist"
fi
if ! launchctl print "$domain/$wake" >/dev/null 2>&1; then
  launchctl bootstrap "$domain" "$agents/$wake.plist"
fi
launchctl print "$domain/$label" | grep -E 'program =|last exit code|state = '
echo 'Schedule: at login and at every odd hour, local time. Missed times coalesce on wake.'
echo 'Check WhatMCP → Ajustes → Sincronização to opt in for the selected profile.'
