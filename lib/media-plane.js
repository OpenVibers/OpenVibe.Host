'use strict';
/**
 * Live's media plane (docs/live-media-plane.md; OpenVibe.Live docs/media-plane.md, "Upgrading the plane itself").
 *
 *   look()        the plane's own look (scripts/media-plane-look.js --idle --json), run as the service user with the
 *                 service's env file through systemd-run: release, protocol, attached, rooms, idle. Numbers only.
 *   readyPlane()  media_plane.detail from the service's /api/ready: the switch, attached, streams on the plane and
 *                 on Live's own worker; null when it does not say.
 *   restart()     `ovhost restart live-media [--wait-idle] [--to <release>] [--force]`: under the service's lock,
 *                 the target's PROTOCOL must be the running service's; waits until nobody is on the plane; moves
 *                 the link and restarts the unit in one step; looks again (the new release, Live attached within
 *                 30 s); a failed start or no attach puts the old link back and restarts it.
 */
const path = require('path');
const systemd = require('./systemd');
const lock = require('./lock');
const { find, releaseOf } = require('./commands/pinned-install');
const { currentRelease } = require('./release-layout');

const LOOK = 'scripts/media-plane-look.js';
const SETTLE_MS = 30_000;
const SETTLE_POLL_MS = 2_000;

class PlaneError extends Error {
    constructor(message, exitCode) { super(message); this.exitCode = exitCode; }
}

/**
 * The wire's version a release's protocol file exports: the top-level `const PROTOCOL = <n>` (or `export const`, or
 * `exports.PROTOCOL = <n>`) that the file exports. Comments and strings that mention it are not read; null when the
 * file declares none or does not export it.
 */
function protocolOf(text) {
    const src = String(text || '').replace(/\/\*[\s\S]*?\*\//g, '');
    const decl = /^(export\s+)?(?:const|let|var)\s+PROTOCOL\s*=\s*(\d+)\s*[;,]?\s*(?:\/\/.*)?$/m.exec(src);
    const direct = /^(?:module\.)?exports\.PROTOCOL\s*=\s*(\d+)\s*;?\s*(?:\/\/.*)?$/m.exec(src);
    if (direct) return Number(direct[1]);
    if (!decl) return null;
    const exported = !!decl[1] || /^module\.exports\s*=\s*\{[^}]*\bPROTOCOL\b(?!\s*:)[^}]*\}/m.test(src) || /^(?:module\.)?exports\.PROTOCOL\s*=\s*PROTOCOL\b/m.test(src);
    return exported ? Number(decl[2]) : null;
}
const plain = (s) => (s == null ? null : String(s).replace(/[^\x21-\x7e]/g, '?').slice(0, 60));
const count = (n) => (Number.isInteger(n) && n >= 0 ? n : null);

/** The look names a release by its directory (<time>-<sha8>) or its commit. */
function sameRelease(id, named) {
    if (!id || !named) return false;
    if (named === id) return true;
    const sha = /-([0-9a-f]{7,40})$/.exec(id);
    return !!sha && /^[0-9a-f]{7,40}$/.test(named) && (named.startsWith(sha[1]) || sha[1].startsWith(named));
}

