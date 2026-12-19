# Operator alerts

Roadmap WS-H task 11. The host's Prometheus evaluates the rules in
[deploy/prometheus/openvibe-rules.yml](../deploy/prometheus/openvibe-rules.yml): targets down, error
rates, disk and memory, backups, deploy drift, the developer path, the Tools job proof, the browser check
of each release, the sign-in canary of every site ([auth-health.md](auth-health.md)), the readiness of
every service ([ready-health.md](ready-health.md)) and the relay itself. Until 2026-09-26 nothing
delivered them.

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

## Compute estate and low-end price floor (2026-12-19)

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

### Market floor snapshot

Listings checked on 2026-12-19 are leads, not purchase verification. No checkout was submitted; stock, tax, setup,
renewal, snapshot APIs, and automated replacement were not independently verified unless the listing states them.

| Source and date | Listed offer | Term/specs | Lifecycle evidence and caveat |
| --- | --- | --- | --- |
| [LowEndBox RackNerd Christmas 2026](https://lowendbox.com/blog/giveaway-racknerds-massive-christmas-2026-giveaway-has-started-win-an-asus-rog-xbox-handheld-apple-airpods-pro-3-and-tons-more-get-a-1gb-vps-for-only-15-98-year/comment-page-1/), current listing | **$21.99/year** | KVM, 1 GB RAM, 1 vCPU, 20 GB SSD, 3 TB/month, 1 Gbps, 1 IPv4; listing offers multiple locations | Listing says annual recurring at same price and instant deployment. Does not document snapshots or replacement/estate acceptance. Checkout and stock not checked. |
| [LowEndTalk ColoCrossing LA dedicated offer](https://lowendtalk.com/discussion/225156/colocrossing-dedicated-server-offers-los-angeles-100tb-bandwidth-from-49-99-month/p1), 2026-12-17 | **$49.99/month** | Xeon E3-1230v5, 32 GB DDR4, 960 GB SSD, 100 TB, 1 Gbps, /30 IPv4, Los Angeles; alternative $59.99/month with E3-1270v5 and 2 TB SSD | New sales only; listing gives no renewal or automated snapshot/replacement/acceptance evidence. Old CPU platform; assess workload benchmarks before considering. Checkout not checked. |
| [LowEndTalk Christmas/Cyber Monday megathread](https://lowendtalk.com/discussion/comment/4949563/), edited 2026-12-16 | Advertises a **$99/year dedicated** floor and 32 GB dedicated under $30/month | Mega-thread aggregates multiple provider offers | Community explicitly says listing does not guarantee provider/service. Treat as a discovery index; individual current stock, specs, terms, and checkout must be verified. |
| WebHostingTalk | **No qualifying current December 2026 offer surfaced** in the indexed searches for VPS/dedicated offers | No price/spec row recorded | This is a search-coverage gap, not proof that WHT has no offers. |

LowEndBox's separate Black Friday RackNerd page advertised a lower **$15.98/year** 1 GB plan, but the current
Christmas listing supersedes it with $21.99/year; keep the BF price out of the live floor. The source plan's older
ServerHost $59.99/year 8 GB figure and all prior October prices remain historical, not current verified offers.

### Decision and next evidence

The inventory supports **no additional worker machine** today: only one production OVH node is inventoried, the
latest service backup run has 24 failures, and the provider-machine lifecycle/acceptance path is not demonstrated.
Keep the expansion decision parked until a measured Run queue trigger justifies it and a disposable-box acceptance
check proves scripted provisioning, a restorable snapshot, replacement, and service-level acceptance. This report
does not approve spending. The required second-engine DeepSeek research run failed for all three questions with HTTP
402 `Insufficient Balance`; no balance was added and no API secret was exposed. Completing that required comparison
needs the owner to decide whether to replenish the research account or waive that engine. See the live offers linked
above for the built-in-search evidence used in this interim record.

## ServerHost offer and observed CPU suitability (2026-12-19)

The current [ServerHost Christmas VPS sale](https://serverhost.com/blackfriday/2026/ad.html) lists an 8 GB Linux
KVM plan at **$55.99/year**, with **4 vCPUs, 120 GB NVMe**, and unmetered traffic over a shared 1 Gbps port. The
same page lists 4 GB for $29.99/year (2 vCPUs, 60 GB NVMe) and 16 GB for $111.99/year (4 vCPUs, 240 GB NVMe).
These are the provider's present sale-page claims, not a checkout receipt: stock/region, initial-vs-renewal price,
CPU model, snapshot support, provisioning API, and replacement controls are not stated there or were not checked.
The older $59.99/year 8 GB quote is not the current listed price.

| Candidate | Evidence available on 2026-12-19 | Suitability decision |
| --- | --- | --- |
| ServerHost 8 GB KVM, $55.99/year | The current sale page is the provider's price/spec source. A LowEndTalk review thread includes a user-posted CPU history image covering roughly July 31–August 6, with visible CPU-steal variation, and another November thread includes a contributor's report of about 90% sustained steal on a “high-performance” plan. Neither provides raw samples tied to this current 8 GB SKU, location, or host node; they are cautionary community evidence, not a measurement of this exact candidate. | **Not accepted for CPU-bound or time-bounded work.** There is no OpenVibe-owned instance or same-SKU/region benchmark, and no measured estate provisioning/snapshot/replacement acceptance. Consider only after a disposable, time-bounded trial captures at least 24 hours of steal and workload throughput in the intended region, then verify snapshot restore and replacement acceptance. No trial was started and no purchase was made. |

Sources: [ServerHost sale page](https://serverhost.com/blackfriday/2026/ad.html), [LowEndTalk ServerHost review and CPU history image](https://lowendtalk.com/discussion/219868/serverhost-reviews), and [LowEndTalk November CPU-steal discussion](https://lowendtalk.com/discussion/224008/serverhost-https-vpshostingservice-co-service-is-terrible). The community reports concern shared-CPU performance but cannot establish a current SKU's expected CPU steal. The separate DeepSeek research attempts for the broader comparative brief remain blocked by HTTP 402 `Insufficient Balance`; no account balance was changed. A full cross-engine comparison still needs an owner decision to fund that required research engine or waive it.
