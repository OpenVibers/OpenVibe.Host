#!/usr/bin/env bash
# Fetch one pinned promtool (Linux amd64) into <dir> and print its path, for CI: the hosted runner has no
# Prometheus, and test/prometheus-rules-promtool.test.js needs promtool to check the alert rules and run
# deploy/prometheus/openvibe-rules.test.yml. The archive must match the release's published SHA-256.
#   export PROMTOOL; PROMTOOL="$(bash scripts/promtool.sh "$RUNNER_TEMP/promtool")"
#   node test/prometheus-rules-promtool.test.js
# Nothing here runs on the host: production's own promtool comes with its Prometheus package.
set -euo pipefail

VERSION=3.17.0
SHA256=9a73a05033c76ccec9dba2285eabdd897d347186908fa79417356f915fdb9427
NAME="prometheus-${VERSION}.linux-amd64"

dir="${1:?usage: promtool.sh <dir>}"
mkdir -p "$dir"
archive="$dir/$NAME.tar.gz"
if [ ! -x "$dir/promtool" ]; then
    curl -fsSL --retry 3 -o "$archive" "https://github.com/prometheus/prometheus/releases/download/v${VERSION}/${NAME}.tar.gz"
    echo "$SHA256  $archive" | sha256sum -c --quiet - >&2
    tar -xzf "$archive" -C "$dir" --strip-components=1 "$NAME/promtool"
    rm -f "$archive"
fi
echo "$dir/promtool"
