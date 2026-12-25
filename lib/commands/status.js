'use strict';
/** ovhost status: every service — unit states, checkout sha, readiness, protected sessions. Read-only. */
const systemd = require('../systemd');
const readiness = require('../readiness');
const probes = require('../probes');
const { readyState, readyIdentity, serving } = require('../ready-state');
const { readyComponents } = require('../ready-components');
const { datastoreState } = require('../datastore');
const { git } = require('../git');
const { workerHealth, LOOKUP_TIMEOUT_MS } = require('../worker-health');

async function statusOne(ctx, svc) {
    const { exec } = ctx;
    const row = { service: svc.id, managed: svc.managed, units: [], workers: [], auxiliary: [], socket: null, sha: null, branch: null, ready: null, datastore: null, protected: null };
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
    return row;
}

async function status(ctx, ids) {
    const list = ids && ids.length ? ids.map((id) => require('../inventory').service(ctx.inv, id)) : Object.values(ctx.inv.services);
    const rows = [];
    for (const svc of list) rows.push(await statusOne(ctx, svc));
    return rows;
}

module.exports = { status };
