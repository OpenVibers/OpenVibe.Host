'use strict';
/** ovhost status: every service — unit states, checkout sha, readiness, protected sessions. Read-only. */
const path = require('path');
const systemd = require('../systemd');
const releaseLayout = require('../release-layout');
const readiness = require('../readiness');
const probes = require('../probes');
const mediaPlane = require('../media-plane');
const { readyState, readyIdentity, serving } = require('../ready-state');
const { readyComponents } = require('../ready-components');
const { datastoreState } = require('../datastore');
const { git } = require('../git');
const { workerHealth, LOOKUP_TIMEOUT_MS } = require('../worker-health');

async function statusOne(ctx, svc) {
    const { exec } = ctx;
    const row = { service: svc.id, managed: svc.managed, units: [], workers: [], auxiliary: [], socket: null, sha: null, branch: null, ready: null, datastore: null, protected: null };
    const pids = new Map();
    for (const u of svc.units) {
        const st = await systemd.show(exec, u);
        if (['active', 'reloading', 'activating', 'deactivating'].includes(st.active)) pids.set(u, { pid: st.mainPid || 0, sub: st.sub });
        row.units.push({ unit: u, active: st.active, sub: st.sub, restarts: st.restarts });
    }
    // Auxiliary units (Mail's Stalwart) belong to the service but are never restarted with it.
    for (const a of svc.auxiliaryUnits) {
        const st = await systemd.show(exec, a.unit);
        const aux = { unit: a.unit, active: st.active, sub: st.sub, restarts: st.restarts };
        // A pinned one (Live's media plane): its release, idle or how many streams, attached or not.
        if (a.pinned && st.load === 'loaded') aux.plane = await mediaPlane.planeStatus(ctx, svc, a, st.active);
        row.auxiliary.push(aux);
    }
    // Worker units are only listed: ovhost never starts, stops or restarts them. Each instance carries its health
    // from one bounded `systemctl show` of it, in UTC (lib/worker-health.js): the state, restart count and time
    // shown are that answer's, never the earlier list's. A lookup that fails, stalls or answers in part is
    // unknown, never stopped, and does not hold up the instances beside it.
    const timeoutMs = ctx.workerLookupMs || LOOKUP_TIMEOUT_MS;
    for (const w of svc.workerUnits) {
        let list;
        try {
            list = await systemd.instances(exec, w, { timeoutMs });
        } catch (err) {
            row.workers.push({ unit: w, active: 'unknown', sub: 'unknown', health: 'unknown', restarts: null, result: null, since: null, error: err.message.split('\n')[0] });
            continue;
        }
        row.workers.push(...await Promise.all(list.map(async (i) => {
            let st;
            try {
                st = await systemd.showInstance(exec, i.unit, { timeoutMs });
            } catch (err) {
                return { unit: i.unit, active: 'unknown', sub: 'unknown', health: 'unknown', restarts: null, result: null, since: null, error: err.message.split('\n')[0] };
            }
            return { unit: i.unit, active: st.active, sub: st.sub, ...workerHealth(st, exec.now()) };
        })));
    }
    if (svc.socketUnit) {
        const st = await systemd.show(exec, svc.socketUnit);
        row.socket = { unit: svc.socketUnit, active: st.active, sub: st.sub };
    }
    try {
        if (svc.layout === 'release') {
            const target = await exec.readlink(svc.codeDir);
            row.sha = target ? String(target).split('/').pop() : null;
            row.branch = 'release';
        } else {
            const g = git(exec, svc);
            row.sha = await g.head();
            row.branch = await g.branch();
        }
    } catch (err) {
        row.shaError = err.message.split('\n')[0];
    }
    if (svc.ready) {
        const p = await readiness.probe(exec, svc);
        // The service's own answer, scoped to it: named degraded/stale/failed checks and when they were observed.
        // A structured answer must name this service (its inventory id, or ready.service); `ok` is a 2xx that the
        // body does not contradict, bound to this service and with evidence that can be checked.
        const observedAt = exec.now();
        const st = readyState(p, { nowMs: observedAt, service: readyIdentity(svc.id, svc.ready) });
        row.ready = { ok: p.ok === true && serving(st), status: p.status || null, error: p.error || null, latencyMs: p.latencyMs, observedAt: new Date(observedAt).toISOString(), ...st };
        // Each named check with its own state and time; the service's state above stays the only verdict.
        const parts = readyComponents(p, { nowMs: observedAt, service: readyIdentity(svc.id, svc.ready) });
        row.ready.components = parts.components;
        row.ready.componentsOmitted = parts.omitted;
        row.ready.componentsUnread = parts.unread;
        // The store the service's own query says answered, beside the database the inventory declares (lib/datastore.js).
        row.datastore = datastoreState(svc, p, st, { nowMs: observedAt });
    } else row.datastore = datastoreState(svc, null, null);
    if (svc.protected) {
        const c = await probes.countProtected(exec, svc);
        row.protected = { label: c.label, count: c.count, unknown: c.unknown || null, notRunning: !!c.notRunning };
    }
    row.revisions = await revisions(ctx, svc, row, pids);
    return row;
}

