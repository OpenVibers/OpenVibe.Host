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

## Seven-day CPU and event-loop notes; batch placement (2026-12-19)

The earlier Prometheus notes cover roughly December 12–19 UTC. They report
41.8% average host CPU and a 99.96% peak among five-minute CPU readings.
For event-loop delay (`nodejs_eventloop_lag_seconds`), the notes record
maximum observed `stat="p99"` readings of 4.13 s for Report and 0.30 s for
Live, and maximum observed `stat="max"` readings of 21.45 s for Design and
0.63 s for Live. These are maxima of sampled gauges. In particular, 4.13 s
is **not** a seven-day p99 of event-loop delays.

The raw export is not available for this recheck, so the exact original UTC
bounds, event-loop query step, full series labels, and point counts are
**unverified**. The previous count of 20,160 cannot be for one one-minute
series over seven days: there are at most 10,081 points, even with both ends
included. Do not infer the actual cadence or number of series from that count,
or use these notes as a verified before/after comparison.

For a repeatable capture, save the exact UTC start/end, query and output step,
the complete Prometheus labels (including instance and service where
present), and point count for each series. The recorded CPU query was
`avg_over_time((1 - avg by (instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])))[7d:5m])`,
with `max_over_time` for the peak. Save the matching CPU series and record the
event-loop `stat="p99"` and `stat="max"` maxima separately, without combining
unlike series. A period-wide p99 needs raw delays or compatible histogram
data, not maxima of p99 gauges.

### Current routing (code, not a live configuration audit)

| Work | Implemented path | When the selected path is unavailable |
|---|---|---|
| Live speech segments | [Live #960](https://github.com/OpenVibers/OpenVibe.Live/pull/960) routes only live Parakeet speech to shared Run when Run is configured. Live still needs the [local Parakeet binary and model, and a language that selects Parakeet](https://github.com/OpenVibers/OpenVibe.Live/blob/9c02763465c0714285c933be2c0be07be5662711/server/ai/transcribe.js#L63-L88). `ASR_ENGINE=whisper` bypasses Parakeet and Run. | [Local Parakeet](https://github.com/OpenVibers/OpenVibe.Live/blob/9c02763465c0714285c933be2c0be07be5662711/server/ai/transcribe.js#L335-L352) can run on Live when Run is unconfigured or fails. On a configured Run failure, `LIVE_ASR_LOCAL_FALLBACK=off` skips local Parakeet, but [the outer decoder can still use local Whisper if installed](https://github.com/OpenVibers/OpenVibe.Live/blob/9c02763465c0714285c933be2c0be07be5662711/server/ai/transcribe.js#L475-L489). Production's settings and installed decoders were not checked. |
| Finished VODs and clips | [Both can run a configured OpenVibe.AI workflow](https://github.com/OpenVibers/OpenVibe.Live/blob/9c02763465c0714285c933be2c0be07be5662711/server/ai/ai-analysis.js#L302-L373). Otherwise, [the batch path uses OpenVibe.AI for HTTP media when that service is enabled, or local decoding when it is not selected](https://github.com/OpenVibers/OpenVibe.Live/blob/9c02763465c0714285c933be2c0be07be5662711/server/ai/media-analysis.js#L251-L267). Neither path is #960's shared Run lane. | The selected path handles retries or failures. A failed OpenVibe.AI read does not automatically move to Run or trigger a local decode. |
| This repository's GitHub Actions build/test | [Host CI](../.github/workflows/ci.yml) delegates the test job to a reusable workflow pinned by commit. Its test job uses GitHub-hosted [`ubuntu-latest`](https://github.com/OpenVibers/OpenVibe.Shared/blob/aa570e4815063dc65624a6a486038d83ff6f6ec0/.github/workflows/test.yml#L102-L104); the runner image itself is not pinned. | This workflow has no production-host fallback. OpenVibe Forge is separate: [its runner history](https://github.com/OpenVibers/OpenVibe-Git/pull/239) documents CI sharing a production host and the admission guard for its CPU pressure. |

**Proposed placement:** move variable batch work away from request-serving
processes. Use an isolated worker, limit concurrency, and retry on approved
workers rather than adding a production-host fallback. Measure current and
proposed placements under the same workload before claiming a gain. This
document changes no routing, runner, or live setting.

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

`ovhost browser-watch --sites live,network,…` (openvibe-browsercheck.timer, every 5 minutes) reads
`/release.json` for each watched site. The checked-in unit lists 54 site IDs at this audit;
`test/browsercheck-unit.test.js` checks that the host’s public services are watched.
For a new release, or once a day for an unchanged passing release, it runs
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

## Network, TLS, redirects and crawler reconciliation (2026-12-19)

Read-only production snapshot from `ov-hil1` at 22:29 UTC:

- **Zones and deployed names:** the Domains database had one active Cloudflare connection with 68 saved
  zones, last synced on 2026-12-06 at 22:03 UTC. The audit's public NS results matched all 68 saved
  delegations. Of 172 distinct explicit Nginx server names, 170 were at or beneath those saved zones.
  The two unmatched names were `fc.tools` and `www.fc.tools`. At capture, `fc.tools` was delegated to
  `george.ns.cloudflare.com` and `jillian.ns.cloudflare.com`, but it was absent from that connected
  account's saved inventory. Public delegation does not establish account ownership. Domains also
  had 31 active Porkbun zone rows with empty `name_servers`; there was no saved delegation to compare
  for those rows.
- **TLS:** Certbot listed 68 managed certificates, none marked expired; the shortest displayed remaining
  validity was about 30 days. This whole-day display does not establish an exact 30-day cutoff.
  `certbot.timer` was active (next run 23:13 UTC); the production-origin probe verified TLS for all
  54 monitored public sites.
- **Redirects and crawler endpoints:** production GETs to all 54 monitored origins finished at HTTP 200 with
  valid TLS. Three roots redirected: `bench` to `https://openvibe.compare/ai`, `inventory` to
  `https://openvibe.my/inventory`, and `play` to `https://openvibe.games/achievements`. All 54
  `/robots.txt` endpoints returned HTTP 200. Fifty-two `/sitemap.xml` endpoints returned HTTP 200;
  `billing.openvibe.network/sitemap.xml` and `sources.openvibe.network/sitemap.xml` returned 404. This probe
  records endpoint status, not the contents of robots policies or sitemap entries.
- **Saved browser reports:** all 54 configured sites had saved reports. Of those, 45 passed and
  **nine site reports** showed one or more failed checks: JSON-LD (`report`, two reported failures);
  browser errors (`chat`, `media-hub`); duplicate scripts (`community`, `bot`); axe (`network`,
  `trade`, `community`, `blog`, `media-hub`, `tips`). The same site can fail more than one
  check. The audit records summary counts; the underlying failed report can also retain the route
  and viewport in `details` where available.
- **Report freshness:** saved checks at 07:48–13:53 UTC were 8h36–14h41 old at 22:29 UTC. An unchanged
  release's passing result can be reused for 24 hours; failed results are due for a retry after
  30 minutes. The nine failed reports were all overdue for a retry. The timer's 22:21 UTC trigger
  does not establish a successful check or a newly written report.

Follow-up: confirm whether `fc.tools` is in the authorized Cloudflare account or is managed separately,
and identify an authoritative source for the 31 Porkbun delegations before proposing an inventory
refresh. Both are unverified. Confirm whether the two sitemap 404s are intentional. Match refreshed
browser reports to the current release and inspect the applicable route and viewport before treating
the crawler, canonical, JSON-LD or accessibility results as current. No DNS, certificate, redirect or
site configuration was changed.
