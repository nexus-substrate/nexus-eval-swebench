#!/bin/sh
# Resolves evaluation-tool.in into evaluation-tool.lock. It needs uv and the package index,
# and neither fetches, builds nor runs the evaluation tool.
#
# Only versions published up to the day after the tool's pinned commit are taken, so the
# tool gets what was current when it was written, and the same file comes out again.
set -eu
cd "$(dirname "$0")"
uv pip compile evaluation-tool.in --no-config --no-header \
  --python-version 3.12 --python-platform x86_64-manylinux_2_28 --only-binary :all: \
  --generate-hashes --exclude-newer 2026-06-04T00:00:00Z \
  --output-file evaluation-tool.lock --upgrade --quiet
