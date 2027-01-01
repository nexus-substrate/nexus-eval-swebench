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
# ABLATION_MEMORY  memory limit for the container (default: 8g)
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
case "$instances$out$logs" in
  *:*) echo "a path with ':' in it cannot be mounted" >&2; exit 2 ;;
esac

# The settings below are fixed by this script. A later copy of the same flag
# would win, so these flags are refused in what is passed on.
for arg in "$@"; do
  case "$arg" in
    --instances|--instances=*|--out|--out=*|--log-dir|--log-dir=*|--work-root|--work-root=*|\
    --home|--home=*|--isolation|--isolation=*|--disable-cli|--disable-cli=*)
      echo "$arg is set by this script and cannot be passed" >&2
      exit 2
      ;;
  esac
done

image=${ABLATION_IMAGE:-nexus-eval-ablation}
logins=${ABLATION_LOGINS:-nexus-eval-ablation-logins}
engine=${ABLATION_ENGINE:-docker}
memory=${ABLATION_MEMORY:-8g}

tty=()
if [ -t 0 ] && [ -t 1 ]; then tty=(--interactive --tty); fi

# The batch works on a copy of the logins volume, made with no network and
# removed afterwards. Whatever a run's agents write into their home directory
# (settings, hooks, history) is therefore gone before the next batch and never
# reaches the volume the owner logs in with. A login the CLI renews during the
# batch is lost with the copy.
copy="$logins-batch-$$"
cleanup() { "$engine" volume rm --force "$copy" >/dev/null 2>&1 || true; }
trap cleanup EXIT
"$engine" volume create "$copy" >/dev/null
"$engine" run --rm --network none --cap-drop=ALL --security-opt=no-new-privileges \
  --volume "$logins:/from:ro" --volume "$copy:/home/runner" \
  --entrypoint cp "$image" -a /from/. /home/runner/

# No host environment is passed in, and no host directory other than the three
# named ones. The metered CLI slot and the one not in the pilot are switched off.
status=0
"$engine" run --rm ${tty[@]+"${tty[@]}"} \
  --init \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --pids-limit=2048 \
  --memory="$memory" --memory-swap="$memory" \
  --volume "$copy:/home/runner" \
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
  "$@" || status=$?

# The harness writes plain files only. Anything else in the results was put
# there by something else, and must not be followed or opened.
odd=$(find "$out" "$logs" -mindepth 1 ! -type f ! -type d -print 2>/dev/null | head -n 5 || true)
if [ -n "$odd" ]; then
  echo "the results hold something that is not a plain file; do not use them:" >&2
  echo "$odd" >&2
  exit 3
fi
exit "$status"
