#!/usr/bin/env bash
# Powers the VM off when nobody has used the console for IDLE_STOP_MINUTES.
# Run every 5 minutes as root by mysql-console-idle-stop.timer.
#
# The gateway touches ACTIVITY_FILE (at most once a minute) whenever a student
# or the teacher does real work: logging in, running or submitting a query,
# changing anything. Pages that refresh on a timer do not count. The VM's boot
# also counts as activity, so a freshly started VM stays on for the full idle
# period even if nobody uses it.
#
# A shutdown from inside the VM stops it in Compute Engine (status
# TERMINATED), the same as pressing Power off; only the disk is billed.
set -euo pipefail

IDLE_STOP_MINUTES="${IDLE_STOP_MINUTES:-60}"
ACTIVITY_FILE="${ACTIVITY_FILE:-/var/lib/mysql-console/gateway/last-activity}"

if [[ ! "${IDLE_STOP_MINUTES}" =~ ^[0-9]+$ ]]; then
  echo "IDLE_STOP_MINUTES must be a whole number of minutes, got '${IDLE_STOP_MINUTES}'" >&2
  exit 1
fi
if (( IDLE_STOP_MINUTES == 0 )); then
  echo "Idle power-off is turned off (IDLE_STOP_MINUTES=0)."
  exit 0
fi

now="$(date +%s)"
uptime_seconds="$(cut -d. -f1 /proc/uptime)"
last=$(( now - uptime_seconds ))
if [[ -f "${ACTIVITY_FILE}" ]]; then
  activity="$(stat -c %Y "${ACTIVITY_FILE}")"
  if (( activity > last )); then last="${activity}"; fi
fi

idle_minutes=$(( (now - last) / 60 ))
if (( idle_minutes >= IDLE_STOP_MINUTES )); then
  echo "No console activity for ${idle_minutes} minutes (limit ${IDLE_STOP_MINUTES}). Powering off."
  systemctl poweroff
else
  echo "Last console activity ${idle_minutes} minute(s) ago; powering off after ${IDLE_STOP_MINUTES}."
fi