/** -> { look: { release, protocol, attached, idle, rooms } } | { error } (no plane answered, or no answer to read). */
async function look(exec, svc, dir) {
    const r = await exec.run('systemd-run', ['--quiet', '--pipe', '--wait', '--collect', `--uid=${svc.runAs}`, `--gid=${svc.runAs}`,
        '-p', `EnvironmentFile=${svc.envFile}`, '-p', 'Environment=PATH=/usr/local/bin:/usr/bin:/bin',
        '--', '/usr/bin/env', 'node', path.join(dir, LOOK), '--idle', '--json'], { privileged: true, timeoutMs: 30_000 });
    if (r.code === 2) return { error: 'no media plane answered the look' };
    let l = null;
    try { l = JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch { /* below */ }
    if (!l || typeof l !== 'object' || typeof l.idle !== 'boolean' || ![0, 1].includes(r.code) || (r.code === 0) !== l.idle) {
        const why = String(r.stderr || '').trim().split('\n')[0].slice(0, 200);
        return { error: `the look gave no answer (exit ${r.code}${why ? `: ${why}` : ''})` };
    }
    return { look: { release: plain(l.release), protocol: count(l.protocol), attached: l.attached === true, idle: l.idle, rooms: count(l.rooms) } };
}

/** media_plane.detail from /api/ready -> { switch, attached, reason, plane, live } | null. */
async function readyPlane(exec, svc) {
    if (!svc.ready) return null;
    let body;
    try {
        const r = await exec.http(svc.ready.url, { timeoutMs: 5000, headers: svc.ready.headers || {} });
        body = JSON.parse(r.body);
    } catch { return null; }
    const d = body && body.checks && body.checks.media_plane && body.checks.media_plane.detail;
    if (!d || typeof d !== 'object' || !['on', 'drain', 'off'].includes(d.switch)) return null;
    const s = d.streams && typeof d.streams === 'object' ? d.streams : {};
    return { switch: d.switch, attached: d.attached === true, reason: plain(d.reason), plane: count(s.plane), live: count(s.live) };
}

const onPlane = (l) => (l.rooms ? `${l.rooms} stream(s) on the media plane` : 'somebody on the media plane');

/** The release the service's process runs from (/proc/<pid>/cwd), else the one `current` names. */
async function serviceRelease(ctx, svc) {
    const st = await systemd.show(ctx.exec, svc.units[0]);
    if (st.active === 'active' && st.mainPid) {
        const cwd = await ctx.exec.readlink(`/proc/${st.mainPid}/cwd`);
        const dir = cwd ? String(cwd).replace(/ \(deleted\)$/, '') : null;
        if (dir && path.dirname(dir) === svc.release.releasesDir) return { dir, how: 'the running' };
    }
    return { dir: (await currentRelease(ctx, svc)).dir, how: 'current' };
}

async function moveLink(exec, link, dir) {
    const tmp = path.join(path.dirname(link), `.${path.basename(link)}.tmp`);
    await exec.removeFile(tmp, { privileged: true });
    await exec.symlink(dir, tmp, { privileged: true });
    const r = await exec.run('mv', ['-T', '-f', tmp, link], { privileged: true });
    return r.code === 0 ? null : (r.stderr || '').trim() || `mv exit ${r.code}`;
}

async function restart(ctx, name, opts = {}) {
    const { exec, inv } = ctx;
    let hit;
    try { hit = find(inv, name); } catch (err) { throw new PlaneError(err.message, 1); }
    if (!(await exec.isRoot())) throw new PlaneError(`restart ${name} must run as root (sudo ovhost restart ${name})`, 1);
    let held;
    try { held = await lock.acquire(exec, inv, hit.svc.id); } catch (err) {
        if (err instanceof lock.LockedError) throw new PlaneError(`${err.message}; nothing was done, run it again once that has finished`, 1);
        throw err;
    }
    try { return await run(ctx, hit.svc, hit.aux, opts); } finally { await held.release(); }
}

async function run(ctx, svc, aux, { waitIdle = false, force = false, to = null }) {
    const { exec, log } = ctx;
    const pin = aux.pinned;
    const unit = aux.unit;
    const st = await systemd.show(exec, unit);
    const old = await releaseOf(exec, svc, pin.link);
    if (st.load !== 'loaded' || !old) throw new PlaneError(`${unit} is not installed, or ${pin.link} names no release (sudo ovhost install ${pin.name}); nothing was done`, 1);
    let target;
    if (to) {
        const dir = path.resolve(svc.release.releasesDir, to);
        const tst = path.dirname(dir) === svc.release.releasesDir ? await exec.stat(dir) : null;
        if (!tst || !tst.isDir) throw new PlaneError(`--to ${to} is not a release in ${svc.release.releasesDir}; nothing was done`, 1);
        target = dir;
    } else target = (await currentRelease(ctx, svc)).dir;
    if (!target) throw new PlaneError(`${svc.release.current} names no release; nothing was done`, 1);
    const id = path.basename(target);
    if ((await exec.readFile(path.join(target, LOOK))) == null) throw new PlaneError(`release ${id} has no ${LOOK}: the plane cannot be looked at from it; nothing was done`, 2);
    if (pin.protocolFile) {
        const live = await serviceRelease(ctx, svc);
        const want = live.dir ? protocolOf(await exec.readFile(path.join(live.dir, pin.protocolFile))) : null;
        const have = protocolOf(await exec.readFile(path.join(target, pin.protocolFile)));
        if (want == null || have == null) throw new PlaneError(`no PROTOCOL in ${pin.protocolFile} of ${have == null ? `release ${id}` : `${svc.id}'s ${live.how} release`}; nothing was done`, 2);
        if (want !== have) throw new PlaneError(`release ${id} speaks protocol ${have}, ${svc.id}'s ${live.how} release (${path.basename(live.dir)}) ${want}: ${svc.id} would refuse the plane. Nothing was done; pick a release with protocol ${want} (--to)`, 2);
    }
    const before = await readyPlane(exec, svc);
    const expectAttach = !!before && before.switch !== 'off';

    // Nobody on the plane: a look right before the switch, and with --wait-idle the drain's idle checks in a row.
    const need = waitIdle ? svc.drain.quietChecks : 1;
    const start = exec.now();
    let quiet = 0;
    for (;;) {
        if ((await systemd.show(exec, unit)).active !== 'active') break; // not running: nobody is on it
        const l = await look(exec, svc, target);
        if (l.look && l.look.idle) {
            if (++quiet >= need) break;
        } else {
            quiet = 0;
            const what = l.error ? `${l.error}: counted as somebody on the plane` : onPlane(l.look);
            if (force) { log(`!!! --force: ${what} WILL BE DROPPED`); break; }
            if (!waitIdle) throw new PlaneError(`${what}; nothing was restarted. --wait-idle waits until nobody is on it, --force drops them`, 5);
            const waited = Math.round((exec.now() - start) / 1000);
            if (waited >= svc.drain.waitMaxSeconds) throw new PlaneError(`${what} after ${waited}s; gave up, nothing was restarted`, 5);
            log(`${what}; waiting (${waited}s)`);
        }
        await exec.sleep(svc.drain.pollSeconds * 1000);
    }

    // The link and the restart in one step, then the look again from the new release.
    const was = path.basename(old);
    let why = await moveLink(exec, pin.link, target);
    if (why) throw new PlaneError(`could not move ${pin.link} to ${id}: ${why}; nothing was restarted`, 1);
    log(`${pin.link} -> ${id} (was ${was}); restarting ${unit}`);
    const r = await systemd.systemctl(exec, 'restart', unit);
    let after = null;
    if (r.code !== 0) why = `systemctl restart ${unit} failed: ${(r.stderr || '').trim()}`;
    else {
        const until = exec.now() + SETTLE_MS;
        for (;;) {
            const l = await look(exec, svc, target);
            after = l.look || null;
            if (l.error) why = l.error;
            else if (!sameRelease(id, after.release)) why = `the plane answers as ${after.release || 'no release'}, not ${id}`;
            else if (expectAttach && !after.attached) why = `${svc.id} did not attach within ${SETTLE_MS / 1000} s`;
            else { why = null; break; }
            if (exec.now() >= until) break;
            await exec.sleep(SETTLE_POLL_MS);
        }
    }
    if (!why) return { name: pin.name, unit, release: id, was, attached: after.attached, expectAttach, forced: !!force };

    log(`!!! ${why}: ${pin.link} back to ${was}, restarting ${unit}`);
    const back = await moveLink(exec, pin.link, old);
    const rb = back ? null : await systemd.systemctl(exec, 'restart', unit);
    if (back || rb.code !== 0) throw new PlaneError(`${why}; putting ${was} back failed (${back || (rb.stderr || '').trim()}): MANUAL INTERVENTION, ${pin.link} and ${unit} (journalctl -u ${unit} -n 50)`, 4);
    throw new PlaneError(`${why}; ${pin.link} is back on ${was} and ${unit} restarted from it`, 3);
}

/** For ovhost status: the plane of a pinned auxiliary unit. Read-only; away while the switch is on is a warning. */
async function planeStatus(ctx, svc, aux, active) {
    const { exec } = ctx;
    const link = await releaseOf(exec, svc, aux.pinned.link);
    const out = { link: link ? path.basename(link) : null, release: null, idle: null, streams: null, attached: null, switch: null, lookError: null, warning: null };
    const ready = await readyPlane(exec, svc);
    if (ready) Object.assign(out, { switch: ready.switch, attached: ready.attached });
    if (active === 'active' && link) {
        const l = (await exec.isRoot()) ? await look(exec, svc, link) : { error: 'the look runs as root (sudo ovhost status)' };
        if (l.look) Object.assign(out, { release: l.look.release, idle: l.look.idle, streams: l.look.rooms, attached: ready ? ready.attached : l.look.attached });
        else out.lookError = l.error;
    }
    if (ready && ready.switch !== 'off' && !ready.attached) out.warning = `the media plane is away (${ready.reason || 'not attached'}) while LIVE_MEDIA_PLANE is ${ready.switch}: new streams run on ${svc.id}'s own worker`;
    return out;
}

module.exports = { look, readyPlane, restart, planeStatus, protocolOf, sameRelease, PlaneError, LOOK };
