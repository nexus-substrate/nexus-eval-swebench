#!/usr/bin/env bash
# Starts the ablation command line in the container. Everything after the three
# paths is passed on, so without --confirm-model-calls this prints the plan and
# runs nothing.
#
#   container/run.sh <instances.jsonl> <out-dir> <log-dir> --arms full,minus-qa [--confirm-model-calls]
#
# ABLATION_IMAGE   image name (default: nexus-eval-ablation)
# ABLATION_LOGINS  volume that holds the CLI logins (default: nexus-eval-ablation-logins)
# ABLATION_ENGINE  docker or podman (default: docker)
set -euo pipefail

if [ "$#" -lt 3 ]; then
  sed -n '2,11p' "$0" >&2
  exit 2
fi

instances=$(realpath -- "$1")
out=$(realpath -- "$2")
logs=$(realpath -- "$3")
shift 3

[ -f "$instances" ] || { echo "not a file: $instances" >&2; exit 2; }
[ -d "$out" ] || { echo "not a directory: $out" >&2; exit 2; }
[ -d "$logs" ] || { echo "not a directory: $logs" >&2; exit 2; }

image=${ABLATION_IMAGE:-nexus-eval-ablation}
logins=${ABLATION_LOGINS:-nexus-eval-ablation-logins}
engine=${ABLATION_ENGINE:-docker}

tty=()
if [ -t 0 ] && [ -t 1 ]; then tty=(--interactive --tty); fi

# No host environment is passed in, and no host directory other than the three
# named ones. The metered CLI slot and the one not in the pilot are switched off.
exec "$engine" run --rm "${tty[@]}" \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --pids-limit=2048 \
  --volume "$logins:/home/runner" \
  --volume "$instances:/in/instances.jsonl:ro" \
  --volume "$out:/out" \
  --volume "$logs:/logs" \
  --volume /work \
  "$image" \
  --instances /in/instances.jsonl \
  --out /out \
  --log-dir /logs \
  --work-root /work \
  --home /home/runner \
  --isolation container \
  --disable-cli opencode,gemini \
  "$@"
