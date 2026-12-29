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

## Not built yet

- `ovhost restart live-media --wait-idle [--to <release>]`: Live's update sequence, through the look
  (`scripts/media-plane-look.js`) and the same `PROTOCOL` check.
- The plane in `ovhost status` (its release, whether it is idle, and whether it is attached).
- Live's deploy idle check counting the streams the plane carries as not in the way.

The unit example belongs to OpenVibe.Live. Its ffmpeg ignores the first stop signal, so without `TimeoutStopSec=5`
a stop can hold a restream destination for up to 90 s. That line belongs in Live's example.
