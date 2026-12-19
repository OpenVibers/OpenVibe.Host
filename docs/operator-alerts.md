# Operator alerts

Roadmap WS-H task 11. The host's Prometheus evaluates the rules in
[deploy/prometheus/openvibe-rules.yml](../deploy/prometheus/openvibe-rules.yml): targets down, error
rates, disk and memory, backups, deploy drift, the developer path, the Tools job proof, the browser check
of each release, the sign-in canary of every site ([auth-health.md](auth-health.md)), the readiness of
every service ([ready-health.md](ready-health.md)) and the relay itself. Until 2026-09-26 nothing
delivered them.

## Seven-day CPU and event-loop comparison; batch placement (2026-12-19)

Read the local Prometheus API on `openvibe-ovh` without credentials or customer
fields. The seven-day sample window was 2026-12-12 13:29:40 through 2026-12-19
13:29 UTC; the live service's p99 series had 20,160 samples (one per minute).

- Host CPU utilization averaged **41.8%** over the seven days. The highest
  five-minute sampled utilization was **99.96%**. This is host-level utilization,
  not a per-process allocation or proof of spare capacity.
- Per-service `nodejs_eventloop_lag_seconds` summaries show a largest observed
  p99 of **4.13 s** (`report`) and a largest single lag sample of **21.45 s**
  (`design`). These are worst values in the window, not averages. The `live`
  service's largest p99 was **0.30 s**; its largest lag sample was **0.63 s**.
- Queries used `avg_over_time((1 - avg by (instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])))[7d:5m])`,
  corresponding `max_over_time` for host CPU, and `max_over_time` over the
  `stat="p99"` and `stat="max"` event-loop series.

The measurements show burst saturation and occasional severe event-loop delay;
keep variable batch work away from production request-serving processes.

| Work | Primary placement | Fallback | Guard |
|---|---|---|---|
| VOD/clip transcription | Shared Run node, Parakeet, as in Live #960 | The existing local transcription fallback on that node; if both paths fail, retain the job for retry rather than moving it to the production Host | Background queue; cap concurrency and yield to live inference. Host is not a transcription fallback. |
| Build and test | GitHub Actions reusable Linux workflow (`.github/workflows/ci.yml`) | Retry on the hosted runner; if unavailable, leave queued for a later runner. No production-host fallback is approved or evidenced. | Keep build/test outside production. The Nov 17 unit comments describe a four-core host; the Dec 19 live check reports 12 logical CPUs. Any future self-hosted runner needs an isolated non-production worker and resource limits. |

This matrix records placement and failure behavior; it does not add a new
runner or change transcription routing.

## The path

```
Prometheus (127.0.0.1:9090)  ──GET /api/v1/alerts──▶  ovhost alerts relay   (openvibe-alerts.timer, every 2 min)
                                                          │  Host's service token (network.operator.alert)
                                                          ▼
                                   OpenVibe.Network POST /internal/operator/alerts
                                   (network.operator-alerts-request@1: the complete firing set)
                                                          │
                                                          ▼
                    an OPERATOR_ALERT notification (category admin) to the owner account:
                    the bell, web push and the realtime badge
```

- **Opened**: an alert that was not firing pages at once. Severity `page` is a critical notification and
  `ticket` a high one.
- **Reminded**: the alert pages again once a day while it stays open.
- **Resolved**: a notice goes out when the alert drops out of the firing set.
- **Recipients**: `OWNER_USERNAME` in Network's environment, plus the comma-separated `OPERATOR_ALERT_USERNAMES`.
- **What leaves the host**: the alert name, severity, summary, description, `service` label and start time.
  Instance and job labels stay on the host; the fingerprint is a hash of the labels.
- **A browser-check alert says what failed**: `OpenVibeBrowserCheckFailed` also carries up to five `details`
  from `/var/lib/openvibe-host/browser-watch/<site>.json` (the route, the check, the axe rule and impact, up to
  five target selectors, the rule's help text and Deque University page, the failing page's own URL, a console
  error, a viewport width, a status, overflow offenders), the release sha resolved to the full commit, the
  commit's page (`git.openvibe.codes` when the repository is mirrored there, else `github.com`), when the check
  ran and since when the alert has been failing. Network turns them into the notification's sentence, a facts
  table, action links and a next step.
- **Links are built on the host and allowlisted**: https only, and the host must be one of the network's own
  domains (from the contracts service manifests), `git.openvibe.codes`, `github.com` or
  `dequeuniversity.com`; anything else is dropped. Every string is text and is escaped where a notification
  shows it.
