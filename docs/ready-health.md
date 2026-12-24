# Readiness check

A readiness check for every OpenVibe service on the production host. On 2026-11-05 openvibe.games
answered its `/api/ready` with 503 for eight hours while its process and `/metrics` stayed up: `TargetDown`
never fired and nobody knew. This notices.

`deploy/scripts/ready-health.sh` (openvibe-readyhealth.timer, every 5 minutes) reads the host inventory
(`/etc/openvibe/host.json`), and for every service with a `ready.url` — the same field `ovhost deploy`
polls — GETs that URL with the entry's `ready.headers` and a 5 s timeout. It writes node_exporter's
textfile collector in one rename:

| Answer | Means | Metric |
|---|---|---|
| 2xx | the service answers its readiness endpoint | `openvibe_service_ready{service="<id>"} 1` |
| any other status (a 500, a 503, a redirect), or no answer at all | not ready | `openvibe_service_ready{service="<id>"} 0` |
| a service with no `ready.url` | nothing declared to judge | no line |
| 2xx whose body is this service's own, fresh `openvibe-shared/ready` answer and reads degraded | ready, but a failed optional check or a skipped required one | `openvibe_service_ready{…} 1`, `openvibe_service_ready_state{service="<id>",state="degraded"} 1` and `openvibe_service_degraded{service="<id>",check="<name>"} 1` for each |
| the same with no check name to give | ready, but no check really passed | `openvibe_service_degraded{service="<id>",check="_unverified"} 1` |
| the same, but a check's own evidence is stale, missing or contradicts the list (its entry in `checks` is old, has no ISO time, is absent, passed, has no status or no `required`, or failed without being listed, or the body has no `degraded` list) | still degraded, but that check is not known to be degraded now | `state="degraded"` and `check="_unverified"` instead of its name, beside any check that is named |
| a synthetic (demo/QA) check, in `checks` with `synthetic: true` or in the body's `synthetic` map, failed or skipped | not counted (see the status section below) | never a `check` line and never `_unverified`; a body whose `degraded` list names only synthetic checks writes only `openvibe_service_ready{…} 1` |
| 2xx whose body names another service (or not the entry's `ready.service`) | another service answered this URL | `openvibe_service_ready{…} 1` and `openvibe_service_ready_state{…,state="wrong_service"} 1`; none of its checks |
| non-2xx whose body names another service | the same, and not ready | `openvibe_service_ready{…} 0` and `state="wrong_service"` |
| 2xx whose answer or a required check is old (or ahead of the clock) | stale evidence, not today's degraded | `state="stale"`; no check names |
| 2xx whose readiness evidence cannot be checked (no `service`, time or checks, mistyped fields, or a JSON body longer than 256 KiB) | unverified | `state="unverified"`; no check names |
| 2xx whose body says it is not ready (`ready: false`, a `failed` name) | a contradiction | `state="not_ready"` |

The body is read by `lib/ready-state.js`, the same reading `ovhost status` shows (the table below), so the
timer and the operator see one answer. It is bound to the service asked: its inventory id, or the entry's
`ready.service` when the service calls itself something else (an entry whose `ready.service` is not a
service id gets no body read, and a line on stderr). Another service's answer, an old one and one that
cannot be checked never supply this service's degraded checks.

`openvibe_service_ready` and the exit code still come from the HTTP code alone, as before this metric: a
body never turns a 2xx into 0 or fails the run, so `OpenVibeServiceNotReady` pages exactly as it did. A
2xx that reads `ready`, and a plain 2xx (no readiness JSON), write only the `openvibe_service_ready` line;
a non-2xx writes a state line only for `wrong_service`, since 0 already says not ready. Only check names
(the shared name pattern, at most 20 a service) are written; a check's detail or error text never is.

At most the first 256 KiB of a body is kept: curl writes through `head`, so a longer body never reaches the
disk, and the rest is read and dropped, so curl still sees the whole answer. The HTTP result is exactly the
one before the body was kept: an answer that does not finish within 5 s, or whose connection drops, is 0
however much of it came. A JSON body cut at 256 KiB is `unverified`, never read by its first part.

The body is judged at the time its answer completed, as `ovhost status` judges it, so the timer and the
operator agree on what is stale. A check is named only when its own entry in `checks` says explicitly that
it is degraded (`required: false` with status `fail`, or `required: true` with status `skipped`, as
openvibe-shared/ready writes them) at its own fresh ISO `checked_at`, and the body's `degraded` list names
it too. A missing status, a missing `required` or a missing `degraded` list is no evidence: the service
still reads degraded, and that check is not named: `check="_unverified"` is written instead, also when
another check of the same body is named (media current and cache stale gives `check="media"` and
`check="_unverified"`).

Every completed run also writes `openvibe_service_ready_last_run_timestamp` (Unix seconds), so a check
that stops running is noticed too.

## The run

`deploy/scripts/ready-health.sh` reads the inventory named by `OVHOST_INVENTORY` (default
`/etc/openvibe/host.json`), one service at a time, and writes
`/var/lib/prometheus/node-exporter/openvibe_service_ready.prom` in one rename, so Prometheus never reads
half a file. It prints the lines it wrote.

- **The inventory cannot be read** (missing, not JSON, no `services`, or no service with a ready URL): it
  exits 2 and leaves the previous file alone. An inventory that cannot be checked is not green.
- **No collector directory**: it writes nothing (the lines are still printed), so it is harmless off the
  host.
- **Exit code**: 0 every service is ready (degraded ones too) · 1 one service is 0 · 2 the inventory
  could not be read.
- **Secrets**: it reads no env file and prints nothing from one. A `ready.headers` value (for example the
  Tools gateway's `Host`) reaches curl through a mode-0600 temp file and is never echoed; the metrics are a
  service id, a check name or state and 0 or 1. At most 256 KiB of each ready body is kept, in the same
  private temp folder, for the run.

After a deploy, or to run it by hand now:

```bash
sudo systemctl start openvibe-readyhealth.service        # every service, now
sudo /usr/local/lib/openvibe-host/deploy/scripts/ready-health.sh   # the lines, without the unit
```

## The alert

Host keeps its rules in [deploy/prometheus/openvibe-rules.yml](../deploy/prometheus/openvibe-rules.yml);
nothing installs them automatically, so the copy in [Install](#install-once) is how a rule — this one and
the others — reaches `/etc/prometheus/rules/openvibe.yml`.

- `OpenVibeServiceNotReady` fires on `openvibe_service_ready == 0` for 15 minutes, severity `page`:
  > `games` has not been ready for 15 minutes (read its /api/ready; sudo ovhost status games)
- `OpenVibeServiceReadyMissed` fires when `openvibe_service_ready_last_run_timestamp` is more than
  20 minutes old (or is absent), severity `page`: the probe itself has stopped, so every service would
  look fine.
- `OpenVibeServiceDegraded` fires when a service has had an `openvibe_service_degraded` line for an hour,
  severity `ticket` (a high-priority item, never a page): the service answers 2xx but its
  `openvibe-shared/ready` body names degraded checks (an optional check failed, or a required one was
  skipped; `_unverified` when no check really passed). It still serves, so nobody is woken:
  > `cam` has answered ready but degraded for an hour (checks: media): it still serves; sudo ovhost status cam

  One alert per service, whatever checks it names: when its degraded checks change, the hour goes on. It
  names only that service, never the host. It holds only while the probe's last run is under 20 minutes
  old: a stopped probe leaves its last file in place, and that is `OpenVibeServiceReadyMissed`, not a
  degraded service. It resolves on the first run after the service reads healthy again.

All three travel the usual path ([operator-alerts.md](operator-alerts.md)).

`deploy/prometheus/openvibe-rules.test.yml` holds promtool unit tests for this alert: a service degraded
for an hour opens one ticket (not at 59 minutes, and it clears once the service reads healthy), and a
probe that stopped leaves an old degraded file that never fires it (`OpenVibeServiceReadyMissed` pages
instead). From a checkout:

```bash
promtool check rules deploy/prometheus/openvibe-rules.yml
promtool test rules deploy/prometheus/openvibe-rules.test.yml
```

CI runs both with a pinned promtool (`scripts/promtool.sh`), plus two broken copies of the rule that
each case must catch (`test/prometheus-rules-promtool.test.js`). The test file is not copied to the host.

## Install (once)

```bash
sudo cp /usr/local/lib/openvibe-host/deploy/systemd/openvibe-readyhealth.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now openvibe-readyhealth.timer
sudo cp /usr/local/lib/openvibe-host/deploy/prometheus/openvibe-rules.yml /etc/prometheus/rules/openvibe.yml
sudo promtool check rules /etc/prometheus/rules/openvibe.yml && sudo systemctl reload prometheus
```

The script lives in the `ovhost` CLI's own checkout (`/usr/local/lib/openvibe-host`), which
`sudo ovhost self-update` brings up to `main`; the unit runs it from there.

## `ovhost status`: what each service says about itself

The timer only knows 2xx or not. `sudo ovhost status` also reads the body a service writes with
`openvibe-shared/ready` and shows, for that service only:

| Shown | Means |
|---|---|
| `ready` | a 2xx with nothing below. A plain 2xx (no body, text, or JSON that claims no readiness, such as `{}` or `{"ok":true}`) also reads `ready`, and so does a legacy liveness body such as Computer's `/api/health` `{"status":"ok","service":"openvibe-computer"}` |
| `degraded(media)` | a 2xx naming the checks in the service's `degraded` list: optional checks that failed and required checks that were skipped, each named only when its own entry in `checks` says so explicitly (`required: false` and status `fail`, or `required: true` and status `skipped`) at its own ISO `checked_at` that is not stale, and the `degraded` list names it. The service still serves. `degraded(unverified)`: no check really passed (status `ok` with its own ISO `checked_at` that is not stale), or a degraded check's own evidence is stale, missing or contradicts the list. Beside a named check that is `degraded(media,unverified)`: media is current, another listed check is not |
| `STALE(db)` | a 2xx, but the answer (`since <time>`) or a required check is older than 15 minutes, or more than 60 seconds later than ovhost's clock |
| `UNVERIFIED(checked_at)` | a 2xx whose readiness body cannot be checked: JSON that does not parse or was cut off (`body`), no `service` (`service`), no ISO `checked_at` that is a real date, a `ready` that is not `true`/`false` (`ready`), a `status` other than `ready`/`degraded`/`not_ready` (`status`), a `failed`, `degraded` or `skipped` that is not a list (its name), no `checks` map, or checks that are not named checks or whose `required` is not `true`/`false` (`checks`), or a required check with no ISO time (its name). A bare claim such as `{"ready":true}` or `{"status":"ready"}` is `UNVERIFIED(service)`. Not ready |
| `NOT READY (200: db)` | a 2xx whose body says it is not ready: `ready: false`, status `not_ready`, any `failed` entry (one whose name cannot be shown included), or a required check that did not pass |
| `NOT READY (answered as chat)` | the body names another service: none of its checks, times or failures are shown for this one |
| `NOT READY (503: db)` | not a 2xx; the failed required checks the service named |
| `NOT READY (ECONNREFUSED)` | no answer |

A readiness body must name the service asked about in `service`: its inventory id, or the entry's
`ready.service` when the service calls itself something else. A body naming another service, or none,
never supplies this service's readiness, checks or failures. A JSON body claims readiness when it has
`ready`, `checked_at`, `checks`, `failed`, `degraded` or `skipped`, a `status` other than `ok`, or one of
these keys written another way (`Ready`, `checkedAt`, `STATUS`). Such a claim reads `ready` only with
this service's id, a `checks` map and its own ISO `checked_at`. A legacy liveness body (no claim:
`status` is `ok` or absent) may name the service by its id or as `openvibe-<id>`; any other name is
another service's answer.

Times are read as real calendar dates only: `2026-02-31`, `2025-02-29` or `24:00` is no time at all
(not the day it would roll into), for the answer's `checked_at` and for every check's, optional ones
included.

A skipped optional check is not `degraded`: it is listed under `skipped` in `--json`, and the service
still reads `ready` when another check passed. A time up to 60 seconds ahead (clock skew) counts as fresh.

A check the service marks `synthetic: true` (demo or QA data, a routing proof), or lists in the body's
`synthetic` map (name -> result, where `openvibe-shared/ready` puts such checks, never in `checks`), gets its
own line under the service, `demo/QA, not counted: demo_seed fail at <time>` (`pending` while its first run
has not finished), and never counts: it is not the check that
passed, it does not make the service degraded, stale, unverified or not ready, and its name leaves the
`failed`, `degraded` and `skipped` lists (`--json` lists it under `synthetic` with its status and time). A
`synthetic` that is not `true`/`false` is `UNVERIFIED(checks)`; a `synthetic` map that is not a map of named
results, or names a check that is also in `checks`, is `UNVERIFIED(synthetic)` and hides nothing. The HTTP answer stays the service's own:
a 503 is not ready here and for deploys, so keep a synthetic check optional (`required: false`).

`--json` adds `state`, `checkedAt` (the service's time, rewritten as ISO 8601 UTC; a time in any other
form is dropped), `observedAt` (when ovhost asked), the check names, `unconfirmed` (listed degraded checks whose own
evidence is not current), `unverified` (what could not be checked) and `answeredAs` (the other service's id). `ok` is true only for `ready`, `degraded` and
`STALE`: a 2xx the body does not contradict, bound to this service, with evidence that can be checked.
It shows only check names and times, never a check's detail or error text (the one exception is the
store word below). A degraded or stale service
says nothing about any other service.

### Which store answered

A PostgreSQL database in the inventory says what is configured, not what the running process uses. For
each service whose entry declares one, `ovhost status` adds the store that the service's own readiness
query says answered: openvibe-sdk's `db.ready()` runs `SELECT 1` on the serving handle and names its
adapter in the check's `detail.store`. This is shown beside readiness and does not change it:

| Shown | Means |
|---|---|
| `store=postgresql` | every passing, fresh check that names a store names `postgresql` |
| `STORE=PGLITE(not ov_live)` | a passing, fresh check names another store (the embedded development database, SQLite, ...): the declared database is not the one serving |
| `store=unreported` | the service answered for itself, but no passing, fresh check names a store (an older release, or a readiness route without one): configured only |
| `store=unknown` | the readiness answer cannot be used (no answer, another service's, not ready, unverified or stale): never read as PostgreSQL |
| `store=unchecked` | a database is declared but no `ready.url` |

A failed, skipped or old check never counts, even when it names `postgresql`, and neither does a synthetic
(demo/QA) check, whatever store it names. Only the `store` word is
read; a word that is not a plain name shows as `other`. `--json` carries it as `datastore`: `state`,
`declared` (the inventory's database names), `stores`, the `checks` that named them, and `reason`. A
service with no declared database has `datastore: null`. It does not say that the database named is the
declared one, or that writes, workers, Valkey or object storage work.

### `ovhost status --checks`: each component and its own time

`--checks` prints, under each service's row, one line for every named check in that service's own answer
(sorted by name, at most 64), with the check's own `checked_at` rewritten as ISO 8601 UTC:

| Shown | Means |
|---|---|
| `healthy` | status `ok`, with its own time, not older than 15 minutes (or more than 60 seconds ahead) |
| `degraded` | an optional check that did not pass, or a required check that was skipped: the service still serves |
| `stale` | status `ok`, but its time is old (or too far ahead) |
| `unavailable` | a required check that did not pass |
| `skipped` | an optional check that checked nothing |
| `unverified` | status `ok` with no usable time (`no time`): it proves nothing |

`optional` follows a check marked `required: false`. The answer's own `failed`, `degraded` and `skipped` lists
count too, as they do for the service's row: a component one of them names is never shown `healthy`, whatever its
check entry says. A component's word is its own: the service's word on
the row above is unchanged, and a bad component of one service says nothing about any other service or the
host. A service with no answer shows `no answer, so no checks to show`, one that answered as another service
shows none of that answer's checks, one whose checks cannot be read (a cut-off or broken body, no `service`, or a
`checks` that is not a map) shows `its answer could not be read (body|service|checks)`, and a plain 2xx shows
`no named checks in its answer`. A demo/QA check (`synthetic: true`, or one in the `synthetic` map) is never a
component: it keeps its own `demo/QA, not counted` line, and an answer with only such checks shows
`only demo/QA checks in its answer, not counted`. `--json` always
carries the same list as `ready.components` (`name`, `state`, `required`, `checkedAt`),
`ready.componentsOmitted` and `ready.componentsUnread` (`body`, `service`, `checks` or null). Without `--checks` the table is one row per service, as before.

## What it cannot see

- A 2xx says the readiness endpoint answered, not that the service works: a readiness route that forgets
  to check its database still looks green. It complements `/metrics` and `TargetDown`, it does not
  replace them.
- A service without `ready.url` is outside the check, and a ready URL that takes longer than 5 s counts
  as not ready.
- The inventory is root-owned and never committed; this check reads it and writes only the textfile.
