'use strict';
/**
 * What one service's readiness answer says, scoped to that service (plan card 73, ID-06).
 *
 * Services answer /api/ready with openvibe-shared/ready: `ready`, `status`, `service`, `checked_at`,
 * the `failed`, `degraded` and `skipped` check names, and each check's own `status`, `required` and
 * `checked_at`. A plain 2xx/503 says less; this reads the body when there is one and never invents
 * more than it says:
 *
 *   unreachable    no HTTP answer at all
 *   wrong_service  the body names another service (or the inventory expects one it does not name):
 *                  none of its checks, times or failures are shown for this service, and it is not ready.
 *                  A legacy liveness body (no readiness fields, such as Computer's /api/health
 *                  `{ status: 'ok', service: 'openvibe-computer', version }`) may name the service by its
 *                  id or as `openvibe-<id>`; any other name is another service's answer
 *   not_ready      a non-2xx answer; or a 2xx that says it is not ready (`ready: false`, status
 *                  `not_ready`, a `failed` name, a required check that did not pass). `failed` names the
 *                  required checks the service itself reported
 *   unverified     a 2xx whose structured evidence cannot be checked: a JSON body that does not parse
 *                  (or was cut off), no `service`, no usable `checked_at`, a `ready` that is not a
 *                  boolean, a `status` that is not ready/degraded/not_ready, a `failed`/`degraded`/
 *                  `skipped` that is not a list, a `checks` that is not a map of named checks (each an
 *                  object whose `required`, when given, is a boolean), or a required check with no
 *                  usable time. Not ready
 *   stale          a 2xx whose evidence is old: the body's checked_at, or a required check's, is older
 *                  than STALE_SECONDS (or more than SKEW_SECONDS later than now): an old cached answer
 *                  is not today's green
 *   degraded       a 2xx whose `degraded` list names checks (failed optional ones, skipped required ones),
 *                  whose checks say so, or with no check that really passed (status `ok` with its own
 *                  usable, fresh `checked_at`); the service still serves
 *   ready          a 2xx with nothing above. A plain 2xx (no body, text, or JSON without any of the
 *                  readiness fields) stays ready, as it always did
 *
 * A degraded or stale service is that service only: nothing here marks another service or the host.
 * Only check names and times are read; detail, error text and extra fields stay out of the result.
 */
const STALE_SECONDS = 900;
const SKEW_SECONDS = 60;
const NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
// The fields only a structured (openvibe-shared/ready) answer carries. A body with none of them is a plain one,
// unless it names a service and states readiness (`ready`, or one of READY_STATUSES): that claims the format too.
// `service` alone does not: legacy liveness answers such as Computer's /api/health name themselves.
const STRUCTURED = ['checked_at', 'checks', 'failed', 'degraded', 'skipped'];
const READY_STATUSES = new Set(['ready', 'degraded', 'not_ready']);
const LISTS = ['failed', 'degraded', 'skipped'];
// The states in which the service answered for itself and serves (`ovhost status --json` ready.ok).
const SERVING = new Set(['ready', 'degraded', 'stale']);

function names(v) {
    return Array.isArray(v) ? v.filter((n) => typeof n === 'string' && NAME_RE.test(n)) : [];
}

const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** -> { b: the JSON object | null, broken: the body looks like JSON but is not a usable object }. */
function parseBody(body) {
    if (typeof body !== 'string') return { b: null, broken: false };
    const s = body.trim();
    if (!s.startsWith('{') && !s.startsWith('[')) return { b: null, broken: false };
    try {
        const b = JSON.parse(s);
        return plainObject(b) ? { b, broken: false } : { b: null, broken: true };
    } catch { return { b: null, broken: true }; }
}

// What openvibe-shared/ready writes (Date#toISOString), with an offset or fewer fraction digits allowed.
// Date.parse alone also takes RFC 2822 text with "(comments)" and newlines, which must not reach a terminal.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A strict ISO 8601 time -> epoch ms, or null when it is anything else. */
function parseTime(v) {
    if (typeof v !== 'string' || !ISO_RE.test(v)) return null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
}

/** Is an epoch ms older than the limit, or more than SKEW_SECONDS later than now? */
function tooOld(t, nowMs, staleSeconds) {
    return nowMs - t > staleSeconds * 1000 || t - nowMs > SKEW_SECONDS * 1000;
}

const union = (a, more) => a.concat(more.filter((n) => !a.includes(n)));

function isStructured(b) {
    if (!b) return false;
    if (STRUCTURED.some((k) => Object.hasOwn(b, k))) return true;
    return b.service != null && (Object.hasOwn(b, 'ready') || READY_STATUSES.has(b.status));
}

/** The names a legacy liveness body may give this service: its id, or `openvibe-<id>` (Computer's /api/health). */
const legacyNames = (service) => [service, `openvibe-${service}`];

/**
 * @param {{ ok: boolean|null, status?: number, error?: string, body?: string }} probe readiness.probe()'s answer
 * @param {{ nowMs: number, service: string, staleSeconds?: number }} opts `service`: the id this answer must name
 */
