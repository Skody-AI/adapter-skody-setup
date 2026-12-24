#!/bin/sh
set -eu
umask 077

if [ "$#" -ne 0 ]; then
  echo 'Usage: run.sh (full snapshot; no arguments)' >&2
  exit 2
fi

cd -- "$(dirname -- "$0")"
export DOCKER_CONFIG="$PWD/.docker"

RUNNER_EXECUTION_ID=$(cat /proc/sys/kernel/random/uuid)
export RUNNER_EXECUTION_ID
started_at=$(date -u +%FT%TZ)
run_dir="$PWD/data/runs/$RUNNER_EXECUTION_ID"
mkdir -p "$run_dir"
: > "$run_dir/console.log"
# The documented cron runs as root; the container and its cleanup run as UID 1000.
if [ "$(id -u)" -eq 0 ]; then
  chown 1000:1000 "$PWD/data" "$PWD/data/runs" "$run_dir" "$run_dir/console.log"
fi
exec >> "$run_dir/console.log" 2>&1

# .env is a trusted deployment file with literal shell-compatible assignments.
# Keep exported environment values ahead of the file, as Compose does.
if [ "${SKODY_URL+x}" != x ] && [ -r .env ]; then
  SKODY_URL=$( . ./.env; printf '%s' "${SKODY_URL-}" ) || SKODY_URL=
fi
export SKODY_URL="${SKODY_URL-}"

report() {
  event=$1
  code=$2
  message=$3
  level=error
  [ "$event" != execution.skipped ] || level=warn
  printf '%s %s: %s\n' "$(date -u +%FT%TZ)" "$level" "$message"
  output_bytes=$(wc -c < "$run_dir/console.log")
  # A bounded excerpt keeps even JSON-escaped control characters below 64 KiB.
  record=$(tail -c 8192 "$run_dir/console.log" | jq -Rsc \
    --arg timestamp "$(date -u +%FT%TZ)" --arg id "$RUNNER_EXECUTION_ID" \
    --arg started "$started_at" --arg event "$event" --arg level "$level" \
    --arg message "$message" --arg step "${4:-launcher}" --argjson code "$code" --argjson outputBytes "$output_bytes" '
      {timestamp: $timestamp, level: $level, message: $message, metadata:
        ({executionId: $id, startTime: $started, event: $event, stage: "startup", step: $step,
          output: ((if $outputBytes > 8192 then "[TRUNCATED: last 8192 bytes]\n" else "" end)
                   + gsub("\u001b\\[[0-?]*[ -/]*[@-~]"; "")), truncated: ($outputBytes > 8192)}
         + (if $event == "launcher.error" then {launcherExitCode: $code}
            else {exitCode: $code} end)
         + (if $event == "execution.skipped" then {reason: "overlap"} else {} end))}') || return 0
  printf '%s\n' "$record" >> "$run_dir/diagnostics.ndjson" || return 0
  if [ "$(id -u)" -eq 0 ]; then chown 1000:1000 "$run_dir/diagnostics.ndjson"; fi

  # Do not require Docker or ERP configuration to send a startup diagnostic.
  printf '%s' "$SKODY_URL" | jq -eRs 'test("^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$")' >/dev/null || return 0
  [ -r ./secrets/skody-api-key ] || return 0
  api_key=$(cat ./secrets/skody-api-key)
  case "$api_key" in ''|*[!A-Za-z0-9._-]*) return 0 ;; esac
  # Read the bearer header from stdin so the key is not exposed in process arguments.
  printf 'Authorization: Bearer %s\n' "$api_key" | curl --silent --show-error --fail \
    --proto '=https' --connect-timeout 2 --max-time 5 --output /dev/null \
    --header @- --header 'Content-Type: application/x-ndjson' \
    --data-binary "$record
" "${SKODY_URL%/}/api/integrations/canonical/v1/executions/$RUNNER_EXECUTION_ID/logs" || :
}

# Capture shell/setup failures after the run folder is available, before Docker starts.
reported=0
startup_exit() {
  code=$?
  trap - 0
  if [ "$code" -ne 0 ] && [ "$reported" -eq 0 ]; then
    report execution.finished "$code" 'Snapshot launcher setup failed.' || :
  fi
  exit "$code"
}
trap startup_exit 0

# Serialize scheduled invocations without queuing another full snapshot.
exec 9>run.lock
if flock --exclusive --nonblock --conflict-exit-code 75 9; then
  :
else
  code=$?
  if [ "$code" -eq 75 ]; then
    report execution.skipped 75 'Another snapshot is running; skipping this invocation.' launcher-lock || :
  else
    report execution.finished "$code" 'Cannot acquire the snapshot launcher lock.' launcher-lock || :
  fi
  reported=1
  exit "$code"
fi

# TODO: Enable pulling after ACR publishing and pull-only credentials are configured separately.
# echo "$(date -u +%FT%TZ) Pulling snapshot image"
# docker compose --env-file .env --file compose.yaml pull --policy always adapter

echo "$(date -u +%FT%TZ) Starting snapshot"
trap - 0
if docker compose --env-file .env --file compose.yaml run --rm --no-deps --pull never -T adapter; then
  exit 0
else
  code=$?
fi
# Preserve a runner's own diagnosis. A lost Docker connection is not proof of completion.
if [ -f "$run_dir/diagnostics.ndjson" ] && \
   jq -e 'select(.metadata.event == "execution.finished")' "$run_dir/diagnostics.ndjson" >/dev/null 2>&1; then
  exit "$code"
fi
if [ "$code" -eq 75 ]; then
  report execution.skipped 75 'Another container holds the snapshot data lock; skipping this invocation.' container-lock || :
else
  report launcher.error "$code" 'Snapshot launcher failed; see captured startup output.' docker || :
fi
exit "$code"