const SHA_RE = /^[0-9a-f]{7,40}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const firstLine = (err) => String((err && err.message) || err).split('\n')[0];
// A name read from a file or a service's answer, made safe for the one-line table: printable ASCII, no spaces, short.
const plain = (s) => String(s).replace(/[^\x21-\x7e]/g, '?').slice(0, 60);

/** What node_modules/<name>/package.json in `dir` says is installed. -> { version } | { missing } | { error } */
async function installed(exec, dir, name) {
    let text;
    try { text = await exec.readFile(path.join(dir, 'node_modules', name, 'package.json')); } catch (err) { return { error: firstLine(err) }; }
    if (text == null) return { missing: true };
    let pkg;
    try { pkg = JSON.parse(text); } catch { return { error: 'its package.json is not JSON' }; }
    if (!pkg || pkg.name !== name) return { error: `its package.json names ${pkg && pkg.name ? plain(pkg.name) : 'nothing'}` };
    if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) return { error: 'its package.json has no version' };
    return { version: pkg.version };
}

/**
 * The openvibe-* pins of the code in `dir`: what its package-lock.json locks and what its node_modules holds, each
 * apart. A lockfile that is missing, broken, of an unsupported version (npm 6's v1 has no `packages`) or without a
 * packages map is unknown (pins null), never "none"; {} means a readable lockfile that locks no openvibe-* package.
 * Each pin: { locked, installed, optional, state } with state installed | not installed | differs | unknown.
 */
async function pins(exec, dir) {
    const unknown = (why) => ({ pins: null, pinsError: why });
    let text;
    try { text = await exec.readFile(path.join(dir, 'package-lock.json')); } catch (err) { return unknown(firstLine(err)); }
    if (text == null) return unknown('no package-lock.json');
    let lock;
    try { lock = JSON.parse(text); } catch { return unknown('package-lock.json is not JSON'); }
    if (!lock || typeof lock !== 'object' || Array.isArray(lock)) return unknown('package-lock.json is not an object');
    const v = lock.lockfileVersion;
    if (v !== 2 && v !== 3) return unknown(`package-lock.json lockfileVersion ${v === undefined ? 'missing' : JSON.stringify(v)} is not supported (2 or 3)`);
    if (!lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) return unknown('package-lock.json has no packages map');
    const out = {};
    for (const [key, e] of Object.entries(lock.packages)) {
        const m = /^node_modules\/(openvibe-[a-z0-9-]+)$/.exec(key);
        if (!m) continue;
        const name = m[1];
        const entry = e && typeof e === 'object' ? e : {};
        const locked = typeof entry.version === 'string' && VERSION_RE.test(entry.version) ? entry.version : null;
        const optional = !!(entry.optional || entry.dev || entry.devOptional || entry.peer);
        const have = await installed(exec, dir, name);
        const pin = { locked, installed: have.version || null, optional, state: 'unknown' };
        if (have.error) pin.error = have.error;
        else if (have.missing) pin.state = 'not installed';
        else if (!locked) pin.error = entry.link ? 'locked as a link, with no version' : 'the lockfile gives no version';
        else pin.state = have.version === locked ? 'installed' : 'differs';
        out[name] = pin;
    }
    return { pins: out, pinsError: null };
}

/**
 * The code on disk, read once: the release `current` names (release layout) or the checkout's HEAD (in place), and
 * the directory the pins are read from. `key` says which release it is, so two reads can be compared.
 */
