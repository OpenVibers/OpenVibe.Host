# Host firewall (proposal, owner decision)

Found 2026-09-26 during the WS-P task 3 web-drain proof: the host firewall is **off** (`ufw status: inactive`, no iptables rules for service ports). Anything that binds `0.0.0.0` answers on the public IP. That is how Live's port 3000 became reachable past Cloudflare and nginx from 2026-09-25 to 2026-09-26 (fixed: Live `ab8abff`, loopback socket).

Public listeners on 2026-09-26, all intended:

| Port | Proto | What |
|---|---|---|
| 22 | tcp | sshd |
| 80, 443 | tcp | nginx |
| 1935 | tcp | Live RTMP ingest (DNS-only `ingest.openvibe.live`) |
| 1936 | tcp | OpenRestream RTMP ingest |
| 3478, 5349 | tcp + udp | coturn |
| 49152–65535 | udp | coturn relay range (`min-port`/`max-port`) |
| 9710–9789 | tcp | nginx JSMPEG ports (bound to the public address) |
| 10000–10100 | udp (+ tcp) | Live mediasoup WebRTC (`MEDIASOUP_MIN_PORT`/`MAX_PORT` defaults), opened per session |
| 68 | udp | DHCP client |

Everything else (every service port 3000–4999, databases, metrics) is loopback-only today, but only by each service's own bind address.

**Proposal.** Default-deny inbound with the table above as the allow list:

```
sudo ufw default deny incoming && sudo ufw default allow outgoing
sudo ufw allow 22/tcp && sudo ufw allow 80,443/tcp && sudo ufw allow 1935,1936/tcp
sudo ufw allow 3478,5349/tcp && sudo ufw allow 3478,5349/udp && sudo ufw allow 49152:65535/udp
sudo ufw allow 9710:9789/tcp && sudo ufw allow 10000:10100/udp && sudo ufw allow 10000:10100/tcp
sudo ufw enable
```

