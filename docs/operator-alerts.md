# Operator alerts

## Production rotation and disk threshold check (2026-12-19)

Read-only check on `openvibe-ovh` at 2026-12-19 13:24 UTC:

- `/` and `/var/log` are on the same `/dev/md3` filesystem: 429,330,568 KiB total,
  316,942,700 KiB used, 90,505,604 KiB available (78% used; about 21.1% free).
- `logrotate.timer` is active with next trigger 2026-12-20 00:49:38 UTC. The last
  `logrotate.service` run was 2026-12-19 00:39:09 UTC and completed successfully
  (`Result=success`, exit status 0). `/etc/logrotate.d/nginx` rotates daily, keeps
  14 archives, and compresses them. The host has logrotate stanzas for system,
  PostgreSQL, Redis/Valkey, Prometheus, and Nginx logs. This proves the scheduler
  and listed policies, not that every application writes only to managed paths.
- The live `/etc/prometheus/rules/openvibe.yml` `DiskAlmostFull` rule fires below
  **10%** free for 10 minutes; `promtool check rules` reports 34 rules valid. This
  does not meet the requested 15% threshold. The rule in this PR is raised to 15%;
  production remains at 10% until the change is deployed and rechecked.

This is an operational check, not a disk cleanup or a production mutation.

Roadmap WS-H task 11. The host's Prometheus evaluates the rules in
[deploy/prometheus/openvibe-rules.yml](../deploy/prometheus/openvibe-rules.yml): targets down, error
rates, disk and memory, backups, deploy drift, the developer path, the Tools job proof, the browser check
of each release, the sign-in canary of every site ([auth-health.md](auth-health.md)), the readiness of
every service ([ready-health.md](ready-health.md)) and the relay itself. Until 2026-09-26 nothing
delivered them.

## Current host baseline versus 2026-11-18 (2026-12-19)

The hosting plan's November 18 table described a 4-vCPU, 15-GB-RAM, 96-GB-disk
VM with full 4-GB swap, 7.8 GB free disk, roughly 11 TB/month outbound, 70
running services, 61 databases/24 GB, and 857 GB B2 / 311 GB R2 / 21 GB local
Media storage. Those figures are historical. This read-only snapshot updates the
host and its counters; it does not benchmark the home Run node.

At **2026-12-19 13:38 UTC**, `openvibe-ovh` reported:

| Measure | Current evidence |
|---|---|
| CPU | 12 logical CPUs; guest reports Intel Xeon E5-1650 v4. The Dec 12–19 Prometheus window averaged **41.8% CPU** with a sampled five-minute peak of **99.96%**. Current CPU PSI `some` was 87.73% (10 s), 87.14% (60 s), and 86.69% (300 s); PSI `full` was 0%. |
| Memory | **125.7 GiB** total; **78.9 GiB available** at capture. Minimum available memory in the seven-day Prometheus window was 74.8 GiB. Current memory PSI `some`/`full` was 0%. |
| Swap | **1.0 GiB** total, **0.55 GiB free** at capture (about 45% used). Seven-day minimum free swap was 0.55 GiB; the November full 4-GiB swap condition is not current. |
| Root disk | **409.3 GiB** total, **302.2 GiB** used, **86.3 GiB** available (78% used, 21.1% free). `/var/log` shares this filesystem. Current I/O PSI `some` was 0.08% (10 s), 0.02% (60 s), 0.00% (300 s); `full` was 0%. |
| Network | Prometheus interface `eno1` counted **3.474 TB transmitted** and **1.599 TB received** over seven days. A straight 30-day extrapolation is about **14.9 TB transmitted/month**; interface bytes are not provider-billed egress and may include non-public traffic. |
| Services and databases | **71** running `openvibe-*` systemd services; **60** connectable PostgreSQL databases totaling **129 GB** by `pg_database_size`. |
| Present Media copies | Deduplicated by provider/key and excluding deleted objects: **1,380.245 decimal GB B2**, **1,019.298 GB R2**, and **14.911 GB local**. The hot-tier budget calculation counts each present R2 location and falls back to object size when location size is absent; that separate total is **1,033.816 GB**. The 14.518-GB difference reflects the distinct accounting definitions: per-location hot spend versus Billing's deduplicated, non-deleted provider/key set. |

Compared with November, available disk is up from 7.8 GB to 86.3 GiB and memory
and swap headroom are substantially higher. CPU is still burst-saturated: the
seven-day sample reached 99.96%, and current CPU PSI `some` remained above 86%
across 5 minutes. The 7-day NIC counters imply outbound volume above the old
11-TB/month estimate, but they are not a billing measurement. Media's present
B2 and R2 footprints are larger than the November figures. Use this snapshot in
place of the November values for planning; do not infer spare CPU from the
41.8% average alone.

