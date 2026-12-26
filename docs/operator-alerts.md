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

- Run's Prometheus snapshot gauges show **0 active**, **0 queued**, and **135,573 ended**
  jobs at capture. They count stored jobs by state across all workloads, not
  lifetime totals or ASR-specific work. No ASR-specific duration metric is exposed.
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

### `ovhost headroom`: today's readings decide batch work

`ovhost headroom [--prometheus <url>] [--json]` reads five instant queries and the alert-rule state from the host's
Prometheus. The queries are root disk free, 15-minute CPU busy, each service's worst event-loop `stat="p99"` over
15 minutes, whether `DiskAlmostFull` or `MemoryLow` is firing, and which scrape targets are up. `/api/v1/rules` shows
whether those two rules are installed and evaluating. The declared services are the inventory's scrape jobs
(`scripts/prometheus-config.js`). It answers three lanes:

| Lane | Answer |
|---|---|
| batch (remux, transcode, backfills) | `run` only when every reading is usable and inside its limit: disk free at least 15%, CPU at most 80%, event-loop p99 at most 0.25 s for every declared service, no disk or memory alert firing or pending (a pending `MemoryLow` means memory is below its line now). Each declared service and the node target must be up. `DiskAlmostFull` and `MemoryLow` must be installed and evaluated healthily within the last 3 minutes, because an empty firing list proves nothing without them. Otherwise `defer`, with each reason. A missing, NaN, null, empty or malformed sample (`0x1`, padded text), a required rule with no known state, a partial (warned) answer, more than one series where one is expected (a job reported twice included), a sample stamped more than 2 minutes from now (an answer that describes another moment), and an unreadable inventory all defer. A real 0 is a reading. |
| interactive | always `serve`. It is `strained` when the slowest event loop is over its limit. Request-serving work is never moved. |
| storage | `offload` finished media when disk free is below 20% or `DiskAlmostFull` fires, even when the CPU is busy or the rules are unverified. `keep` otherwise, and `unknown` with no disk reading. |

Exit code: 0 run, 1 defer, 2 Prometheus did not answer. A batch wrapper can gate itself with `ovhost headroom && …`.
The command only reads. It starts, stops and moves nothing, and no timer or job calls it yet.

### `ovhost headroom-proof`: seven matched days before and after a change

`ovhost headroom-proof --change <iso> [--prometheus <url>] [--json]` is the dated proof that a change helped or did
not. Use it around a change such as the day the headroom gate went on, or the day an approved synthetic load began.
It reads the seven days before the change and the seven after it, and pairs each day after with the day exactly seven
days earlier, so each pair has the same weekday and the same hours. Each day has four readings, all built on
`ovhost headroom`'s own queries:

| Reading | Per day |
|---|---|
| CPU busy | the mean of the 15-minute busy share |
| event loop | the worst service's p99, at its worst point in the day |
| disk alarm | the minutes the root disk was below `DiskAlmostFull`'s 15% line, counted from node_exporter, so a missing rule cannot read as "no alarm" |
| VOD batch | Media's waiting jobs (`media_jobs{status="queued"}`), the mean and the peak |

Each value comes from a 5-minute subquery, together with its own count of points. A day is covered only when
Prometheus has at least 95% of its 288 points. A pair counts only when both of its days are covered. A failed,
partial (warned) or NaN answer, more than one series, or a sample stamped at another moment is unknown, never 0. A
day after the change that is not over yet is pending and is not read. The event loop counts its points per service.
Every service in the inventory, and every service seen on either day of a pair, must be covered on both days, so a
service whose metrics stopped cannot lower the worst. Media exports `media_jobs` only for the statuses that have jobs.
While it reports any `media_jobs` series, an empty queue is a real 0, and a Media that reports none is no reading. The
before, after and change values cover only
the matched pairs. Exit `0` means every reading has all seven pairs matched. Exit `2` means the proof is not complete
yet, and the output says which day is missing and why. It only reads.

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

## Recurring errors and stuck loops

