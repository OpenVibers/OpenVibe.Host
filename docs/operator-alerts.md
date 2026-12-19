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

## Network, TLS, redirects and crawler reconciliation (2026-12-19)

Read-only production snapshot from `ov-hil1` at 22:29 UTC:

- **Zones and deployed names:** the Domains database has one active Cloudflare connection with 68 zones; the
  most recent zone sync is 2026-12-06 22:03 UTC. A live `dig NS` comparison matched all 68 saved delegations.
  Nginx has 172 distinct explicit DNS names; 170 are at or beneath those Cloudflare zones. `fc.tools` and
  `www.fc.tools` are the two unmatched names. `dig NS fc.tools` currently returns Cloudflare's
  `george.ns.cloudflare.com` and `jillian.ns.cloudflare.com`, but `fc.tools` is absent from Domains' synced zone
  rows. Domains also has 31 active Porkbun zone rows with empty `name_servers`, so those rows do not provide a
  saved delegation to compare.
- **TLS:** Certbot reports 68 installed certificates, none expired; one expires within 30 days and the minimum
  remaining validity is 30 days. `certbot.timer` is active (next run 23:13 UTC). The production-origin probe
  verified TLS for all 54 monitored public sites.
- **Redirects and crawler endpoints:** production GETs to all 54 monitored origins finished at HTTP 200 with
  valid TLS. Three roots redirect: `bench` to `https://openvibe.compare/ai`, `inventory` to
  `https://openvibe.my/inventory`, and `play` to `https://openvibe.games/achievements`. All 54
  `/robots.txt` endpoints returned HTTP 200. Fifty-two `/sitemap.xml` endpoints returned HTTP 200;
  `billing.openvibe.network/sitemap.xml` and `sources.openvibe.network/sitemap.xml` returned 404. This probe
  records endpoint status, not the contents of robots policies or sitemap entries.
- **Saved browser reports:** 54 configured sites have report files. At the audit read, 45 summaries passed and
  9 failed checks: JSON-LD (`report`, 2); browser errors (`chat`, `media-hub`); duplicate scripts (`community`,
  `bot`); axe (`network`, `trade`, `community`, `blog`, `media-hub`, `tips`). These summaries store check counts,
  not route-level evidence. Their timestamps range from 07:48 to 13:53 UTC, so they were 8.5 hours or older at
  the 22:29 UTC audit; the browser-check timer itself was active and had run at 22:21 UTC.

Follow-up from this reconciliation: refresh the missing `fc.tools` Domains zone entry and the empty Porkbun
delegation data; confirm whether the two sitemap 404s are intentional; refresh per-site browser evidence before
using its crawl, canonical, JSON-LD or accessibility findings as current. No DNS, certificate, redirect or site
configuration was changed.
