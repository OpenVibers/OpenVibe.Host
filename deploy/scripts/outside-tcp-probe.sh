#!/usr/bin/env bash
# The approved outside TCP probe for `ovhost firewall apply` (docs/host-firewall.md, inventory firewall.verify).
#
#   outside-tcp-probe.sh [--via <ssh target>] [--timeout <seconds>] <public address> <port>
#
# It runs on this host. Over SSH it has a machine the owner controls (the observer) open one plain TCP connection
# to <public address>:<port>, and closes it at once: no data is sent. The observer is an SSH target, by default
# the Host alias `ov-outside-probe` in the probe user's ~/.ssh/config (its HostName, User and IdentityFile). SSH
# runs with BatchMode and StrictHostKeyChecking: no password prompt, and an unknown observer key is no answer.
# The observer needs only sh, bash and timeout; the check is sent on stdin, so nothing is installed there.
#
# Exit: 0 reached (the connection opened) · 1 refused (the observer got a refusal) · 3 no answer (the connect timed
# out, the observer could not be reached, or it answered something this probe did not send) · 2 usage.
# Only 0 and 1 are about the host. A blocked or broken observer path is 3 and does not prove the host failed.
#
# The address must be an IP literal (a name could resolve differently on the observer) and not loopback or
# unspecified. An observer that turns out to be this host (the same /etc/machine-id) is no answer: a connection
# from the host to itself never crosses its firewall. A host whose own /etc/machine-id is missing or empty cannot tell
# such an observer apart, so it is no answer too, before SSH runs. <seconds> is the observer's connect timeout (1-60,
# default 5); the whole probe ends within <seconds> + 12 s, so firewall.verify.timeoutSeconds must be larger.
set -uo pipefail

VIA=ov-outside-probe
CONNECT=5

usage() { sed -n '2,/^[^#]/{/^#/s/^# \{0,1\}//p}' "${BASH_SOURCE[0]}"; }
bad() { echo "outside-tcp-probe: $*" >&2; exit 2; }
none() { echo "no answer: $*"; exit 3; }

ARGS=()
while [ $# -gt 0 ]; do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --via) [ $# -ge 2 ] || bad "--via needs an SSH target"; VIA=$2; shift 2 ;;
        --timeout) [ $# -ge 2 ] || bad "--timeout needs seconds"; CONNECT=$2; shift 2 ;;
        --) shift; ARGS+=("$@"); break ;;
        -*) bad "unknown option $1" ;;
        *) ARGS+=("$1"); shift ;;
    esac
done
[ ${#ARGS[@]} -eq 2 ] || bad "give the public address and the port (see --help)"
ADDR=${ARGS[0]}
PORT=${ARGS[1]}

# An SSH target is [user@]host or a config alias; never something ssh would read as an option.
[[ $VIA =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*(@[A-Za-z0-9_][A-Za-z0-9._-]*)?$ ]] || bad "--via must be an SSH target such as user@host or a config alias"
[[ $CONNECT =~ ^[1-9][0-9]?$ ]] && [ "$CONNECT" -le 60 ] || bad "--timeout must be a whole number from 1 to 60"
[[ $PORT =~ ^[1-9][0-9]{0,4}$ ]] && [ "$PORT" -le 65535 ] || bad "the port must be a whole number from 1 to 65535"

# Dotted decimal only: no leading zeros (0177.0.0.1 is 127.0.0.1 to the resolver), no short forms (127.1).
octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])'
if [[ $ADDR =~ ^$octet\.$octet\.$octet\.$octet$ ]]; then
    case $ADDR in
        127.*|0.*) bad "$ADDR is loopback or unspecified: the observer would test itself, not this host" ;;
    esac
