'use strict';
/**
 * What one service's readiness answer says, scoped to that service (plan card 73, ID-06).
 *
 * Services answer /api/ready with openvibe-shared/ready: `status`, `checked_at`, the `failed`,
 * `degraded` and `skipped` check names, and each check's own `checked_at`. A plain 2xx/503 says less;
 * this reads the body when there is one and never invents more than it says:
 *
 *   unreachable  no HTTP answer at all
 *   not_ready    a non-2xx answer; `failed` names the required checks the service itself reported
 *   stale        a 2xx whose evidence is old: the body's checked_at, or a required check's, is older
 *                than STALE_SECONDS (or later than now) — an old cached answer is not today's green
 *   degraded     a 2xx naming optional checks that failed or were skipped (the service still serves)
 *   ready        a 2xx with nothing above
 *
 * A degraded or stale service is that service only: nothing here marks another service or the host.
 * Only check names and times are read; detail, error text and extra fields stay out of the result.
 */
const STALE_SECONDS = 900;
const SKEW_SECONDS = 60;
const NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

function names(v) {
    return Array.isArray(v) ? v.filter((n) => typeof n === 'string' && NAME_RE.test(n)) : [];
}

function parseBody(body) {
    if (typeof body !== 'string' || !body.trim().startsWith('{')) return null;
    try {
        const b = JSON.parse(body);
        return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
    } catch { return null; }
}

/** Is an ISO time older than the limit, or later than now? -> true | false | null (no usable time). */
function isStale(iso, nowMs, staleSeconds) {
    if (typeof iso !== 'string') return null;
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return null;
    return nowMs - t > staleSeconds * 1000 || t - nowMs > SKEW_SECONDS * 1000;
}

/**
 * @param {{ ok: boolean|null, status?: number, error?: string, body?: string }} probe readiness.probe()'s answer
 * @param {{ nowMs: number, staleSeconds?: number }} opts
 */
function readyState(probe, { nowMs, staleSeconds = STALE_SECONDS } = {}) {
    const out = { state: 'unreachable', checkedAt: null, failed: [], degraded: [], skipped: [], stale: [] };
    if (!probe || !probe.status) return out;
    const b = parseBody(probe.body);
    if (b) {
        out.checkedAt = isStale(b.checked_at, nowMs, Infinity) === null ? null : b.checked_at;
        out.failed = names(b.failed);
        out.skipped = names(b.skipped);
        out.degraded = names(b.degraded).filter((n) => !out.failed.includes(n));
    }
    if (!probe.ok) { out.state = 'not_ready'; return out; }
    if (b) {
        const checks = b.checks && typeof b.checks === 'object' ? b.checks : {};
        for (const [name, c] of Object.entries(checks)) {
            if (!NAME_RE.test(name) || !c || typeof c !== 'object' || c.required === false) continue;
            if (isStale(c.checked_at, nowMs, staleSeconds)) out.stale.push(name);
        }
        if (isStale(b.checked_at, nowMs, staleSeconds) || out.stale.length) { out.state = 'stale'; return out; }
        if (out.degraded.length || b.status === 'degraded') { out.state = 'degraded'; return out; }
    }
    out.state = 'ready';
    return out;
}

/** One short word for `ovhost status`: ready · degraded(a,b) · STALE(a) · NOT READY (503: a) · NOT READY (ECONNREFUSED). */
function readyLabel(r) {
    if (!r) return '-';
    const list = (a) => (a.length ? a.join(',') : '');
    switch (r.state) {
        case 'ready': return 'ready';
        case 'degraded': return `degraded(${list(r.degraded) || 'unverified'})`;
        case 'stale': return `STALE(${list(r.stale) || `since ${r.checkedAt}`})`;
        case 'not_ready': return `NOT READY (${r.status}${r.failed.length ? `: ${list(r.failed)}` : ''})`;
        default: return `NOT READY (${r.error || 'unreachable'})`;
    }
}

module.exports = { readyState, readyLabel, STALE_SECONDS };