## Parakeet production benchmark evidence (2026-12-19)

The November plan states that the shared Run node's `openvibe-asr` function
decodes 11 seconds of speech in 1.5 seconds on four threads. The Live #960 path
supports Run submission with local fallback, but the timing remains an
unverified benchmark claim.

Read-only production checks at 2026-12-19:

- Run's Prometheus counters show **0 active**, **0 queued**, and **135,573 ended**
  jobs at capture. These are global counters; no ASR-specific duration metric is
  exposed.
- One aggregate over `ov_run.run_jobs` filtered to the `openvibe-asr` artifact
  and the last 30 days exceeded the database's **10-second statement timeout**.
  It produced no count or timing result; this must not be interpreted as zero ASR
  jobs. No transcript, result, or identifying job data was selected.
- No fresh CPU benchmark was started. The Dec 12–19 host sample had a 99.96%
  five-minute CPU peak, and CPU PSI `some` was 86.69% over five minutes at the
  latest host check. Adding an artificial transcription workload would not be a
  safe way to establish current service performance.

To close the measurement gap, expose low-cardinality ASR counters/histograms for
audio seconds, decode milliseconds, Run wall milliseconds, and fallback count;
do not label or retain transcript text. Then compare representative production
segments by audio duration and path. Until that is available, keep **11 s / 1.5
s / four threads** marked as historical, not a measured current result.

## Hot storage budgets and production Billing evidence (2026-12-19)

Read-only production snapshot at 2026-12-19 13:06 UTC. In `ov_media`, active
revision 1 for `media.storage_policy` and `media.cost_tiers` has `{}` overrides,
so the service defaults apply to the native-object sweep:

| Native object class | Promotions/sweep | Demotions/sweep | Monthly USD ceiling | Tracked present R2 locations | Tracked bytes | Gross R2 Standard USD/month |
|---|---:|---:|---|---:|---:|---:|
| video | 3 | 10 | none configured | 1,014 | 1,033,816,279,823 | $15.507244 |
| image | 3 | 10 | none configured | 0 | 0 | $0 |
| download | 3 | 10 | none configured | 0 | 0 | $0 |
| game-asset | 3 | 10 | none configured | 0 | 0 | $0 |
| attachment | 3 | 10 | none configured | 0 | 0 | $0 |
| backup | 3 | 10 | none configured | 0 | 0 | $0 |

The legacy VOD sweep is separate: its defaults are **5 promotions and 10
demotions per sweep**. The native-object policy snapshot does not establish
whether the legacy promotion setting was overridden. Ten Media zones were
active and none had a `quota_bytes` limit.

At Media's configured R2 Standard rate of **$0.015 per decimal GB-month**
(1 GB = 1,000,000,000 bytes), the tracked present locations imply a gross
run rate of about **$15.51/month** if that volume stays flat. This is a
database snapshot, not a provider inventory, metered monthly usage, or an
invoice. The estimate excludes free allowances, credits, request charges,
and account terms. [Cloudflare's December 8 rate notice](https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/)
announces $0.0185/GB-month for new or resubscribed pay-as-you-go accounts from
2027-01-01 and existing pay-as-you-go accounts from 2027-03-15; contract rates
last until renewal. Use the actual account terms for an invoice comparison.

Billing evidence:

- The latest production Billing reconciliation finished at **2026-12-19
  13:06:45 UTC** with `ok=true`; all 13 stored journal, settlement, payout,
  receipt, subscription, and isolation checks passed. Those checks do not
  inspect Media storage usage or reconcile the provider invoice.
- In the last 30 days, `ov_billing.usage_records` had **zero** `media` /
  `gb-month` readings. At capture, `ov_media.billing_periods` had **zero**
  `gb-month` periods and `ov_media.billing_readings` had **zero** rows
  (sent, pending, or rejected).

The Media reporter defaults off (`MEDIA_BILLING_INTERVAL_MS=0`); when on it
aggregates only production project tenants for the newest closed UTC day.
First-party tenants without a project and sandbox tenants are excluded.
An enabled reporter without delivery configuration can aggregate eligible
usage but leave its readings queued. Zero rows alone do not establish the
reporter's effective production state or mean provider cost was zero.

**Pending evidence:** Confirm the deployed reporter's effective state using
approved read-only operational evidence, without recording credentials. Then
verify one closed UTC period with eligible usage: compare the period and
outbox reading to Billing's accepted reading by idempotency key, project,
subject, tier and quantity. Record pending or rejected receipts separately
from accepted ones; do not reconstruct a missed day from current locations.
Separately compare the provider's metered usage and invoice for its billing
period, after accounting for account rates, allowances, operations and scope.
Neither reconciliation is verified here. No production setting was changed;
monthly USD ceilings and any decision to enable or repair reporting remain
owner decisions.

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