- **Pending alerts** (inside their `for:` window) are not sent.
- **Prometheus unreachable**: the relay sends nothing, because an empty set would resolve every open alert.
- **Relay failures**: `openvibe_alert_relay_last_run_ok` and `openvibe_alert_relay_last_success_timestamp_seconds`
  record them, and `OpenVibeAlertRelayFailing` pages as soon as delivery works again.

## The release UX check

`ovhost browser-watch --sites live,network,…` (openvibe-browsercheck.timer, every 5 minutes; the unit lists all 52
public sites: since 2026-10-15 the twelve products built after the first list, Tips and VIP since they were unparked,
and since 2026-11-02 the thirteen sites launched after that, from Design to Tours; `test/browsercheck-unit.test.js`
fails when a public service on the host is not watched) reads each watched site's
`/release.json`. For a release it has not checked yet, or once a day, it runs
[scripts/browser-check.js](../scripts/browser-check.js) in Chrome as the unprivileged `ovcheck` account (never
root): routes × widths, console errors, overflow, duplicate scripts, no-JS content, axe, navigation growth.

- **Confirmation**: a failure is re-run once before it counts.
- **Outcome**: the result is kept in `/var/lib/openvibe-host/browser-watch/<site>.json` and written to
  `openvibe_browsercheck.prom`.
- **Paging**: `OpenVibeBrowserCheckFailed` (severity page) pages through the relay, naming the release and the
  number of failing checks.
- **Runs that never finish**: a run that broke (exit 2, e.g. Chrome missing) records nothing and is retried
  on the next tick, and `OpenVibeBrowserCheckMissed` notices a site with no finished check for 26 hours.
- **Cost**: a check of openvibe.live takes about a minute on the host.
- **Setup**: Chrome comes from Google's apt repository (`google-chrome-stable`, updated with the system), and
  `ovcheck` is a system account whose home is `/var/lib/ovcheck`.

The first run over all 23 sites (2026-09-26) took 10 minutes and found two real regressions:

- Search's palette ignored the network theme, so the shipped widget failed color-contrast (fixed in Search `78fe5cd`);
- Billing's `/policy` had a table scroller keyboard users could not reach (fixed in Billing `db8109c`).

The release is its own series (`openvibe_browser_check_release_info`), so a failure keeps one alert across releases.

- **A settle window:** a release is judged once its process has run 3 minutes (`/release.json` `booted_at`). This stops a restart's reconnecting sockets from paging.
- **Confirmation:** the confirming second run of a failure waits a minute.
- **What failed:** the axe rules (with their help text and Deque help page), targets, console errors, overflow
  offenders, duplicate scripts, JSON-LD the page does not show and statuses are in
  `/var/lib/openvibe-host/browser-watch/<site>.json` under `details`; the relay sends the first five to Network.

## Commands

```bash
sudo ovhost alerts relay --dry-run   # what is firing, nothing sent
sudo ovhost alerts relay             # deliver now
sudo ovhost browser-watch --sites live --force   # check the current release now
systemctl list-timers openvibe-alerts.timer
```

## Install (once)

```bash
sudo cp /usr/local/lib/openvibe-host/deploy/systemd/openvibe-alerts.{service,timer} /etc/systemd/system/
sudo cp /usr/local/lib/openvibe-host/deploy/systemd/openvibe-browsercheck.{service,timer} /etc/systemd/system/
sudo cp /usr/local/lib/openvibe-host/deploy/systemd/openvibe-authhealth.{service,timer} /etc/systemd/system/
sudo cp /usr/local/lib/openvibe-host/deploy/systemd/openvibe-readyhealth.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now openvibe-alerts.timer openvibe-browsercheck.timer openvibe-authhealth.timer openvibe-readyhealth.timer
# Chrome and the check account (once):
curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | sudo gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg
echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" | sudo tee /etc/apt/sources.list.d/google-chrome.list
sudo apt-get update && sudo apt-get install -y google-chrome-stable
sudo useradd --system --home-dir /var/lib/ovcheck --create-home --shell /usr/sbin/nologin ovcheck
sudo cp /usr/local/lib/openvibe-host/deploy/prometheus/openvibe-rules.yml /etc/prometheus/rules/openvibe.yml
sudo promtool check rules /etc/prometheus/rules/openvibe.yml && sudo systemctl reload prometheus
```

Network grants the `host` principal `network.operator.alert` (Network `server/identity/principals.js`), and the
relay uses the same credentials as release notifications, from `/etc/openvibe/host.env`.
