#!/bin/bash
# Check only metadata. launchd remains the parent of the app that reads WhatsApp.
set -eu
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

should_retry() {
  local start="$1" finish="$2" slept="$3" woke="$4" now="$5" hour="$6" minute="$7" second="$8"
  local n
  for n in "$@"; do [[ "$n" =~ ^[0-9]+$ ]] || return 1; done
  # Leave the first and last five minutes of a slot to the regular trigger.
  # A job may span a boundary and block the next launch. Its completion
  # time identifies the slot. The latest sleep may be one of many since
  # the job started, including one after it timed out.
  local slot=$(( (10#$hour + 1) % 2 * 60 + 10#$minute ))
  (( slot >= 5 && slot < 115 &&
     start > 0 && finish >= start && now >= finish &&
     slept >= start && slept <= woke && now - woke >= 60 &&
     now - finish <= 7200 && now - finish <= slot * 60 + 10#$second ))
}

timestamp() {
  sysctl -n "$1" | awk '$2 == "sec" {sub(/,/, "", $4); print $4}'
}

main() {
  local job="gui/$(id -u)/com.whatmcp.desktop.sync" state data grant root result start finish
  state=$(launchctl print "$job" 2>/dev/null) || return 0
  [[ "$state" == *'state = not running'* && "$state" == *'last exit code = 124'* ]] || return 0
  data="$HOME/Library/Application Support/com.whatmcp.desktop"
  grant="$data/automatic-sync.json"
  [[ -f "$grant" && ! -L "$grant" ]] || return 0
  [[ "$(plutil -extract enabled raw -o - "$grant")" == true ]] || return 0
  [[ "$(plutil -extract version raw -o - "$grant")" == 1 ]] || return 0
  [[ "$(plutil -extract intervalSeconds raw -o - "$grant")" == 7200 ]] || return 0
  root=$(plutil -extract root raw -o - "$grant") || return 0
  [[ "$root" == /* ]] || return 0
  result="$root/desktop-schedule-status.json"
  [[ -f "$result" && ! -L "$result" ]] || return 0
  [[ "$(plutil -extract state raw -o - "$result")" == failed ]] || return 0
  start=$(plutil -extract startedAt raw -o - "$result") || return 0
  finish=$(plutil -extract finishedAt raw -o - "$result") || return 0
  [[ "$start" =~ ^[1-9][0-9]{12}$ && "$finish" =~ ^[1-9][0-9]{12}$ ]] || return 0
  local now hour minute second
  read -r now hour minute second < <(date '+%s %H %M %S') || return 0
  if should_retry "$((start/1000))" "$((finish/1000))" "$(timestamp kern.sleeptime)" \
      "$(timestamp kern.waketime)" "$now" "$hour" "$minute" "$second"; then
    # Never kill an active job. A new attempt starts after the last sleep, so
    # it cannot requalify for a retry unless the Mac goes back to sleep.
    launchctl kickstart "$job"
  fi
}
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main; fi