Why it is not switched on without the owner:
- a wrong rule set can end SSH access (the provider's console is the only way back);
- it can break live WebRTC and TURN media, and the ranges must match `MEDIASOUP_*` and coturn;
- the provider's edge firewall may already filter some of these ports.

Enable it at a quiet time, with a second SSH session open, then run the browser check and a WebRTC publish and view.

## Applying a policy with `ovhost firewall` (rolls itself back)

`ovhost firewall` never enables anything by itself. `apply` refuses until the inventory has a `firewall` block
with a check that runs from another machine:

```json
"firewall": {
  "management": [{ "port": 22, "proto": "tcp" }],
  "verify": { "argv": ["/usr/local/bin/<probe>", "<public address>", "22"], "as": "<user>", "timeoutSeconds": 20 },
  "confirmSeconds": 180,
  "recovery": "the provider's web console"
}
```

The policy file is `{ "incoming": "deny", "outgoing": "allow", "allow": [{ "port": 22, "proto": "tcp" }, { "port": "49152:65535", "proto": "udp" }, …] }`.
Any other key, in the policy or in the inventory block, is refused: a key ovhost would ignore is a rule nobody
applies. `confirmSeconds` is 30-1800 and at least `verify.timeoutSeconds` (1-120) + 30, so the check can finish
before the deadline.

- `sudo ovhost firewall check <policy.json>` changes nothing: it says whether the policy keeps every management
  port (default 22/tcp; a rule limited to a source counts only when `management[].from` lists it) and prints the
  ufw commands.
- `sudo ovhost firewall apply <policy.json>` checks everything that can refuse before its first effect: the policy
  (exit 2 when it drops management access), the inventory block, that `verify.argv[0]` and ovhost itself exist,
  that `ufw status verbose` answers and that no change is pending (exit 1). Then it saves the ufw files (with their
  modes, and which were absent), `ufw status verbose` and whether ufw was active to
  `<stateDir>/firewall/pending.json` (root only), arms `ovhost-firewall-rollback-<id>.timer` (`systemd-run
  --on-active=<confirmSeconds> --on-unit-active=60s`, the service bounded by `RuntimeMaxSec=120`, running
  `ovhost firewall rollback --id <id> --inventory <the inventory apply loaded>`: the timer has systemd's clean
  environment, so an `OVHOST_INVENTORY` choice would otherwise be lost), and only then runs the ufw commands.
- One change is one revision: `<id>` is the time, the policy's hash and a random part. It stays only when
  - `ufw status verbose` read back is that revision: active, its defaults, exactly its rules, management access kept;
  - `verify` then exits 0 (reached from outside). Exit 1 means refused; anything else means the observer itself
    gave no answer, which does not prove the host failed;
  - the firewall read back after the check is the one the check ran against, and all this happened before the
    deadline.
- Its fate is one decision: the first of `keep` (apply, verified) or `restore` (apply unverified, the timer, the
  operator) to create `<stateDir>/firewall/decision-<id>.json`. The loser follows it: a timer that fires during the
  check wins, and apply then reports the rules restored (exit 3), never "applied"; a timer that fires after `keep`
  stops itself. A timer only ever touches its own `<id>`.
- Deciding and what follows (record, restore, drop the snapshot) run one at a time under
  `<stateDir>/firewall/decide.lock` (a kernel flock, freed when its holder dies; waited for up to 60 s): a timer
  that fires while apply restores waits and then finds nothing pending, instead of interleaving its ufw commands and
  recording a failure for rules that came back. A timer that finds a kept snapshot (apply was lost after deciding
  `keep`) records the change as applied and clears the pending gauge. `rollback` runs as root only.
- Restoring puts every saved file back with its mode, removes the ones that did not exist, brings ufw back to its
  old state (`ufw --force enable` when it was active but is not now: `ufw reload` skips an inactive firewall) and
  reads back: `ufw status verbose` must be what it was before. Then exit 3.
- If the restore fails (exit 4, manual intervention), the snapshot and the timer stay and the timer retries every
  minute. The failure is written to `last.json` and `history.jsonl` beside the snapshot and to
  `openvibe_firewall_restore_failed 1` (textfile collector), which pages (`OpenVibeFirewallRestoreFailed`).
  `sudo ovhost firewall status` shows it (exit 4) and `sudo ovhost firewall rollback` retries by hand. If nothing
  restores it, use the `recovery` path named in the message.
- `verify` must be an absolute path and must not name a loopback address (`127.*`, `::1`, `0.0.0.0`, `localhost`):
  a check from the host itself proves nothing about the way in. Use only a probe you are allowed to run: a plain
  TCP connect from a machine you control to the management port.

## OpenVibe.Mail (M1, 2026-11-07)

Inbound **TCP 25 only**. Stalwart M1 is receive-only: the rendered plan removes its submission
(587), SMTPS (465), POP3, Sieve and HTTPS listeners before they open. JMAP/management (8080) and
IMAP (143) stay on loopback; the Mail API (5250) is loopback behind nginx.

When the default-deny proposal above is enabled, add only:

```
sudo ufw allow 25/tcp
```

Do **not** add 587 or 465. If `sudo ss -ltnp | grep -E ':(587|465|993|995|4190)\b'` names Stalwart,
stop it and re-apply `deploy/stalwart/apply.js` before opening anything.

## The inventory's `firewall` block and `ovhost validate host`

[host.example.json](../host.example.json) carries a `firewall` block as the model: `management` (the ports a
policy must keep open, 22/tcp), `verify` (the approved outside TCP probe: `argv[0]` runs here and has a machine you
control elsewhere open a plain TCP connection to the public address and port; exit 0 reached, 1 refused, anything
else no answer), `confirmSeconds`, and `recovery` (the provider's out-of-band console). The approved probe is
[deploy/scripts/outside-tcp-probe.sh](../deploy/scripts/outside-tcp-probe.sh) (below).

`sudo ovhost validate host` reads that block and runs nothing. It warns, without failing, when the probe file is
missing or not executable by `verify.as` (the user it runs as; root without it), when it is a `#!` script that user
may not read (its interpreter could not open it), when that user does not exist, when anyone but root or that user
can rewrite the probe or replace it by writing to a directory on its way, its symlinks' targets included (whatever it
exits decides whether a policy is kept), when no probe is declared, or when no recovery path is named. Without a block it only
says so. Putting a `firewall` block into production's `/etc/openvibe/host.json`, and switching a firewall on, stay
the owner's decision.

## The outside TCP probe

`deploy/scripts/outside-tcp-probe.sh` is the approved check from another machine that `firewall.verify` names.
Install a root-owned copy, not a link into a checkout (`ovhost validate host` warns when anyone but root or
`verify.as` can rewrite the probe or a directory on its way, a link's target included):

```
sudo install -o root -g root -m 0755 deploy/scripts/outside-tcp-probe.sh /usr/local/bin/ov-outside-tcp-probe
```

Nothing runs it on a schedule, and installing it changes no rule.

```
ov-outside-tcp-probe [--via <ssh target>] [--timeout <seconds>] <public address> <port>
```

- It runs on the host. Over SSH it has a machine the owner controls (the observer) open one plain TCP connection
  to the address and port, and close it at once. No data is sent. The observer is the `ov-outside-probe` Host alias
  in the probe user's `~/.ssh/config`, or `--via user@host`. SSH runs with `BatchMode` and
  `StrictHostKeyChecking`, so there is no password prompt and an unknown observer key is no answer. The observer
  needs only `sh`, `bash` and `timeout`: the check is sent on stdin.
- Exit 0 reached, 1 refused, 3 no answer, 2 usage. No answer covers a connect that timed out (a drop, or the
  observer's own path), an observer SSH could not reach, and any reply that is not exactly one result line the
  probe sent. Only 0 and 1 are about the host: a blocked observer path does not prove the host failed.
- The address must be an IP literal that is not loopback or unspecified (no `127.*`, `0.*`, `::`, `::1`,
  `::ffff:7f..`, no short or octal forms). An observer with this host's `/etc/machine-id` is no answer: a
  connection from the host to itself never crosses its firewall. A host whose own `/etc/machine-id` is missing or
  empty could not tell such an observer apart, so it is no answer too (exit 3, before SSH runs).
- `--timeout` is the observer's connect timeout (1-60 s, default 5). The probe always ends within that + 12 s, so
  keep `firewall.verify.timeoutSeconds` above it (the default 20 fits the default 5).