function readyState(probe, { nowMs, service, staleSeconds = STALE_SECONDS } = {}) {
    const out = { state: 'unreachable', checkedAt: null, failed: [], degraded: [], skipped: [], stale: [], unverified: [], answeredAs: null };
    if (!probe || !probe.status) return out;
    const { b, broken } = parseBody(probe.body);
    const structured = isStructured(b);
    // Bind an answer to the service asked: another service's checks, times and failures are never this one's.
    // A structured answer must name the service exactly; a legacy liveness body may use a known legacy name.
    const other = b && b.service != null && (structured ? b.service !== service : !legacyNames(service).includes(b.service));
    if (other) {
        out.state = 'wrong_service';
        out.answeredAs = typeof b.service === 'string' && NAME_RE.test(b.service) ? b.service : null;
        return out;
    }
    const own = structured && b.service === service ? b : null;
    if (own) {
        // Never the service's own text: a canonical time, or nothing.
        const t = parseTime(own.checked_at);
        out.checkedAt = t === null ? null : new Date(t).toISOString();
        out.failed = names(own.failed);
        out.skipped = names(own.skipped);
        out.degraded = names(own.degraded).filter((n) => !out.failed.includes(n));
    }
    if (!probe.ok) { out.state = 'not_ready'; return out; }

    // A 2xx is ready only when the body does not say otherwise.
    const checks = own && plainObject(own.checks) ? Object.entries(own.checks) : [];
    const required = [];
    let passed = false;
    let badChecks = false;
    for (const [name, c] of checks) {
        if (!NAME_RE.test(name) || !plainObject(c)) { badChecks = true; continue; }
        if (Object.hasOwn(c, 'required') && typeof c.required !== 'boolean') badChecks = true;
        // Only a check with its own usable, fresh time really passed; one without proves nothing.
        const at = parseTime(c.checked_at);
        if (c.status === 'ok' && at !== null && !tooOld(at, nowMs, staleSeconds)) passed = true;
        if (c.required === false) {
            if (c.status !== 'ok' && c.status !== 'skipped') out.degraded = union(out.degraded, [name]);
            continue;
        }
        required.push([name, c]);
        if (c.status === 'skipped') out.degraded = union(out.degraded, [name]);
        else if (c.status !== 'ok') out.failed = union(out.failed, [name]);
    }
    out.degraded = out.degraded.filter((n) => !out.failed.includes(n));
    // Any entry in `failed`, even one whose name is not shown, says something required failed.
    const saidFailed = own && Array.isArray(own.failed) && own.failed.length > 0;
    if ((b && (b.ready === false || b.status === 'not_ready')) || out.failed.length || saidFailed) { out.state = 'not_ready'; return out; }

    if (broken) out.unverified.push('body');
    if (structured && !own) out.unverified.push('service');
    if (own) {
        if (out.checkedAt === null) out.unverified.push('checked_at');
        if (Object.hasOwn(own, 'ready') && typeof own.ready !== 'boolean') out.unverified.push('ready');
        if (Object.hasOwn(own, 'status') && !READY_STATUSES.has(own.status)) out.unverified.push('status');
        for (const k of LISTS) if (Object.hasOwn(own, k) && !Array.isArray(own[k])) out.unverified.push(k);
        if (!plainObject(own.checks) || badChecks) out.unverified.push('checks');
        for (const [name, c] of required) if (parseTime(c.checked_at) === null) out.unverified.push(name);
    }
    if (out.unverified.length) { out.state = 'unverified'; return out; }

    if (own) {
        for (const [name, c] of required) if (tooOld(parseTime(c.checked_at), nowMs, staleSeconds)) out.stale.push(name);
        if (tooOld(Date.parse(out.checkedAt), nowMs, staleSeconds) || out.stale.length) { out.state = 'stale'; return out; }
    }
    // openvibe-shared/ready: green only when at least one check really passed.
    // Any entry in `degraded`, even one whose name is not shown, keeps it from green.
    const saidDegraded = own && Array.isArray(own.degraded) && own.degraded.length > 0;
    if (out.degraded.length || saidDegraded || (b && b.status === 'degraded') || (own && !passed)) { out.state = 'degraded'; return out; }
    out.state = 'ready';
    return out;
}

/** Does this state mean the service answered for itself and serves? (`ovhost status --json` ready.ok) */
function serving(r) {
    return !!r && SERVING.has(r.state);
}

/** One short word for `ovhost status`: ready · degraded(a,b) · STALE(a) · UNVERIFIED(a) · NOT READY (503: a) · NOT READY (ECONNREFUSED). */
function readyLabel(r) {
    if (!r) return '-';
    const list = (a) => (a.length ? a.join(',') : '');
    switch (r.state) {
        case 'ready': return 'ready';
        case 'degraded': return `degraded(${list(r.degraded) || 'unverified'})`;
        case 'stale': return `STALE(${list(r.stale) || `since ${r.checkedAt}`})`;
        case 'unverified': return `UNVERIFIED(${list(r.unverified)})`;
        case 'wrong_service': return `NOT READY (answered as ${r.answeredAs || 'another service'})`;
        case 'not_ready': return `NOT READY (${r.status}${r.failed.length ? `: ${list(r.failed)}` : ''})`;
        default: return `NOT READY (${r.error || 'unreachable'})`;
    }
}

module.exports = { readyState, readyLabel, serving, STALE_SECONDS, SKEW_SECONDS };