async function diskOnce(ctx, svc) {
    if (svc.layout === 'release' && svc.release) {
        const cur = await releaseLayout.currentRelease(ctx, svc);
        if (!cur.dir) return { key: `none:${cur.target || ''}`, code: null, artifact: null, dir: null, codeError: cur.target ? `current points outside the releases (${plain(cur.target)})` : 'no current release' };
        return { key: cur.dir, code: cur.sha, artifact: cur.id, dir: cur.dir, codeError: cur.sha ? null : 'the release names no commit' };
    }
    const head = String(await git(ctx.exec, svc).head());
    const ok = /^[0-9a-f]{40}$/.test(head);
    return { key: head, code: ok ? head : null, artifact: null, dir: svc.codeDir, codeError: ok ? null : 'HEAD is not a commit' };
}

/**
 * One on-disk release for the code sha and the pins: the pins are read from the directory the release resolved to
 * (never through the `current` link a deploy or rollback may switch meanwhile), and the release is resolved again
 * afterwards. If it moved, the read is repeated; a release that keeps moving is unknown, never a mix of two.
 */
async function onDisk(ctx, svc) {
    const unknown = (why) => ({ code: null, artifact: null, dir: null, codeError: why, pins: null, pinsError: why });
    for (let attempt = 0; attempt < 3; attempt++) {
        let a; let b;
        try { a = await diskOnce(ctx, svc); } catch (err) { return unknown(firstLine(err)); }
        const p = a.dir ? await pins(ctx.exec, a.dir) : { pins: null, pinsError: a.codeError };
        try { b = await diskOnce(ctx, svc); } catch (err) { return unknown(firstLine(err)); }
        if (a.key === b.key && a.code === b.code) return { ...a, ...p };
    }
    return unknown('the release on disk changed while it was read (a deploy or rollback is running)');
}

/** The service's units, as one state: none | running | partial | starting | stopping | failed | stopped | unknown. */
function runtimeOf(units) {
    if (!units.length) return 'none';
    const states = units.map((u) => u.active);
    if (states.every((s) => s === 'active')) return 'running';
    if (states.some((s) => !['active', 'activating', 'reloading', 'deactivating', 'failed', 'inactive'].includes(s))) return 'unknown';
    if (states.some((s) => s === 'activating' || s === 'reloading')) return 'starting';
    if (states.some((s) => s === 'deactivating')) return 'stopping';
    if (states.some((s) => s === 'active')) return 'partial';
    if (states.some((s) => s === 'failed')) return 'failed';
    return 'stopped';
}

/**
 * The release each running process was started from: the directory its main pid runs in (/proc/<pid>/cwd; systemd
 * resolves `current` when it starts the unit). Only that is verified; a directory removed under the process (a
 * pruned release) is "deleted", never verified, and a running unit with no main pid makes the whole "unknown", as
 * does a process whose release cannot be compared because the code on disk is unknown.
 * In-place checkouts keep one directory across deploys, so there the process is "unverified".
 */
async function processRelease(ctx, svc, disk, runtime, pids) {
    if (runtime === 'none') return { state: 'no runtime', release: null, sha: null, units: [] };
    if (['stopped', 'failed'].includes(runtime)) return { state: 'no process', release: null, sha: null, units: [] };
    if (!(svc.layout === 'release' && svc.release)) return { state: 'unverified', release: null, sha: null, units: [], reason: 'an in-place checkout: the directory a process runs in does not name its commit' };
    const units = [];
    for (const u of svc.units) {
        const { pid = 0, sub = null } = pids.get(u) || {};
        if (!pid) {
            // A unit that runs with no main pid (Type=forking without a PIDFile) runs code no one has looked at;
            // an exited oneshot or a unit between stop steps runs none.
            if (sub === 'running') units.push({ unit: u, pid: 0, release: null, reason: 'it runs with no main process' });
            continue;
        }
        let cwd = null;
        try { cwd = await ctx.exec.readlink(`/proc/${pid}/cwd`); } catch { /* unknown */ }
        // The kernel names a directory removed under a running process "<path> (deleted)": a pruned release. The
        // process runs code that is no longer on disk, even if a release of the same name was made again since.
        const deleted = cwd ? / \(deleted\)$/.test(String(cwd)) : false;
        const dir = cwd ? String(cwd).replace(/ \(deleted\)$/, '') : null;
        const rel = dir ? path.relative(svc.release.releasesDir, dir) : null;
        const id = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep)[0] : null;
        units.push({ unit: u, pid, release: id && plain(id), deleted, reason: deleted ? 'its release directory was deleted while it runs' : id ? null : cwd ? 'runs outside the releases' : 'its directory cannot be read' });
    }
    if (runtime === 'starting') return { state: 'starting', release: null, sha: null, units };
    const ids = [...new Set(units.map((x) => x.release))];
    const lost = units.find((x) => !x.release);
    if (!units.length || lost) return { state: 'unknown', release: null, sha: null, units, reason: lost ? `${lost.unit} ${lost.reason}` : 'no main process' };
    if (ids.length > 1) return { state: 'mixed', release: null, sha: null, units, reason: `processes run from ${ids.map(plain).join(', ')}` };
    const id = ids[0];
    if (units.some((x) => x.deleted)) return { state: 'deleted', release: id, sha: null, units, reason: `the release directory ${id} was deleted while it runs (pruned)` };
    if (disk.artifact && id === disk.artifact) return { state: 'verified', release: id, sha: disk.code, units };
    let sha = null;
    try { sha = await releaseLayout.releaseSha(ctx, svc, path.join(svc.release.releasesDir, id)); } catch { /* unknown */ }
    // With no release on disk to compare it with (no `current`, `current` outside the releases, or a deploy moving
    // it while it was read), the process's release is known but whether it is the code on disk is not: unknown,
    // never "differs".
    if (!disk.artifact) return { state: 'unknown', release: id, sha, units, reason: `it runs ${id}; the code on disk is unknown, so the two cannot be compared` };
    return { state: 'differs', release: id, sha, units, reason: `the code on disk is ${disk.artifact}` };
}

