'use strict';
/**
 * `ovhost install <name>`: an auxiliary unit pinned to a release of its own (Live's media plane, docs/live-media-plane.md).
 *
 *   1. the pinned link (<repo>/media-plane) -> the release it names, else the one `current` names
 *   2. every directory the unit writes (its ReadWritePaths=) exists, owned by the service user
 *   3. the secret in the service's env file when it is missing or empty (made here, never printed), and the
 *      declared env lines when missing; nothing else in the file changes (LIVE_MEDIA_PLANE stays as it is)
 *   4. the unit from the pinned release's example (daemon-reload when it changed), enabled and started when it is not
 *   5. the service's drop-ins from the release's examples, last: Live's names the plane's runtime directory, so it
 *      waits until the plane runs (a missing ReadWritePaths= keeps a unit from starting)
 *
 * The service itself is never restarted: it reads its drop-in at its next restart. A unit that runs already is not
 * restarted either (that would drop everybody on it): a changed unit file takes effect at its next restart. Run again,
 * it changes nothing. --dry-run lists the steps and changes nothing.
 *
 * It holds the service's lock (lib/lock.js) from before it reads the env file to the end, so two installs, or one and
 * a deploy of the service, never run at once. A secret it would make while the unit already runs would not be the one
 * that process holds, so then it refuses and changes nothing.
 */
const crypto = require('crypto');
const path = require('path');
const systemd = require('../systemd');
const envfile = require('../envfile');
const lock = require('../lock');

class InstallError extends Error {}

/** The service and pinned auxiliary unit `name` names. */
function find(inv, name) {
    const hits = [];
    for (const svc of Object.values(inv.services)) for (const a of svc.auxiliaryUnits || []) if (a.pinned && a.pinned.name === name) hits.push({ svc, aux: a });
    if (hits.length !== 1) {
        const all = Object.values(inv.services).flatMap((s) => (s.auxiliaryUnits || []).filter((a) => a.pinned).map((a) => a.pinned.name));
        throw new InstallError(hits.length ? `"${name}" is pinned by more than one service in the inventory` : `nothing named "${name}" to install (the inventory's pinned auxiliary units: ${all.join(', ') || 'none'})`);
    }
    return hits[0];
}

/** The release directory a link points at, when it is one of the service's releases. */
async function releaseOf(exec, svc, link) {
    const target = await exec.readlink(link);
    if (!target) return null;
    const dir = path.resolve(path.dirname(link), target);
    if (path.dirname(dir) !== svc.release.releasesDir) return null;
    const st = await exec.stat(dir);
    return st && st.isDir ? dir : null;
}

/** ReadWritePaths= of a unit file: the directories it writes ("-" and "+" prefixes dropped). */
function writablePaths(unitText) {
    const out = [];
    for (const line of String(unitText).split('\n')) {
        const m = /^\s*ReadWritePaths=(.*)$/.exec(line);
        if (!m) continue;
        for (const p of m[1].trim().split(/\s+/)) {
            const dir = p.replace(/^[-+]+/, '');
            if (path.isAbsolute(dir) && !out.includes(dir)) out.push(dir);
        }
    }
    return out;
}

async function install(ctx, name, { dryRun = false } = {}) {
    const { exec, inv } = ctx;
    const { svc } = find(inv, name);
    if (!dryRun && !(await exec.isRoot())) throw new InstallError(`install ${name} must run as root (sudo ovhost install ${name}); --dry-run shows the steps`);
    if (dryRun) return run(ctx, name, true);
    let held;
    try { held = await lock.acquire(exec, inv, svc.id); } catch (err) {
        if (err instanceof lock.LockedError) throw new InstallError(`${err.message}; nothing was done, run it again once that has finished`);
        throw err;
    }
    try { return await run(ctx, name, false); } finally { await held.release(); }
}

