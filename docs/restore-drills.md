# Restore drills (roadmap Wave 22)

A drill restores a service's database from its latest `ovhost backup`, starts a second instance of the
service on a spare loopback port against the restored copy, and compares its answers with production.
The production instance is never touched.

The inventory `drill` block maps each database to its `DATABASE_URL` and `DATABASE_DIRECT_URL` setting. A drill selects the newest good logical dump, checks it with `pg_restore --list`, restores it into a scratch database under a temporary role, and starts a sandboxed second instance. It compares declared HTTP paths and row counts, stops the instance, and drops the scratch database and role.

## R2 eviction drills (Media's hot cache)

`scripts/r2-eviction-drill.js` in OpenVibe.Media evicts one VOD's R2 hot-cache copy and proves that the canonical B2 copy serves it, then puts the R2 copy back (docs/object-model.md#r2-eviction-drill there). It refuses unless the B2 and R2 copies match in size and first MiB, and unless the VOD is unheld and not recording.

| Date (UTC) | VOD | Steps | Result |
|---|---|---|---|
| 2026-09-25 18:55 | 2178 (3.5 MB, `--pick --max-mb 200`, real `GET /v/2178?raw=1`) | before: served from R2 · evict: R2 copy removed, row → b2 · from B2: served from the canonical copy with the same first MiB · re-warm: R2 copy restored from B2 (HEAD verified), row → r2 · after: served from R2 again; `media_locations` b2 and r2 present. Artifact `/opt/openvibe.media/data/drills/r2-eviction-2178-2026-09-25T18-55-13-212Z.json` | passed |

## PostgreSQL drill log

The logical dumps a drill restores are taken **weekly** for most services; the nightly run covers their databases
through pgBackRest (`verified` in the run record) and does not write a new dump. A drill restores the newest dump, so
it can be up to a week old: tables a migration added since are missing, and counts drift by a week of writes. Take a
fresh dump first when that matters:

```
sudo ovhost backup <service> --logical
sudo ovhost drill <service>
```

`countsTolerance` in a drill block allows for the rows a busy table gains between the dump and the count.

