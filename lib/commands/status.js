'use strict';
/** ovhost status: every service — unit states, checkout sha, readiness, protected sessions. Read-only. */
const path = require('path');
const systemd = require('../systemd');
const releaseLayout = require('../release-layout');
const readiness = require('../readiness');
const probes = require('../probes');
const { readyState, serving } = require('../ready-state');
const { git } = require('../git');
const { workerHealth, LOOKUP_TIMEOUT_MS } = require('../worker-health');

async function statusOne(ctx, svc) {
    const { exec } = ctx;
    const row = { service: svc.id, managed: svc.managed, units: [], workers: [], auxiliary: [], socket: null, sha: null, branch: null, ready: null, protected: null };
    for (const u of svc.units) {
        const st = await systemd.show(exec, u);
        row.units.push({ unit: u, active: st.active, sub: st.sub, restarts: st.restarts });
    }
    // Auxiliary units (Mail's Stalwart) belong to the service but are never restarted with it.
    for (const a of svc.auxiliaryUnits) {
        const st = await systemd.show(exec, a.unit);
        row.auxiliary.push({ unit: a.unit, active: st.active, sub: st.sub, restarts: st.restarts });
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
        const st = readyState(p, { nowMs: observedAt, service: svc.ready.service || svc.id });
        row.ready = { ok: p.ok === true && serving(st), status: p.status || null, error: p.error || null, latencyMs: p.latencyMs, observedAt: new Date(observedAt).toISOString(), ...st };
    }
    if (svc.protected) {
        const c = await probes.countProtected(exec, svc);
        row.protected = { label: c.label, count: c.count, unknown: c.unknown || null, notRunning: !!c.notRunning };
    }
    row.revisions = await revisions(ctx, svc, row);
    return row;
}

/** The library pins the code on disk was installed from: openvibe-* versions in its package-lock.json. */
async function pins(exec, svc) {
    let text;
    try { text = await exec.readFile(path.join(svc.codeDir, 'package-lock.json')); } catch (err) { return { pins: null, pinsError: err.message.split('\n')[0] }; }
    if (text == null) return { pins: null, pinsError: 'no package-lock.json' };
    let lock;
    try { lock = JSON.parse(text); } catch { return { pins: null, pinsError: 'package-lock.json is not JSON' }; }
    const out = {};
    for (const [key, v] of Object.entries((lock && lock.packages) || {})) {
        const m = /^node_modules\/(openvibe-[a-z0-9-]+)$/.exec(key);
        if (m && v && typeof v.version === 'string') out[m[1]] = v.version;
    }
    return { pins: out, pinsError: null };
}

/**
 * Four facts kept apart, so a compatible tag never stands in for what a site serves: the commit the code on disk
 * holds, the release directory (artifact) it sits in, the library pins it was installed from, and the release the
 * running process itself names on /release.json. Nothing is inferred: a stopped service serves nothing, a service
 * with no units has no runtime, and a process that does not name its release is "not reported", never a match.
 */
async function revisions(ctx, svc, row) {
    const { exec } = ctx;
    const active = row.units.filter((u) => u.active === 'active').length;
    const runtime = !row.units.length ? 'none' : active === row.units.length ? 'running' : active ? 'partial' : 'stopped';
    const r = { runtime, code: null, artifact: null, pins: null, pinsError: null, serving: null, servingFrom: null, matches: null };
    if (svc.layout === 'release' && svc.release) {
        try {
            const cur = await releaseLayout.currentRelease(ctx, svc);
            Object.assign(r, { code: cur.sha, artifact: cur.id });
        } catch { /* the code sha stays unknown */ }
    } else if (/^[0-9a-f]{40}$/.test(String(row.sha || ''))) r.code = row.sha;
    Object.assign(r, await pins(exec, svc));
    if (runtime === 'none') r.servingFrom = 'no runtime';
    else if (runtime === 'stopped') r.servingFrom = 'stopped';
    else if (!(svc.ready && svc.ready.release)) r.servingFrom = 'not reported';
    else {
        const res = await exec.http(new URL('/release.json', svc.ready.url).href, { timeoutMs: 5000, headers: svc.ready.headers || {} });
        let named = null;
        try { named = String(JSON.parse(res.body).release || '').toLowerCase(); } catch { /* not JSON */ }
        if (res.status === 200 && /^[0-9a-f]{7,40}$/.test(named || '')) {
            r.serving = named;
            r.servingFrom = 'release.json';
            r.matches = r.code ? r.code.startsWith(named) : null;
        } else r.servingFrom = `release.json unreadable (${res.status || res.error || 'no answer'})`;
    }
    return r;
}

async function status(ctx, ids) {
    const list = ids && ids.length ? ids.map((id) => require('../inventory').service(ctx.inv, id)) : Object.values(ctx.inv.services);
    const rows = [];
    for (const svc of list) rows.push(await statusOne(ctx, svc));
    return rows;
}

module.exports = { status };