async function run(ctx, name, dryRun) {
    const { exec, inv, log } = ctx;
    const { svc, aux } = find(inv, name);
    const pin = aux.pinned;
    const envText = await exec.readFile(svc.envFile, { privileged: true });
    if (envText == null) throw new InstallError(`${svc.envFile} does not exist: ${svc.id} is not set up here; nothing was done`);
    const steps = [];
    const step = (text, done) => { steps.push({ step: text, changes: !done }); if (!done && !dryRun) log(text); };

    // 1. The pinned release: the one the link names already, else `current`'s. A link to nowhere is made again.
    let dir = await releaseOf(exec, svc, pin.link);
    const linked = !!dir;
    if (!dir) dir = await releaseOf(exec, svc, svc.release.current);
    if (!dir) throw new InstallError(`neither ${pin.link} nor ${svc.release.current} points at a release in ${svc.release.releasesDir}; deploy ${svc.id} first`);
    const rel = path.basename(dir);
    const unitText = await exec.readFile(path.join(dir, pin.unitFile));
    if (unitText == null) throw new InstallError(`release ${rel} has no ${pin.unitFile}: pin a release that carries it (deploy ${svc.id} first)`);
    if (!unitText.includes(pin.link)) throw new InstallError(`${pin.unitFile} in ${rel} does not run from ${pin.link}; nothing was done`);
    const dropIns = [];
    for (const [dest, src] of Object.entries(pin.dropIns)) {
        const text = await exec.readFile(path.join(dir, src));
        if (text == null) throw new InstallError(`release ${rel} has no ${src}`);
        dropIns.push({ dest: path.join('/etc/systemd/system', dest), text });
    }
    // A new secret while the unit runs: that process keeps the old one, and the service would get the new one at its
    // next restart, so the two would refuse each other. Nothing has changed yet.
    const names = new Map(envfile.parseNames(envText).map((n) => [n.name, n]));
    const planeNow = await systemd.show(exec, aux.unit);
    const n0 = pin.secret && names.get(pin.secret);
    // A unit that is still stopping (deactivating) counts too: its process holds the old secret until it has gone.
    if (pin.secret && (!n0 || n0.empty) && ['active', 'activating', 'reloading', 'deactivating'].includes(planeNow.active)) {
        const stopping = planeNow.active === 'deactivating';
        throw new InstallError(`${pin.secret} is missing or empty in ${svc.envFile} while ${aux.unit} ${stopping ? 'is still stopping' : 'runs'}: a new one would not match the one it holds, and ${svc.id} could not attach after its next restart. Nothing was done. Put the line back as it was, or, ${stopping ? 'once it has stopped (systemctl is-active ' + aux.unit + ' says inactive)' : `once nobody is on the plane, stop it (sudo systemctl stop ${aux.unit})`} and run sudo ovhost install ${name} again: it makes the secret and starts the plane with it`);
    }
    step(linked ? `${pin.link} -> ${rel} (kept)` : `link ${pin.link} -> ${rel}`, linked);
    if (!linked && !dryRun) {
        const tmp = path.join(path.dirname(pin.link), `.${path.basename(pin.link)}.tmp`);
        await exec.removeFile(tmp, { privileged: true });
        await exec.symlink(dir, tmp, { privileged: true });
        const r = await exec.run('mv', ['-T', '-f', tmp, pin.link], { privileged: true });
        if (r.code !== 0) throw new InstallError(`could not link ${pin.link}: ${(r.stderr || '').trim()}`);
    }

    // 2. The directories the unit writes: ProtectSystem=strict refuses to start a unit whose ReadWritePaths= is missing.
    const warnings = [];
    for (const d of writablePaths(unitText)) {
        if (d.startsWith('/run/')) continue; // RuntimeDirectory=: systemd makes it
        const st = await exec.stat(d);
        if (st && st.isDir) {
            if (st.owner !== svc.runAs) warnings.push(`${d} is owned by ${st.owner}, not ${svc.runAs}: the unit cannot write it`);
            step(`${d} exists`, true);
            continue;
        }
        step(`make ${d} (owner ${svc.runAs})`, false);
        if (!dryRun) await exec.mkdir(d, { owner: svc.runAs, mode: 0o755 });
    }

    // 3. The env file: the secret when missing or empty, the declared lines when missing. Values are never printed.
    const add = [];
    let kept = envText;
    if (pin.secret) {
        const n = names.get(pin.secret);
        if (!n || n.empty) {
            step(`add ${pin.secret} to ${svc.envFile} (made here, never shown)`, false);
            // An empty line would win over nothing, so it goes first; nothing else in the file is touched.
            if (n) kept = kept.split('\n').filter((l) => !new RegExp(`^\\s*(?:export\\s+)?${pin.secret}\\s*=`).test(l)).join('\n');
            add.push(`${pin.secret}=${crypto.randomBytes(32).toString('hex')}`);
        } else step(`${pin.secret} is set in ${svc.envFile}`, true);
    }
    for (const [k, v] of Object.entries(pin.env)) {
        if (names.has(k)) { step(`${k} is in ${svc.envFile}`, true); continue; }
        step(`add ${k}=${v} to ${svc.envFile}`, false);
        add.push(`${k}=${v}`);
    }
    if (add.length && !dryRun) {
        const st = await exec.stat(svc.envFile);
        const head = kept && !kept.endsWith('\n') ? `${kept}\n` : kept;
        await exec.writeFile(svc.envFile, `${head}${add.join('\n')}\n`, { privileged: true, mode: st ? st.mode : 0o600 });
    }

    // 4. The unit from the pinned release's example; enabled and running. A running unit is not restarted.
    const write = async (f) => {
        const have = await exec.readFile(f.dest, { privileged: true });
        if (have === f.text) { step(`${f.dest} is ${rel}'s`, true); return false; }
        step(`${have == null ? 'write' : 'replace'} ${f.dest} from ${rel}`, false);
        if (dryRun) return true;
        await exec.mkdir(path.dirname(f.dest), { owner: 'root', mode: 0o755 });
        await exec.writeFile(f.dest, f.text, { privileged: true, mode: 0o644 });
        return true;
    };
    const reload = async () => { step('systemctl daemon-reload', false); if (!dryRun) await systemd.daemonReload(exec); };
    const unitChanged = await write({ dest: path.join('/etc/systemd/system', aux.unit), text: unitText });
    if (unitChanged) await reload();
    const st = await systemd.show(exec, aux.unit);
    const enabled = st.unitFileState === 'enabled';
    step(enabled ? `${aux.unit} is enabled` : `enable ${aux.unit}`, enabled);
    if (!enabled && !dryRun && !(await systemd.enable(exec, aux.unit))) throw new InstallError(`systemctl enable ${aux.unit} failed`);
    const running = st.active === 'active';
    step(running ? `${aux.unit} runs${unitChanged ? ' (the new unit file takes effect at its next restart, when nobody is on it)' : ''}` : `start ${aux.unit}`, running);
    if (!running && !dryRun) {
        const r = await systemd.systemctl(exec, 'start', aux.unit);
        if (r.code !== 0) throw new InstallError(`systemctl start ${aux.unit} failed: ${(r.stderr || '').trim()} (journalctl -u ${aux.unit} -n 50); the service's drop-in was not written`);
    }

    // 5. The service's drop-ins last: Live's names the plane's runtime directory (ReadWritePaths=), which exists only
    // once the plane has started, and a service whose ReadWritePaths= is missing does not start at all.
    let dropInChanged = false;
    for (const f of dropIns) dropInChanged = (await write(f)) || dropInChanged;
    if (dropInChanged) await reload();
    if (dropIns.length) warnings.push(`${svc.units[0]} reads its drop-in at its next restart; ovhost restarted nothing of ${svc.id}`);
    return { name, service: svc.id, unit: aux.unit, release: rel, link: pin.link, dryRun, changed: steps.some((s) => s.changes), steps, warnings };
}

module.exports = { install, find, releaseOf, writablePaths, InstallError };