/**
 * The release descriptor the service serves (/release.json). It is the service's own claim: Live rebuilds it when
 * `current` moves, so a static-only switch changes it with no restart. It is never taken as the process's release.
 * state: named | missing | malformed | wrong service | unknown | unreadable | not declared | not asked (<runtime>)
 */
async function manifest(exec, svc, runtime, code) {
    const none = (state, reason = null, extra = {}) => ({ state, release: null, matchesCode: null, reason, ...extra });
    if (!(svc.ready && svc.ready.release)) return none('not declared');
    if (!['running', 'partial'].includes(runtime)) return none(`not asked (${runtime})`);
    let url;
    try { url = new URL('/release.json', svc.ready.url).href; } catch { return none('unknown', 'no URL for /release.json'); }
    const res = await exec.http(url, { timeoutMs: 5000, headers: svc.ready.headers || {} });
    if (res.status === 404 || res.status === 410) return none('missing', `/release.json answered ${res.status}`);
    if (res.status !== 200) return none('unreadable', `/release.json answered ${res.status || res.error || 'nothing'}`);
    let body;
    try { body = JSON.parse(res.body); } catch { return none('malformed', '/release.json is not JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return none('malformed', '/release.json is not an object');
    const want = svc.ready.service || svc.id;
    if (typeof body.service !== 'string' || !body.service) return none('malformed', '/release.json names no service');
    if (body.service !== want) return none('wrong service', `/release.json names service ${plain(body.service)}, not ${want}`, { service: plain(body.service) });
    const rel = typeof body.release === 'string' ? body.release.toLowerCase() : '';
    if (!SHA_RE.test(rel)) return none('malformed', '/release.json names no commit');
    if (/^0+$/.test(rel)) return none('unknown', 'the service could not read its own release');
    return { state: 'named', release: rel, matchesCode: code ? code.startsWith(rel) : null, reason: null };
}

/**
 * Facts kept apart, so neither a compatible tag nor a descriptor stands in for what runs: the commit the code on
 * disk holds and the release directory (artifact) it sits in, read as one release; the openvibe-* pins that code
 * locks and what is installed beside it; the release each process was verifiably started from; and the release the
 * descriptor names. Nothing is inferred: a stopped or starting service has no verified process, and a descriptor
 * that is missing, malformed, about another service or unknown names nothing.
 */
async function revisions(ctx, svc, row, pids) {
    const runtime = runtimeOf(row.units);
    const disk = await onDisk(ctx, svc);
    const proc = await processRelease(ctx, svc, disk, runtime, pids);
    const desc = await manifest(ctx.exec, svc, runtime, disk.code);
    return { runtime, code: disk.code, codeError: disk.codeError || null, artifact: disk.artifact, pins: disk.pins, pinsError: disk.pinsError, process: proc, manifest: desc };
}

async function status(ctx, ids) {
    const list = ids && ids.length ? ids.map((id) => require('../inventory').service(ctx.inv, id)) : Object.values(ctx.inv.services);
    const rows = [];
    for (const svc of list) rows.push(await statusOne(ctx, svc));
    return rows;
}

module.exports = { status };
