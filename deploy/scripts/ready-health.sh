#!/usr/bin/env bash
# Readiness probe for every service with a ready URL (docs/ready-health.md, openvibe-readyhealth.timer).
#
#   deploy/scripts/ready-health.sh                 every service in the host inventory
#   OVHOST_INVENTORY=<file>                        the inventory (default /etc/openvibe/host.json)
#   TEXTFILE_DIR=<dir>                             node_exporter's textfile collector (tests)
#
# For each service in the inventory with a ready.url: GET it with the ready.headers and a 5 s timeout.
# One textfile line per service, written to <TEXTFILE_DIR>/openvibe_service_ready.prom:
#
#   openvibe_service_ready{service="<id>"} 1   the ready URL answered 2xx: the service is ready
#   openvibe_service_ready{service="<id>"} 0   any other answer (a 500, a 503, a redirect) or no answer
#   openvibe_service_ready_state{service="<id>",state="<state>"} 1   what the ready body says, read as
#                                              `ovhost status` reads it (lib/ready-state.js), when that is
#                                              more than the HTTP code: degraded, stale, unverified, not_ready
#                                              on a 2xx, or wrong_service (another service answered) on any
#   openvibe_service_degraded{service="<id>",check="<name>"} 1   a 2xx whose own fresh body is degraded:
#                                              each check it names (_unverified: no check really passed)
#   openvibe_service_ready_last_run_timestamp <seconds>   when the run finished
#
# A service with no ready URL gets no line: this check does not judge what the inventory does not declare.
# The body must name the service (its id, or the entry's ready.service); only check names are written, never
# a detail or error; at most the first 256 KiB of a body is kept. openvibe_service_ready and the exit code
# come from the HTTP code alone, as before: a body never turns a 2xx into 0 or a failed run.
# The file is written atomically (a temp file beside it, then rename), so Prometheus never reads half of it.
# Exit: 0 every service is ready · 1 one is not · 2 the inventory could not be read or named no service with
# a ready URL (the previous file is kept: an inventory that cannot be checked is not green).
set -uo pipefail

INVENTORY=${OVHOST_INVENTORY:-/etc/openvibe/host.json}
DIR=${TEXTFILE_DIR:-/var/lib/prometheus/node-exporter}
OUT=$DIR/openvibe_service_ready.prom
# The readiness reading `ovhost status` uses, from this script's own checkout (/usr/local/lib/openvibe-host).
READY_STATE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../lib" 2>/dev/null && pwd -P)/ready-state.js
BODY_MAX=262144

