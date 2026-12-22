#!/bin/sh
# How far WAL archiving is behind, for the node-exporter textfile collector (alert DataWalArchiveBehind): the segments that wait
# for the repository and the age of the oldest. A slow repository fails no push, so pg_stat_archiver shows nothing: on 2026-12-22
# 449 segments (7 GB, 2 h 20 min of changes) waited, and the nightly backup timed out on it. Run by wal-metric.timer, as root.
#   wal-metric.sh [archive_status directory] [output directory]
set -eu
wal=${1:-$(runuser -u postgres -- psql -XqAt -d postgres -c 'show data_directory')/pg_wal/archive_status}
f="${2:-/var/lib/prometheus/node-exporter}/openvibe_wal_archive.prom"
waiting=$(find "$wal" -maxdepth 1 -name '*.ready' | wc -l)
oldest=$(find "$wal" -maxdepth 1 -name '*.ready' -printf '%T@\n' | sort -n | head -n 1 | cut -d. -f1)
now=$(date +%s)
{
    printf 'openvibe_wal_archive_waiting_segments %s\n' "$((waiting))"
    printf 'openvibe_wal_archive_oldest_waiting_seconds %s\n' "$((now - ${oldest:-$now}))"
} > "$f.tmp"
chmod 644 "$f.tmp" && mv "$f.tmp" "$f"