| Date (UTC) | Service | Dump | Checks | Result |
|---|---|---|---|---|
| 2026-10-15 08:07 | news | nightly 03:46 | stories and topics compared identical; `news_topics` 12, `news_stories` 0, `news_source_items` 237/234 (Sources keeps feeding it; tolerance 20 added) | passed |
| 2026-10-15 08:07 | food | weekly, 10-10 | `/api/ready` 200; `food_plans`, `food_pantry` equal | passed |
| 2026-10-15 08:08 | help | weekly, 10-10 | `/api/ready` 200; `help_tickets`, `help_messages` equal | passed |
| 2026-10-15 08:08 | inventory | weekly, 10-09 | `/api/ready` 200; `inventory_definitions` 70 = 70, instances 175/153, ledger 289/255 (tolerance 50) | passed |
| 2026-10-15 08:08 | play | nightly 03:48 | `/api/ready` 200; titles, achievements, unlocks and scores equal | passed |
| 2026-10-15 08:08 | zone | nightly 03:48 | `/api/ready` 200; `zone_zones` 2, `zone_usage` 5 equal | passed |
| 2026-10-15 08:13 | work | fresh (the weekly one predated `work_applications`) | `/api/ready` 200; `work_listings` 5909 = 5909, saved searches and applications equal | passed |
| 2026-10-15 08:13 | rent | fresh (the weekly one predated `area_price_index`) | `/api/ready` 200; `area_price_index` 9415 = 9415, listings and saved searches equal | passed |
| 2026-10-15 08:13 | media-hub | fresh (the weekly one predated `video_playlists`) | `/api/ready` 200; files, folders, shares and playlists equal | passed |
| 2026-10-15 08:14 | quest | fresh (the 10-09 one was 29 rows behind) | `/api/ready` 200; progress 33, completions 23, badges 23 equal | passed |
| 2026-10-15 08:14 | actor | fresh (the weekly one predated `actor_agents`) | `/api/ready` 200 (its readiness needs an agent system: the drill's local-model URL is a closed port and no task runs); tasks 17, agents and approvals equal | passed |
| 2026-10-15 08:14 | ai | fresh, 69 MB | `/api/health` identical; models 10, routes 34, templates 49, workflows 84, quotas 5, citations 42 equal | passed |

The ten services built after the first drills (actor, food, help, work, quest, rent, media-hub, inventory, play, zone)
got their drill blocks in the production inventory on 2026-10-15. Each boots with no service credentials (no token,
event relay or subscription), Valkey on a closed port, its workers off and every outbound service URL on a closed port.

## Core move, seven-day results and rollback checkpoint (2026-12-19)

This records read-only observations, not a restore rehearsal. At 13:38 UTC the
production machine reported bare metal (`systemd-detect-virt` = `none`), 12
logical CPUs, 125.7 GiB RAM and a 409.3 GiB root filesystem; Host, Network and
Media were active. The local inventory listed one node labeled
`openvibe-oregon` under OVH. The owner's 2026-12-07 decision note records
**$71.06/month to OVH** for the intended dedicated-server move. Neither the
inventory label nor that decision identifies the currently running provider
asset, verifies the current charge, or proves the DNS cutover or the old VM's
status. Confirm the running and old assets against OVH's instance inventory and
current billing before making a retention decision; record the matched asset
references and billing outcome without publishing invoice or account details.

The [operator baseline](operator-alerts.md#current-host-baseline-versus-2026-11-18-2026-12-19)
records observations for planning. The seven-day CPU and event-loop comparison
in [PR #620](https://github.com/OpenVibers/OpenVibe.Host/pull/620) is preliminary:
its reported cadence and sample count do not reconcile. Before citing the
window as verified, record exact UTC bounds, queries, step and returned
sample counts; distinguish the largest reported service p99 from a percentile
computed over the whole period. These measurements are not cutover or restore
acceptance evidence.

The backup run at the checkpoint, `20261219-033304` (03:33–04:35 UTC), uploaded
one off-site file and pruned one expired run, but **failed overall**:
24 of 58 service entries failed (34 succeeded/verified). Neither an uploaded
file nor a successful verification-only run proves a fresh, complete off-host
restore point. The PostgreSQL drill log above contains no full core rehearsal.

| Unverified item | Evidence needed before declaring it done |
|---|---|
| Core cutover acceptance | Verify the intended target against the matched provider asset, then record route/DNS and application checks for Network, Media and Live against that target. A same-host `LIVE_DRILL` is a useful service check, not proof of cutover or host-loss recovery. |
| Host-loss recovery | Meet **all** isolated-restore checks below. Passing production readiness, a same-host drill, or restoring Live alone does not count. |
| Old VM status and cancellation | Match the old and running assets to current OVH account/billing records. Keep any old VM available until cutover acceptance and host-loss recovery both pass and the owner approves cancellation of the identified old asset. |

For **host-loss recovery**, use the [new-host procedure](backups.md#disaster-recovery-a-new-host)
on an isolated replacement that does not depend on the current host. First
resolve the backup failures and obtain a clean off-host run with every required
restore artifact present. Record the source host, run IDs, artifact names and
verification results, including the PostgreSQL restore points, required
configuration and state, and Media archive/object recovery paths. Restore
Network, Media and Live together with their required dependencies (including
PostgreSQL, cache/queue and object storage as applicable), using restored or
isolated instances rather than falling back to production. Keep public traffic
and outbound side effects disabled. Check restored data and representative flows
across the three services (Network identity, Media object reads, and Live
playback backed by restored Media), not just their readiness URLs. Record
each chosen restore point's data age at the simulated loss and the elapsed time
until the restored flows pass; compare both with the agreed recovery objectives.
Keep the old VM if any artifact, check or objective is missing or fails.

No production restore, purchase, DNS change or cancellation was made here.

## Component drill: one optional check down and back (fixture)

This drill shows what an operator sees when one optional part of one service fails and then comes back.
It is a fixture: it touches no host and no real service, and nothing in production runs it.
[test/component-drill.test.js](../test/component-drill.test.js) runs it on every `npm test` and checks that the
records below are exactly what today's code produces.

Two made-up services, `drill-cam` and `drill-peer`, answer `/api/ready` on loopback with the real
`openvibe-shared/ready` handler and a fixed clock. No inventory names them. `drill-cam` has a required `db` check
and an optional `media` check. `drill-peer` has only `db`. Each step is read the two ways Host already reads
readiness: `deploy/scripts/ready-health.sh` (the `openvibe_service_ready` metric, every 5 minutes) and the probe
`ovhost deploy` waits on.

| Time (UTC) | What happens | `drill-cam` | `drill-peer` | Metric (cam, peer) | Deploy probe |
|---|---|---|---|---|---|
| 2026-12-21 12:00 | all checks pass | 200, `ready` | 200, `ready` | 1, 1 | ok |
| 2026-12-21 12:05 | `media` refuses | 200, `degraded`, `degraded: ["media"]` | 200, `ready` | 1, 1 | ok |
| 2026-12-21 12:10 | `media` answers again | 200, `ready` | 200, `ready` | 1, 1 | ok |

What the records show:

- **Scope.** Only `drill-cam` and only its `media` check change. `drill-peer` and the required `db` check stay
  the same at every step.
- **Times.** Every check's `checked_at` is the time of its own step. The return to `ready` rests on a new check
  at 12:10, not on an old answer.
- **No outage.** Every answer is HTTP 200, the metric stays 1 and `ready-health.sh` exits 0, so nothing pages
  and a deploy would not roll back. There is no incident, freeze or maintenance record: one optional check is
  not an outage, and the recovery is the same kind of record as the failure.
- **No failure text.** The `media` check fails with a message that holds an address and a `token=` value. The
  records keep only names, states and times, so neither appears.

Each record is one probe of one service: the HTTP code, the service's own `status`, `failed` and `degraded`
lists, each check's state and time, the metric value and whether the deploy probe passed.

<!-- component-drill-records -->
```jsonl
{"observed_at":"2026-12-21T12:00:00.000Z","service":"drill-cam","http":200,"status":"ready","failed":[],"degraded":[],"checks":{"db":{"status":"ok","required":true,"checked_at":"2026-12-21T12:00:00.000Z"},"media":{"status":"ok","required":false,"checked_at":"2026-12-21T12:00:00.000Z"}},"ready_metric":1,"deploy_probe_ok":true}
{"observed_at":"2026-12-21T12:00:00.000Z","service":"drill-peer","http":200,"status":"ready","failed":[],"degraded":[],"checks":{"db":{"status":"ok","required":true,"checked_at":"2026-12-21T12:00:00.000Z"}},"ready_metric":1,"deploy_probe_ok":true}
{"observed_at":"2026-12-21T12:05:00.000Z","service":"drill-cam","http":200,"status":"degraded","failed":[],"degraded":["media"],"checks":{"db":{"status":"ok","required":true,"checked_at":"2026-12-21T12:05:00.000Z"},"media":{"status":"fail","required":false,"checked_at":"2026-12-21T12:05:00.000Z"}},"ready_metric":1,"deploy_probe_ok":true}
{"observed_at":"2026-12-21T12:05:00.000Z","service":"drill-peer","http":200,"status":"ready","failed":[],"degraded":[],"checks":{"db":{"status":"ok","required":true,"checked_at":"2026-12-21T12:05:00.000Z"}},"ready_metric":1,"deploy_probe_ok":true}
{"observed_at":"2026-12-21T12:10:00.000Z","service":"drill-cam","http":200,"status":"ready","failed":[],"degraded":[],"checks":{"db":{"status":"ok","required":true,"checked_at":"2026-12-21T12:10:00.000Z"},"media":{"status":"ok","required":false,"checked_at":"2026-12-21T12:10:00.000Z"}},"ready_metric":1,"deploy_probe_ok":true}
{"observed_at":"2026-12-21T12:10:00.000Z","service":"drill-peer","http":200,"status":"ready","failed":[],"degraded":[],"checks":{"db":{"status":"ok","required":true,"checked_at":"2026-12-21T12:10:00.000Z"}},"ready_metric":1,"deploy_probe_ok":true}
```

## Drilling an off-host copy

Scheduled backups and their encrypted off-host copies are described in [backups.md](backups.md).
To drill a copy from the bucket, not the local disk, download it first. The directory
`restore-download` writes has the layout `--backup` expects:

```
sudo ovhost restore-download community latest --out /var/lib/openvibe-restore/drill-community
sudo ovhost drill community --backup /var/lib/openvibe-restore/drill-community
sudo rm -rf /var/lib/openvibe-restore/drill-community
```

Record the run id and that the copy came from off-host storage.

## Running a drill with `ovhost drill`

Run `sudo ovhost drill <service>` or pass `--backup <absolute directory>` to select a copy. The service must have a supported drill block and an unused loopback port. PostgreSQL drills require URL mappings for every declared database and a `VALKEY_URL` override so the drill cannot write into production.

### A PostgreSQL drill

A service whose `databases[]` entry is `engine: postgresql` ([db-inventory.md](db-inventory.md)) restores a **logical dump**:

1. **Restore.** The drill takes the service's newest `<name>.dump` (`pg_dump -Fc`, from
   `<stateDir>/backups/<service>.jsonl`, or the `--backup <dir>` directory) and creates a scratch
   database `ov_<id>_drill_<stamp>` owned by a **freshly created login role** `ov_<id>_drill_<stamp>`,
   whose password is generated with `crypto.randomBytes` and never printed. It then runs
   `pg_restore --no-owner --no-privileges --role=<drill role>` into that database: `--no-owner` because the
   archive names the production role, `--no-privileges` so none of the archive's GRANTs hands a production
   role anything, `--role` so every object ends up owned by the scratch role the drilled instance connects
   as. Before restoring, scratch databases and roles an earlier, killed drill of the same service left
   behind (`ov_<id>_drill_*`) are dropped, and every drop uses `dropdb --force`.
2. **Start.** `drill.env` overrides the three values the drilled release would otherwise take from
   production:
   - `DATABASE_URL` and `DATABASE_DIRECT_URL` — the scratch database on `127.0.0.1:5432`;
   - `VALKEY_URL=redis://127.0.0.1:9/0` — a closed port.

   The drill **refuses to start** if any of the three would keep its production value. They are not
   optional, because the sandbox runs the release's real boot path:
   - **`DATABASE_DIRECT_URL` un-overridden would migrate production.** The release runs its migrations
     from the direct URL at boot, and a drill is deliberately pointed at a copy precisely so that boot
     can run them there.
   - **`VALKEY_URL` un-neutralised would write into the production keyspace.** The drill sandbox allows
     loopback (services need Network's public keys there), so a Valkey URL left at production would let
     the second instance write locks, caches and queues into production's keyspace.
   - **`DATABASE_URL` un-overridden would serve production data.** The drilled instance would read and
     write the live database instead of the restored copy, and every comparison would be vacuous.
3. **Compare.** `counts` are read from production and from the scratch database over `psql`. `countsTolerance` in the drill block (default `0`) is the number of rows that
   may differ: production keeps writing between the read that makes the backup and the read that counts
   it, so a busy table is allowed to drift by that many rows instead of failing the drill.

The connection is `127.0.0.1:5432`, the cluster itself, and deliberately **not PgBouncer's 6432**:
PgBouncer pools the production app roles and databases, and the scratch database and its generated role
exist only in the cluster, not in PgBouncer's configuration. Connecting directly to the port the
`pg_restore` used is also what guarantees the instance reaches the scratch database and not a pool that
happens to route back to production.

Free space is checked before the restore: the drill refuses below **2x the dump size + 1 GB**, because
`pg_restore` needs room for the restored tables on top of the archive and the database's own WAL and
temporary files.

The scratch database and its role are dropped in a `finally`, together with stopping the instance, on
success and on failure. A PostgreSQL drill always cleans up after itself; `--keep` keeps the drill
directory (the copy, `drill.env`, `drill.log`) but never the scratch database or role.

Each database check uses `pg_restore --list`, and row counts are read with `psql` from production and the scratch database.