usage() { sed -n '2,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        *) echo "ready-health: unknown argument $1" >&2; exit 2 ;;
    esac
done

command -v curl >/dev/null || { echo "ready-health: curl is needed" >&2; exit 2; }
command -v node >/dev/null || { echo "ready-health: node is needed" >&2; exit 2; }

TMP=$(mktemp -d) || exit 2
trap 'rm -rf "$TMP"' EXIT
umask 077

# The probes: id<TAB>identity<TAB>curl-config, one line per service with a ready URL, sorted by id. Node
# validates the service id (a Prometheus label value), the URL and the headers (a header name and a
# single-line value), and quotes them into a curl config so a header value can hold spaces, colons and
# quotes. identity is the name the service's ready body must give (its id, or ready.service), or - when
# ready.service is not a service id: then no body is trusted for it. The inventory is root-owned: this
# reads it, and writes nothing back.
if ! node - "$INVENTORY" "$TMP" "$READY_STATE" > "$TMP/probes" <<'JS'
const fs = require('fs');
const path = require('path');
const [inventory, tmp, lib] = process.argv.slice(2);
let readyIdentity = null;
try {
    ({ readyIdentity } = require(lib));
} catch {
    // Without the shared reading no body is read; the HTTP gauge is unchanged.
}
let text;
try {
    text = fs.readFileSync(inventory, 'utf8');
} catch {
    process.stderr.write(`ready-health: cannot read the inventory file ${inventory}\n`);
    process.exit(1);
}
let body;
try {
    body = JSON.parse(text);
} catch {
    process.stderr.write(`ready-health: the inventory ${inventory} is not JSON\n`);
    process.exit(1);
}
const services = body && body.services;
if (!services || typeof services !== 'object' || Array.isArray(services)) {
    process.stderr.write(`ready-health: the inventory ${inventory} has no services object\n`);
    process.exit(1);
}
const ID = /^[a-z][a-z0-9-]{0,39}$/;
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const quoted = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
let n = 0;
for (const id of Object.keys(services).sort()) {
    const svc = services[id];
    if (!svc || typeof svc !== 'object' || !svc.ready || typeof svc.ready.url !== 'string' || !svc.ready.url) continue;
    if (!ID.test(id)) {
        process.stderr.write(`ready-health: skip "${id}": not a service id\n`);
        continue;
    }
    let url;
    try {
        url = new URL(svc.ready.url);
    } catch {
        process.stderr.write(`ready-health: skip ${id}: ready.url is not a URL\n`);
        continue;
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        process.stderr.write(`ready-health: skip ${id}: ready.url must be an http(s) URL without credentials\n`);
        continue;
    }
    const lines = [`url = ${quoted(svc.ready.url)}`];
    const headers = svc.ready.headers && typeof svc.ready.headers === 'object' && !Array.isArray(svc.ready.headers) ? svc.ready.headers : {};
    for (const [name, value] of Object.entries(headers)) {
        if (!HEADER.test(name) || typeof value !== 'string' || /[\r\n\0]/.test(value)) {
            process.stderr.write(`ready-health: skip ${id} header ${JSON.stringify(name)}: not a header name and a single-line value\n`);
            continue;
        }
        lines.push(`header = ${quoted(`${name}: ${value}`)}`);
    }
    const file = path.join(tmp, `probe-${n++}.conf`);
    fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    const identity = readyIdentity ? readyIdentity(id, svc.ready) : null;
    if (readyIdentity && identity === null) process.stderr.write(`ready-health: ${id}: ready.service is not a service id; its ready body is not read\n`);
    process.stdout.write(`${id}\t${identity || '-'}\t${file}\n`);
}
if (n === 0) {
    process.stderr.write(`ready-health: ${inventory} names no service with a ready URL\n`);
    process.exit(1);
}
JS
then
    echo "ready-health: the inventory could not be read; keeping $OUT" >&2
    exit 2
fi

LINES=()
FAILED=0
N=0
: > "$TMP/answers"
while IFS=$'\t' read -r id identity cfg; do
    [ -n "$id" ] || continue
    body=$TMP/body-$((N++))
    # At most BODY_MAX+1 bytes of the body are kept (the +1 tells a cut body); the rest is still read and
    # dropped, so curl sees the whole answer and its exit code is what it always was: an answer that does
    # not finish within 5 s is a timeout (000), however much of it came. curl prints nothing but the code to
    # stderr (-s), so the code file holds three digits or the answer did not come.
    curl -s -o - --max-time 5 --connect-timeout 5 -w '%{stderr}%{http_code}' -K "$cfg" 2>"$body.code" \
        | { head -c $((BODY_MAX + 1)) > "$body"; cat > /dev/null; }
    rc=${PIPESTATUS[0]}
    # The body is judged at the time its answer completed, as `ovhost status` judges it (lib/commands/status.js).
    observed=$(date +%s%3N)
    code=$(cat "$body.code" 2>/dev/null)
    if [ "$rc" -ne 0 ] || ! [[ $code =~ ^[0-9]{3}$ ]]; then code=000; fi
    case "$code" in
        2??) value=1 ;;
        *)   value=0; FAILED=$((FAILED + 1)) ;;
    esac
    [ "$code" = 000 ] || printf '%s\t%s\t%s\t%s\t%s\n' "$id" "$identity" "$code" "$observed" "$body" >> "$TMP/answers"
    LINES+=("openvibe_service_ready{service=\"$id\"} $value")
done < "$TMP/probes"