elif [[ $ADDR =~ ^[0-9A-Fa-f:]+$ && $ADDR == *:* ]]; then
    # Expand to eight groups, then refuse :: and ::1, and the IPv4-mapped 127.x and 0.x (::ffff:7f00:1).
    [[ $ADDR == *::*::* || $ADDR == *:::* ]] && bad "$ADDR is not an IPv6 address"
    head=${ADDR%%::*} tail=
    [[ $ADDR == *::* ]] && tail=${ADDR#*::}
    IFS=: read -r -a hg <<<"$head"; IFS=: read -r -a tg <<<"$tail"
    fill=$((8 - ${#hg[@]} - ${#tg[@]}))
    if [[ $ADDR == *::* ]]; then [ "$fill" -ge 1 ] || bad "$ADDR is not an IPv6 address"
    else [ "$fill" -eq 0 ] || bad "$ADDR is not an IPv6 address"; fi
    groups=("${hg[@]}"); for ((i = 0; i < fill; i++)); do groups+=(0); done; groups+=("${tg[@]}")
    for g in "${groups[@]}"; do [[ $g =~ ^[0-9A-Fa-f]{1,4}$ ]] || bad "$ADDR is not an IPv6 address"; done
    n=(); for g in "${groups[@]}"; do n+=($((16#$g))); done
    if (( (n[0] | n[1] | n[2] | n[3] | n[4]) == 0 && ( ((n[5] | n[6]) == 0 && n[7] <= 1) || (n[5] == 65535 && ((n[6] >> 8) == 127 || (n[6] >> 8) == 0)) ) )); then
        bad "$ADDR is loopback or unspecified: the observer would test itself, not this host"
    fi
else
    bad "the address must be an IP literal (a name could resolve differently on the observer)"
fi

command -v ssh >/dev/null || none "ssh is not installed on this host"
command -v timeout >/dev/null || none "timeout is not installed on this host"

# Without this host's own machine-id an observer that is this host could not be told apart: that proves nothing.
mine=$(cat /etc/machine-id 2>/dev/null)
[ -n "$mine" ] || none "this host has no readable /etc/machine-id, so an observer that is this host could not be told apart"

# The check the observer runs, sent on stdin to its sh. Each result line starts with a word this probe chose, so
# a login banner or a broken shell can never read as a result.
read -r -d '' CHECK <<'EOF'
a=$1 p=$2 t=$3
printf 'OV-PROBE-ID %s\n' "$(cat /etc/machine-id 2>/dev/null)"
command -v bash >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 || { echo 'OV-PROBE-RESULT unable'; exit 0; }
out=$(LC_ALL=C timeout "$t" bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$a" "$p" 2>&1); rc=$?
if [ "$rc" -eq 0 ]; then echo 'OV-PROBE-RESULT reached'
elif [ "$rc" -eq 124 ]; then echo 'OV-PROBE-RESULT timeout'
else case $out in *'Connection refused'*) echo 'OV-PROBE-RESULT refused' ;; *) echo 'OV-PROBE-RESULT error' ;; esac
fi
EOF

OUT=$(printf '%s\n' "$CHECK" | LC_ALL=C timeout $((CONNECT + 12)) ssh -T \
    -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 \
    -o ServerAliveInterval=3 -o ServerAliveCountMax=2 \
    -- "$VIA" sh -s -- "$ADDR" "$PORT" "$CONNECT" 2>/dev/null)
RC=$?
[ "$RC" -eq 124 ] && none "the observer $VIA did not finish in $((CONNECT + 12)) s"
[ "$RC" -eq 0 ] || none "the observer $VIA could not be reached over SSH (exit $RC)"

ids=$(printf '%s\n' "$OUT" | grep -c '^OV-PROBE-ID ')
results=$(printf '%s\n' "$OUT" | grep '^OV-PROBE-RESULT ')
[ "$ids" -eq 1 ] && [ "$(printf '%s\n' "$results" | grep -c .)" -eq 1 ] || none "the observer $VIA did not answer with one result"

theirs=$(printf '%s\n' "$OUT" | sed -n 's/^OV-PROBE-ID //p')
[ "$theirs" = "$mine" ] && none "the observer $VIA is this host: a connection to itself never crosses its firewall"

case $results in
    'OV-PROBE-RESULT reached') echo "reached $ADDR port $PORT from $VIA"; exit 0 ;;
    'OV-PROBE-RESULT refused') echo "refused $ADDR port $PORT from $VIA"; exit 1 ;;
    'OV-PROBE-RESULT timeout') none "$ADDR port $PORT did not answer $VIA in $CONNECT s (a drop, or the observer's own path)" ;;
    'OV-PROBE-RESULT unable') none "the observer $VIA has no bash or timeout" ;;
    *) none "the observer $VIA could not open the connection (not a refusal)" ;;
esac
