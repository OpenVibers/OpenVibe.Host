'use strict';
/**
 * Which store a service really serves from (plan card 114): the inventory's `databases` say what is
 * configured; only the service's own readiness query says what answered. openvibe-sdk/db's
 * db.ready() runs `SELECT 1` on the serving handle and names the adapter that answered it
 * (`checks.db.detail.store`: `postgresql`, or `pglite` for the embedded development database). A
 * declared PostgreSQL database proves nothing about the running process; a service that falls back
 * to an embedded store must not read as PostgreSQL.
 *
 *   native      every passing, fresh check that names a store names `postgresql`
 *   fallback    a passing, fresh check names another store (pglite, sqlite, ...): NOT native
 *   unreported  the service answered for itself but no passing, fresh check names a store (an older
 *               release, or a readiness route without one): configured only, not verified
 *   unknown     the readiness answer cannot be used (no answer, another service's, not ready,
 *               unverified or stale): never native
 *   unchecked   no ready URL declared
 *
 * A synthetic (demo/QA) check never counts here either, whatever store it names (see ready-state.js).
 * Only a check's `store` word is read; any other detail, error text and extra field stay out. A store
 * word that is not a plain name is shown as `other`, never repeated.
 */
const { parseBody, parseTime, tooOld, STALE_SECONDS } = require('./ready-state');

const NATIVE = 'postgresql';
const STORE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const USABLE = new Set(['ready', 'degraded']);
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * @param {object} svc      the normalised inventory entry (its `databases` and `ready`)
 * @param {object|null} probe  readiness.probe()'s answer, or null when there is no ready URL
 * @param {object|null} ready  readyState() of that answer (already bound to this service)
 * @returns {null | { state, declared, stores, checks, reason? }} null when the inventory declares no database
 */
function datastoreState(svc, probe, ready, { nowMs, staleSeconds = STALE_SECONDS } = {}) {
    const declared = (svc.databases || []).filter((d) => d.engine === 'postgresql').map((d) => d.database);
    if (!declared.length) return null;
    const out = { state: 'unknown', declared, stores: [], checks: [] };
    if (!svc.ready || !probe) return { ...out, state: 'unchecked', reason: 'no ready URL declared' };
    // Only an answer the service gave for itself, serving and fresh, can say which store answered.
    if (!ready || !USABLE.has(ready.state)) return { ...out, reason: `readiness ${ready ? ready.state : 'missing'}` };
    const { b } = parseBody(probe.body);
    const checks = b && plainObject(b.checks) ? Object.entries(b.checks) : [];
    // A demo/QA (synthetic) check never counts, so the store it names is not the one serving.
    const synthetic = new Set((ready.synthetic || []).map((c) => c.name));
    for (const [name, c] of checks) {
        if (!plainObject(c) || c.synthetic === true || synthetic.has(name)) continue;
        if (!plainObject(c.detail) || !Object.hasOwn(c.detail, 'store')) continue;
        // A failed, skipped or old check says nothing about the store serving now.
        const at = parseTime(c.checked_at);
        if (c.status !== 'ok' || at === null || tooOld(at, nowMs, staleSeconds)) continue;
        const store = typeof c.detail.store === 'string' && STORE_RE.test(c.detail.store) ? c.detail.store : 'other';
        out.checks.push(name);
        if (!out.stores.includes(store)) out.stores.push(store);
    }
    if (!out.stores.length) return { ...out, state: 'unreported', reason: 'no passing check names its store' };
    if (out.stores.every((s) => s === NATIVE)) return { ...out, state: 'native' };
    return { ...out, state: 'fallback', reason: `declared ${declared.join(', ')}, answered by ${out.stores.filter((s) => s !== NATIVE).join(', ')}` };
}

/** One short word for `ovhost status`: store=postgresql · STORE=PGLITE(not ov_live) · store=unreported · store=unknown. */
function datastoreLabel(d) {
    if (!d) return '';
    switch (d.state) {
        case 'native': return 'store=postgresql';
        case 'fallback': return `STORE=${d.stores.filter((s) => s !== NATIVE).join(',').toUpperCase()}(not ${d.declared.join(',')})`;
        default: return `store=${d.state}`;
    }
}

module.exports = { datastoreState, datastoreLabel, NATIVE };
