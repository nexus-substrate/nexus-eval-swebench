#!/bin/sh
# Says whether the laptop has exactly the rules of open.nft or closed.nft loaded:
#   sudo ./loaded.sh closed
# It loads the file in an empty network namespace of its own and compares the two, so a rule that
# was taken away or put in shows, which check.py in the guest cannot promise. It changes nothing.
# Exit 0: the same. Exit 1: not the same, or no guard at all. Exit 2: called wrongly.
set -u
case ${1-} in open | closed) ;; *) echo "usage: $0 open|closed" >&2; exit 2 ;; esac
file=$(dirname -- "$0")/$1.nft
wanted=$(unshare -n sh -c 'nft -f "$1" && nft -s list table inet scoring_guard' sh "$file") || exit 1
if ! found=$(nft -s list table inet scoring_guard 2>/dev/null); then
  echo "no guard is loaded: stop"
  exit 1
fi
if [ "$wanted" != "$found" ]; then
  echo "the rules that are loaded are not those of $1.nft: stop"
  exit 1
fi
echo "$1.nft is loaded, as it is in the file"
