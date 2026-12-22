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

- `sudo ovhost firewall check <policy.json>` changes nothing: it says whether the policy keeps every management
  port (default 22/tcp; a rule limited to a source counts only when `management[].from` lists it) and prints the
  ufw commands.
- `sudo ovhost firewall apply <policy.json>` refuses a policy that drops management access (exit 2). Otherwise it
  saves the ufw files and state to `<stateDir>/firewall/pending.json` (root only), arms
  `ovhost-firewall-rollback-<id>.timer` (`systemd-run --on-active=<confirmSeconds>`, the service bounded by
  `RuntimeMaxSec=120`), and only then runs the ufw commands. Then it runs `verify`. Exit 0 from it means the port
  was reached from outside: the timer is stopped and the policy stays (exit 0). Exit 1 means refused. Anything else
  means the observer itself gave no answer, which does not prove the host failed. Either way the change is not
  verified, so the saved rules come back at once (exit 3).
- If that restore fails, the timer stays armed and retries (exit 4, manual intervention). Then use the
  `recovery` path named in the message. `sudo ovhost firewall rollback` restores a pending change by hand.
- `verify` must be an absolute path and must not name a loopback address: a check from the host itself proves
  nothing about the way in. Use only a probe you are allowed to run: a plain TCP connect from a machine you
  control to the management port.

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