`sudo ovhost errors [<service>...]` reads the last 24 hours of each service's journal (its units, every worker
instance, its auxiliary units; read-only, with a 60-second deadline per read) and groups the error lines by shape: ids,
emails, addresses, times, query strings, values after a secret's name and every number but an HTTP 4xx/5xx status
(retry counts, ports, sizes) are folded, so one case is one group however many lines it wrote. A line that states its
own level (a JSON logger's `level`, `level=` or a leading `INFO`/`WARN`/`ERROR` tag) counts only at error or worse;
a line that states none counts at journal priority err or worse, or by an error word or status. Each group names the
service units its lines came from (systemd's own lines count for the unit they are about), and lines from any other
unit as `unattributed`. It shows the top 20 groups per service and counts the rest as `others`. A shape seen in each of
the last 6 hours (`--stuck-hours`) is a **stuck loop**, named once with its likely cause (`grant`, `source` or
`other`); the command then exits 1. It found Bench's outbox case of 2026-11-02 (every event retried for days without a
grant and an Events source) by hand; this does it in one command.

A read that failed, timed out, was capped at 50,000 lines short of the stuck window, held unparsable lines, or ran on
a journal that does not reach back over the stuck window says so (`partial read (...)`, `not read (...)`): a loop it
saw is real, but "no loop" is unknown, and the command exits 2. So does an inventory it could not load or a service
it does not list: nothing was read, and exit 1 always means a stuck loop.

`--metrics` updates `openvibe_error_groups.prom` in the textfile collector for the services it read, and leaves every
other service's lines as they were: `openvibe_error_loops{service}` (only when known),
`openvibe_error_groups_read_ok{service}` (0 after a failed or partial read) and
`openvibe_error_groups_last_run_timestamp_seconds{service}`. `OpenVibeErrorLoop` opens one ticket per service after
30 minutes, and `OpenVibeErrorGroupsUnread` one per service whose last read failed; both ignore a measurement older
than 3 hours. A missing textfile directory or a failed write is reported and exits 2.

`openvibe-errorgroups.timer` runs `ovhost errors --metrics` every hour (`deploy/systemd`). It is off until an operator
installs it (below); until then the gauges are never written and the rules stay quiet. Exit 1 (a loop found and
written) counts as a good run; exit 2 (a journal not read, the gauges not written, or `/etc/openvibe/host.json` missing
or refused) marks the unit failed. Nothing watches a failed unit, so `OpenVibeErrorGroupsMissed` opens one ticket when
no run has written the gauges for 3 hours (the timer stopped or failing): from then on the two rules above are quiet
because nothing is measured, not because nothing loops. A host that ran `--metrics` by hand without the timer gets it
too; install the timer, or remove `openvibe_error_groups.prom`.

## Commands

```bash
sudo ovhost alerts relay --dry-run   # what is firing, nothing sent
sudo ovhost alerts relay             # deliver now
sudo ovhost browser-watch --sites live --force   # check the current release now
sudo ovhost errors bench --json       # error groups and stuck loops, last 24 h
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
# Error groups (optional, off until you install it; feeds OpenVibeErrorLoop):
sudo cp /usr/local/lib/openvibe-host/deploy/systemd/openvibe-errorgroups.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now openvibe-errorgroups.timer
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

## Production host and execution placement (2026-12-19)

Read-only inventory of production host `ov-hil1`: Ubuntu 26.04.1 LTS, kernel 7.0.0-43-generic, x86_64,
Intel Xeon E5-1650 v4 at 3.60 GHz, 12 logical CPUs, 125.7 GiB RAM, and a 410 GiB root filesystem
(303 GiB used, 87 GiB available; 78% used). `systemd-detect-virt` reports `none`. The kernel exposes
cgroup v2 (`cgroup2fs`) with `cpuset`, `cpu`, `io`, `memory`, `pids`, `hugetlb`, `rdma`, `misc`, and
`dmem` controllers. The one exposed thermal sensor, `x86_pkg_temp`, read 52.0°C during this snapshot;
this is an instantaneous reading, not a sustained thermal test.

| Execution surface | Observed workspace/cache and ceilings | Classes and placement evidence |
|---|---|---|
| Hosted Computer service | Working directory `/opt/openvibe.computer`; no Link node or per-job workspace/cache was found on this host. Its service cgroup reported `cpu.max=max 100000` and `memory.max=max` (no cap at this level); `pids.max=143300`. | `openvibe-computer.service` active. Computer inventory/desktop placement is described by its service; it is not evidence of a local Link worker offer. |
| Hosted Run service | Working directory `/opt/openvibe.run`; no Link node or per-job workspace/cache was found on this host. Its service cgroup reported no CPU or memory cap at that level; `pids.max=143300`. | `openvibe-run.service` was active. No `openvibe-node` or Link worker appeared among the checked local units. The timer-driven, oneshot `openvibe-nodes.service` was inactive at capture; that is normal between runs and not evidence about execution capacity. Run-registered offers were not verified. |
| Link worker capability (documented contract) | A paired node keeps its workspace/config local. The worker advertises only enabled `function`, `code`, or `linux` classes declared in that local config and passing the boot-time sandbox/cgroup probe. Each job supplies wall, CPU, and memory limits; the worker also enforces process, I/O, and output limits. No local Link worker was identified here to verify an actual workspace root, cache path, per-job ceiling, or class offer. | Placement is driven by Run's resource offers. [Run #307](https://github.com/OpenVibers/OpenVibe.Run/pull/307) describes desktop placement; [Run #437](https://github.com/OpenVibers/OpenVibe.Run/pull/437) describes egress on an owner's desk host. This is capability documentation, not proof that a host is currently eligible. |

The local workspace, cache, per-job ceilings and advertised classes remain unverified. This local inventory does not
establish whether Run has remote offers or whether the node reporter is healthy. A leaf cgroup reporting `max` can
still inherit tighter CPU or memory caps from ancestors; ancestor limits were not measured. The service-scope
values are not a safe concurrency recommendation. The historical Dell A/B labels in the systems plan still need
direct inventory before those machines are assigned workloads.

## Compute estate and selected hosting offers (2026-12-19)

This is a read-only reconciliation for the Network sites-and-rooms compute item. The production Host inventory
projection on 2026-12-19 listed **1 node** (`Oregon 1`, provider `ovh`) and **63 service entries**. It does not
list a separate rented worker estate. Host's code can provision application machine roles, and
[`restore-drills.md`](restore-drills.md) records service-data restore practice; neither is evidence that each
provider VM is automatically provisioned, snapshotted, replaced, and accepted by a full-estate gate.

The latest recorded backup summary (`/var/lib/openvibe-host/backup-runs/20261219-033304.json`) was **not clean**:
**58** service records, **33 verified**, **1 ok**, **24 failed** (`ok=false`). Offsite transfer reported **ok=true**
with **0** offsite failures. An offsite copy is useful recovery evidence, but it does not turn the 24 failed service
records into a successful restore or prove a machine snapshot/replacement drill. No production change or restore was
performed for this audit. Do not treat this as an estate acceptance pass.

### Selected advertised offers

These are selected listings, not a market floor or proof of stock. No checkout was performed for this check; tax, setup, regional
availability, renewal terms and provider snapshot or replacement APIs were not independently verified.

| Source and date | Advertised price | Listed specs | Limits of the evidence |
| --- | --- | --- | --- |
| [ServerHost Christmas VPS sale](https://serverhost.com/blackfriday/2026/ad.html), December 2026 | **$12.88/year** | Linux KVM, 1 GB RAM, 1 vCPU, 15 GB NVMe; unmetered transfer on a shared 1 Gbps port | Promotional price shown on the provider's brochure. Stock, renewal terms and lifecycle controls were not verified. |
| [RackNerd VPS specials](https://www.racknerd.com/specials/), December 2026 | **$21.99/year** | KVM, 1 GB RAM, 1 vCPU, 20 GB SSD, 3 TB/month, 1 Gbps, 1 IPv4; multiple locations advertised | RackNerd says the rate recurs and provisioning is automatic after payment. No snapshot or replacement acceptance was verified. |
| [ColoCrossing's Los Angeles dedicated offer](https://lowendtalk.com/discussion/225156/colocrossing-dedicated-server-offers-los-angeles-100tb-bandwidth-from-49-99-month/p1), 2026-12-17 | **$49.99/month** | Xeon E3-1230v5, 32 GB DDR4, 960 GB SSD, 100 TB, 1 Gbps, /30 IPv4, Los Angeles; $59.99/month alternative with E3-1270v5 and 2 TB SSD | New sales only. Neither renewal nor snapshot, replacement or workload performance was verified. |

At the listed prices, the 1 GB ServerHost plan costs $9.11 less per year but offers 5 GB less disk space than the
RackNerd plan. The original WebHostingTalk search did not identify a qualifying December offer; this is a
search-coverage gap, not evidence that WebHostingTalk has no offers.

### Expired and older offers

- The [Black Friday/Cyber Monday discussion](https://lowendtalk.com/discussion/comment/4949563/) is a historical
  discovery index, even though its first post was edited on December 16. DartNode's promotion
  [ended November 30, 2026 at 11:59 p.m. CST](https://blog.dartnode.com/black-friday-2026-live/). Its retrospective
  records [$99/year dedicated servers](https://dartnode.com/landing/bf-2026), and its announcement advertised a
  $29/month Mini Dell i7 with 16 GB RAM. Those are expired offers, not a current floor or verification of the
  thread's separate claim about an under-$30/month 32 GB dedicated option.
- RackNerd's [Black Friday promotion](https://lowendtalk.com/discussion/223558) advertised a $15.98/year 1 GB plan.
  That past offer, the older ServerHost $59.99/year 8 GB quote and the prior October prices are not December offers.

### Decision and next evidence

The inventory supports **no additional worker machine** today: only one production OVH node is inventoried, the
latest service backup run has 24 failures, and the provider-machine lifecycle/acceptance path is not demonstrated.
Keep the expansion decision parked until a measured Run queue trigger justifies it and a disposable-box acceptance
check proves scripted provisioning, a restorable snapshot, replacement, and service-level acceptance. This report
does not approve spending. The required second-engine DeepSeek research run failed for all three questions with HTTP
402 `Insufficient Balance`; no balance was added and no API secret was exposed. Completing that required comparison
needs the owner to decide whether to replenish the research account or waive that engine. See the selected provider listings
above for the public price evidence used in this interim record.

## ServerHost offer and observed CPU suitability (2026-12-19)

The [ServerHost Christmas VPS sale](https://serverhost.com/blackfriday/2026/ad.html) lists an 8 GB Linux
KVM plan at **$55.99/year**, with **4 vCPUs, 120 GB NVMe**, and unmetered traffic over a shared 1 Gbps port. The
same page lists 4 GB for $29.99/year (2 vCPUs, 60 GB NVMe) and 16 GB for $111.99/year (4 vCPUs, 240 GB NVMe).
These are the provider's brochure prices, not a checkout receipt: stock/region, initial-vs-renewal price,
CPU model, snapshot support, provisioning API, and replacement controls are not stated there or were not checked.
The older quote is recorded in the historical section above.

| Candidate | Evidence available on 2026-12-19 | Suitability decision |
| --- | --- | --- |
| ServerHost 8 GB KVM, $55.99/year | The current sale page is the provider's price/spec source. A LowEndTalk review thread includes a user-posted CPU history image covering roughly July 31–August 6, with visible CPU-steal variation, and another November thread includes a contributor's report of about 90% sustained steal on a “high-performance” plan. Neither provides raw samples tied to this current 8 GB SKU, location, or host node; they are cautionary community evidence, not a measurement of this exact candidate. | **Not accepted for CPU-bound or time-bounded work.** There is no OpenVibe-owned instance or same-SKU/region benchmark, and no measured estate provisioning/snapshot/replacement acceptance. Consider only after a disposable, time-bounded trial captures at least 24 hours of steal and workload throughput in the intended region, then verify snapshot restore and replacement acceptance. No trial was started and no purchase was made. |

Sources: [ServerHost sale page](https://serverhost.com/blackfriday/2026/ad.html), [LowEndTalk ServerHost review and CPU history image](https://lowendtalk.com/discussion/219868/serverhost-reviews), and [LowEndTalk November CPU-steal discussion](https://lowendtalk.com/discussion/224008/serverhost-https-vpshostingservice-co-service-is-terrible). The community reports concern shared-CPU performance but cannot establish a current SKU's expected CPU steal. The separate DeepSeek research attempts for the broader comparative brief remain blocked by HTTP 402 `Insufficient Balance`; no account balance was changed. A full cross-engine comparison still needs an owner decision to fund that required research engine or waive it.
