#!/bin/sh
# How far WAL archiving is behind, for the node-exporter textfile collector (alert DataWalArchiveBehind): the segments that wait
# for the repository and when the oldest began to wait. A slow repository fails no push, so pg_stat_archiver shows nothing: on
# 2026-12-22 449 segments (7 GB, 2 h 20 min of changes) waited, and the nightly backup timed out on it. Run by wal-metric.timer,
# as root.
#   wal-metric.sh [archive_status directory] [output directory]
# The queue is pg_wal/archive_status, with archive-async too: pgBackRest's async push reads the .ready files there and sends the
# segments from pg_wal to the repository; the spool only holds its .ok/.error answers, and PostgreSQL marks a segment .done only
# after the repository has it.
# Timestamps, not ages: if the timer stops, the file stays as it was and Prometheus's time() keeps the age growing, so a measure
# that stopped pages like a backlog instead of reading "nothing waits" forever.
set -eu
wal=${1:-$(runuser -u postgres -- psql -XqAt -d postgres -c 'show data_directory')/pg_wal/archive_status}
f="${2:-/var/lib/prometheus/node-exporter}/openvibe_wal_archive.prom"
# One scan, and it must succeed: a pipeline would hide find's failure behind wc's status, and an unreadable or missing
# directory would publish "nothing waits since now" over the last good sample, silencing the alert while WAL piles up.
# On failure the old file stays, ages, and pages.
[ -d "$wal" ] || { echo "wal-metric: $wal is not a directory; the last sample is kept" >&2; exit 1; }
times=$(find "$wal" -maxdepth 1 -name '*.ready' -printf '%T@\n') || { echo "wal-metric: cannot read $wal; the last sample is kept" >&2; exit 1; }
waiting=0
oldest=
if [ -n "$times" ]; then
    waiting=$(printf '%s\n' "$times" | wc -l)
    oldest=$(printf '%s\n' "$times" | sort -n | head -n 1 | cut -d. -f1)
fi
now=$(date +%s)
{
    printf 'openvibe_wal_archive_waiting_segments %s\n' "$((waiting))"
    # Nothing waits: nothing has waited since now.
    printf 'openvibe_wal_archive_oldest_waiting_timestamp_seconds %s\n' "${oldest:-$now}"
    printf 'openvibe_wal_archive_measured_timestamp_seconds %s\n' "$now"
} > "$f.tmp"
chmod 644 "$f.tmp" && mv "$f.tmp" "$f"
