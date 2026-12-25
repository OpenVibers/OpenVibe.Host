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

## The outside TCP probe

`deploy/scripts/outside-tcp-probe.sh` is the approved check from another machine that `firewall.verify` names
(link it as `/usr/local/bin/ov-outside-tcp-probe`). Nothing runs it on a schedule, and adding it changes no rule.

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