# What each answer's body says, read by lib/ready-state.js exactly as `ovhost status` reads it: bound to the
# service asked (another service's answer is wrong_service and none of its checks are this one's), fresh
# (an old answer is stale, not degraded now) and complete (evidence that cannot be checked, or a body cut at
# BODY_MAX, is unverified), at the time the answer completed. A check is named only with its own fresh entry
# in `checks` that states it (required:false and fail, or required:true and skipped) and that the `degraded`
# list names; stale, missing or contradictory evidence names none, and writes _unverified instead.
# A 2xx that reads ready, and a plain 2xx (no readiness JSON), write nothing here;
# a non-2xx writes only wrong_service, since 0 already says not ready. Only a 2xx that reads degraded writes
# openvibe_service_degraded, for the check names it gives (the shared pattern, at most 20). None of this
# changes openvibe_service_ready or the exit code.
while IFS= read -r line; do
    [ -n "$line" ] && LINES+=("$line")
done < <(node - "$TMP/answers" "$READY_STATE" "$BODY_MAX" <<'JS'
const fs = require('fs');
const [answers, lib, maxText] = process.argv.slice(2);
const MAX = Number(maxText);
let readyState;
try {
    ({ readyState } = require(lib));
} catch {
    process.stderr.write('ready-health: cannot load lib/ready-state.js; no ready body is read\n');
    process.exit(0);
}
for (const row of fs.readFileSync(answers, 'utf8').split('\n')) {
    const [id, identity, code, observed, file] = row.split('\t');
    if (!id || !file || identity === '-') continue;
    const status = Number(code);
    const ok = status >= 200 && status < 300;
    let text = '';
    try {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(MAX + 1);
        let n = 0;
        for (let got; n < buf.length && (got = fs.readSync(fd, buf, n, buf.length - n, n)) > 0;) n += got;
        fs.closeSync(fd);
        text = buf.subarray(0, Math.min(n, MAX)).toString('utf8');
        // A JSON body cut at MAX cannot be checked whole: it reads as a broken body (unverified), never as
        // whatever its first part happens to say.
        if (n > MAX && /^\s*[{[]/.test(text)) text = '{';
    } catch {
        text = '';
    }
    const r = readyState({ ok, status, body: text }, { nowMs: Number(observed) || Date.now(), service: identity });
    if (ok ? r.state !== 'ready' : r.state === 'wrong_service') {
        process.stdout.write(`openvibe_service_ready_state{service="${id}",state="${r.state}"} 1\n`);
    }
    if (!ok || r.state !== 'degraded') continue;
    const names = [...new Set(r.degraded)].sort().slice(0, 20);
    // _unverified: no check really passed, or a listed check's evidence is not current (beside named ones too).
    if (!names.length || r.unconfirmed.length) names.push('_unverified');
    for (const name of names) process.stdout.write(`openvibe_service_degraded{service="${id}",check="${name}"} 1\n`);
}
JS
)

LINES+=("openvibe_service_ready_last_run_timestamp $(date +%s)")

if [ -d "$DIR" ]; then
    TMPFILE=$OUT.tmp.$$
    if ! {
        echo '# HELP openvibe_service_ready 1 when the service ready URL answered 2xx within 5 s, 0 when it did not.'
        echo '# TYPE openvibe_service_ready gauge'
        echo '# HELP openvibe_service_ready_state 1 for what the ready body says when it is more than the HTTP code (lib/ready-state.js).'
        echo '# TYPE openvibe_service_ready_state gauge'
        echo '# HELP openvibe_service_degraded 1 for each check a ready (2xx) service names as degraded in its own fresh ready body.'
        echo '# TYPE openvibe_service_degraded gauge'
        echo '# HELP openvibe_service_ready_last_run_timestamp Unix time of the last readiness check that ran to the end.'
        echo '# TYPE openvibe_service_ready_last_run_timestamp gauge'
        printf '%s\n' "${LINES[@]}"
    } > "$TMPFILE"; then
        rm -f "$TMPFILE"
        echo "ready-health: could not write $TMPFILE" >&2
        exit 2
    fi
    chmod 0644 "$TMPFILE" || { rm -f "$TMPFILE"; echo "ready-health: could not chmod $TMPFILE" >&2; exit 2; }
    if ! mv -f "$TMPFILE" "$OUT"; then
        rm -f "$TMPFILE"
        echo "ready-health: could not rename $TMPFILE to $OUT" >&2
        exit 2
    fi
fi

printf '%s\n' "${LINES[@]}"

[ "$FAILED" -eq 0 ] || exit 1
exit 0
