#!/bin/sh
# Resolves evaluation-tool.in into evaluation-tool.lock, in two steps:
#
# 1. every package as it was at the end of the day of the tool's pinned commit (2026-06-03 UTC),
#    so that the tool gets what was current when it was written;
# 2. then only the packages with a known fault are taken to later versions, and the packages the
#    tool names itself are held where step 1 put them, datasets and GitPython excepted.
#
# It needs uv and the package index, and neither fetches, builds nor runs the evaluation tool.
# Made with uv 0.11.32. Another uv, or a file withdrawn from the index, can give another result.
# To look for known faults again:
#   uvx pip-audit --require-hashes --disable-pip -r evaluation-tool.lock
set -eu
CDPATH='' cd -- "$(dirname -- "$0")"
# An index, constraint or setting of the caller's must not find its way into the lock.
for name in $(env | sed -n 's/^\(UV_[A-Z_]*\)=.*/\1/p'); do
  case $name in UV_SYSTEM_CERTS | UV_NATIVE_TLS) ;; *) unset "$name" ;; esac
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

resolve() {
  uv pip compile evaluation-tool.in --no-config --no-header --quiet \
    --default-index https://pypi.org/simple \
    --python-version 3.12 --python-platform x86_64-manylinux_2_28 --only-binary :all: \
    --generate-hashes --output-file "$work/lock" "$@"
}

resolve --exclude-newer 2026-06-04T00:00:00Z

held='beautifulsoup4 chardet docker ghapi modal pre-commit pydantic python-dotenv requests rich
  tenacity tqdm unidiff ytsaurus-client ytsaurus-yson'
for name in $held; do sed -n "s/^\($name==[^ ]*\).*/\1/p" "$work/lock"; done > "$work/held"
echo 'datasets<5' >> "$work/held"

faulty='aiohttp anyio certifi datasets filelock fsspec gitpython h2 hpack multidict soupsieve urllib3
  virtualenv'
set --
for name in $faulty; do set -- "$@" --upgrade-package "$name"; done
resolve --exclude-newer 2026-12-25T00:00:00Z --constraint "$work/held" "$@"

# The constraints file is a scratch file, and its name must not differ from run to run.
grep -v "^    #   -c $work/held\$" "$work/lock" | sed "s|-c $work/held|held|" > evaluation-tool.lock
