# Live's media plane on the host

OpenVibe.Live's media plane (`openvibe-live-media.service`) is a small process that holds WebRTC connections,
recordings and restreams while Live restarts. Live's own page is OpenVibe.Live `docs/media-plane.md`. This page says
what `ovhost` does with it. The switch, `LIVE_MEDIA_PLANE` in `/etc/openvibe/live.env`, is the operator's. `ovhost`
never sets it and never restarts Live for it.

## What is in the inventory

The plane is an auxiliary unit of `live` with a `pinned` block (`host.example.json`):

| Field | Live's value | What it is |
|---|---|---|
| `name` | `live-media` | the name for `ovhost install` |
| `link` | `/opt/openvibe.live/media-plane` | the release the plane runs from. It is never `current`. |
| `unitFile` | `deploy/systemd/media-plane/openvibe-live-media.service.example` | the unit, read from the pinned release |
| `dropIns` | `openvibe-live.service.d/media-plane.conf` | Live's drop-in (`Wants=` the plane, writes the socket's directory) |
| `secret` | `LIVE_MEDIA_PLANE_SECRET` | made when it is missing or empty, and never shown |
| `env` | `LIVE_MEDIA_PLANE_SOCKET=/run/openvibe-live-media/plane.sock` | added when missing |
| `protocolFile` | `server/media-plane/client.js` | where a release says its `PROTOCOL` (the wire's version) |

A pinned unit has no `unitSources` entry, and no `restartOn` or `applyOn` (the inventory refuses them: a Live deploy
would restart the plane and drop everybody on it), so no Live deploy installs it, enables it or restarts it. `plan live` lists
it on a line of its own (`pinned`), not with the units a deploy installs.

## Installing it

```
sudo ovhost install live-media --dry-run   # the steps; nothing changes
sudo ovhost install live-media
```

The steps, in this order:

1. The link points at the release it already names. If it names nothing, it points at the release `current` names.
2. Every directory in the unit's `ReadWritePaths=` exists and belongs to the service user (`ubuntu`). A missing one
   is made. `/run/…` paths are left to systemd. The unit cannot start without the speech spool.
3. The secret is added to the env file (32 random bytes, hex), as is the socket line. No other line changes.
4. The unit is written from the pinned release's example, then `daemon-reload`, and the plane is enabled and started.
5. Live's drop-in is written last, then `daemon-reload`. It names the plane's runtime directory, which exists only
   once the plane has started, and a unit whose `ReadWritePaths=` is missing does not start. So a plane that does not
   start leaves the drop-in unwritten.

It restarts nothing that runs. Live reads its drop-in at its next restart. A plane that is already running keeps
running, and a changed unit file takes effect at its next restart. Run it again and it changes nothing (`installed
already, nothing changed`). It holds Live's lock (the one a Live deploy takes) from before it reads the env file to the end, so two installs, or
an install and a Live deploy, never run at once. It refuses, and changes nothing, when:
- it does not run as root;
- a Live deploy or another install holds the lock;
- the secret is missing or empty while the plane runs. A new secret would not be the one the running plane holds, and
  Live would read the new one at its next restart, so the two would refuse each other. Put the line back, or, once
  nobody is on the plane, stop it (`sudo systemctl stop openvibe-live-media`) and install again. A plane that is still
  stopping (`deactivating`) counts as running: wait until it has stopped;
- the name is unknown, or Live's env file does not exist;
- the release has no examples;
- the unit does not run from the link.

## What `validate live` says

Each of these is a warning, so a Live deploy still goes on:
- the plane is not installed;
- the secret is missing or empty;
- the link is missing or points at a release that is gone (the plane cannot start again);
- the plane speaks another protocol version than Live's `current`, behind or ahead (ahead: Live was rolled back
  while the plane stayed). Any difference means Live does not use the plane. The version is the `PROTOCOL` constant
  the protocol file declares and exports; a comment or a string that mentions it is not read.

## Pruning

A Live deploy prunes old releases down to `release.keep`. It never removes:
- the release the pinned link points at, whatever its age;
- the release the plane's process still runs from (`/proc/<pid>/cwd`): after the link moves and before the plane
  restarts, that is the old release.

## Restarting it on another release

```
sudo ovhost restart live-media --wait-idle             # onto the release current names
sudo ovhost restart live-media --wait-idle --to <release>
```

Live's update sequence (OpenVibe.Live `docs/media-plane.md`, "Upgrading the plane itself"), in this order. It holds
Live's lock from the start to the end, so no Live deploy and no install runs meanwhile.

1. The target release: `--to <release>` (a directory in `releases/`), else the one `current` names. Its
   `server/media-plane/client.js` must say the same `PROTOCOL` as the release Live's process runs from
   (`/proc/<pid>/cwd`; `current` when Live is not running). Otherwise Live would refuse the plane, so it refuses
   (exit 2) and changes nothing. The release must carry `scripts/media-plane-look.js`.
2. The look, as the service user with Live's env file (`systemd-run --uid=ubuntu -p EnvironmentFile=…`, the target's
   `media-plane-look.js --idle --json`). Somebody on the plane: without `--wait-idle` it refuses (exit 5); with it,
   it looks once a minute and says how many streams are on it, until two looks in a row find nobody (Live's drain:
   `pollSeconds`, `quietChecks`, `waitMaxSeconds`, then exit 5). The second look is the last thing before the switch,
   so somebody who goes live after the first is waited for. A look that does not answer counts as somebody on the
   plane, never as nobody. `--force` restarts anyway and says who it drops. A plane that is not running holds nobody.
3. The link moves to the target (a rename) and the unit restarts, one right after the other.
4. The look again, every 2 s for up to 30 s: the plane must answer as the target release, and, when Live's
   `/api/ready` said the switch was on (or `drain`), with Live attached. With the switch off nothing attaches, and
   nothing is waited for.
5. A restart that fails, or no attach within 30 s: the link goes back to the old release and the unit restarts from
   it (exit 3). If that fails too: exit 4, MANUAL INTERVENTION.

## In `ovhost status`

Under Live, one line for the plane: whether the unit runs, the release it runs from (and the one the link names, if
they differ: a restart is due), idle or how many streams are on it, whether Live is attached and the switch
(Live's `/api/ready`). `--json` has the same under `auxiliary[].plane`. The plane away while the switch is on is a
`warning:` line, never a failure. The look needs root; without it the line says so.

## A Live deploy and the streams on the plane

A stream on the plane goes on through a restart of Live, so a Live deploy need not wait for it. With
`"skipMediaPlaneStreams": true` in Live's `protected` block (`false`, the default, is today's count), the deploy's
idle check takes Live's `/api/streams` (every live stream) and `/api/ready`'s `media_plane.detail.streams`
(`plane`: on the plane, `live`: WebRTC on Live's own worker), and waits only for the streams not on the plane:
RTMP, JSMPEG, and WebRTC begun without it. It counts everybody, as without the flag, when the switch is off, when
`media_plane` or either count is missing, or when the two answers disagree (more streams on the two workers than
Live lists). It says how many on the plane it did not wait for.

The unit example belongs to OpenVibe.Live. Its ffmpeg ignores the first stop signal, so without `TimeoutStopSec=5`
a stop can hold a restream destination for up to 90 s. That line belongs in Live's example.
