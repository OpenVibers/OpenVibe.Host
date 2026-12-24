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
 *                  usable, fresh `checked_at`); the service still serves. `degraded` names a check only
 *                  with current evidence: its own entry in `checks` says so explicitly (`required: false`
 *                  and status `fail`, or `required: true` and status `skipped`), at its own usable, fresh
 *                  `checked_at`, and the `degraded` list names it. A name with stale, missing or
 *                  contradictory evidence (no status, no `required`, no `degraded` list) keeps the service
 *                  degraded but is not named: it is listed in `unconfirmed` and shown as `unverified`
 *                  (`degraded(unverified)`, or `degraded(media,unverified)` beside a named one)
 *   ready          a 2xx with nothing above. A plain 2xx (no body, text, or JSON that claims no readiness)
 *                  stays ready, as it always did, and so does a legacy liveness body (`status: 'ok'`)
 *
 * A JSON body claims readiness when it has `ready`, `checked_at`, `checks`, `failed`, `degraded` or `skipped`,
 * a `status` other than the legacy liveness `ok`, or one of the readiness keys mistyped (`Ready`, `checkedAt`,
 * `STATUS`). Such a claim is the structured format: it is ready only with this service's id, a `checks` map
 * and its own ISO `checked_at`; `{"ready":true}` or `{"status":"ready"}` alone is unverified, never green.
 * Times are read only as real calendar dates: 2026-02-31 or 24:00 is no time at all, not the date it rolls into.
 *
 * A check the service marks `synthetic: true` (demo/QA data, a routing proof), or lists in the body's
 * `synthetic` map (name -> result, where openvibe-shared/ready puts them, never in `checks`), is listed on its
 * own in `synthetic` ({ name, status: ok|skipped|pending|fail, checkedAt }) and never counts: not as the check that passed,
 * not toward degraded, stale or unverified, and not as a failure. Its name leaves `failed`, `degraded` and
 * `skipped`, and a `status: 'degraded'` whose `degraded` list names only synthetic checks is not degraded.
 * A `synthetic` that is not a boolean is a malformed check (unverified); a `synthetic` map that is not a map
 * of named results, or names a check that is also in `checks`, is unverified and hides nothing. The HTTP answer stays the service's
 * own: a 503 is not ready, as it is for deploys; keep a synthetic check optional (`required: false`).
 *
 * A degraded or stale service is that service only: nothing here marks another service or the host.
 * Only check names and times are read; detail, error text and extra fields stay out of the result.
 */
const STALE_SECONDS = 900;
const SKEW_SECONDS = 60;
const NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
// The fields only a structured (openvibe-shared/ready) answer carries. A body with none of them is a plain one,
// unless it states readiness some other way (see claimsReadiness). `service` alone does not: legacy liveness
// answers such as Computer's /api/health `{ status: 'ok', service: 'openvibe-computer' }` name themselves.
const STRUCTURED = ['checked_at', 'checks', 'failed', 'degraded', 'skipped'];
// The only `status` a body may carry without the structured evidence: legacy liveness (Computer's /api/health).
const LIVENESS_STATUS = 'ok';
// Every key of the format; one written another way (`Ready`, `checkedAt`, `checked-at`, `STATUS`) is a mistyped claim.
const FORMAT_KEYS = ['ready', 'status', 'service', ...STRUCTURED];
const squash = (k) => k.toLowerCase().replace(/[^a-z]/g, '');
const SQUASHED_KEYS = new Set(FORMAT_KEYS.map(squash));
const READY_STATUSES = new Set(['ready', 'degraded', 'not_ready']);
const LISTS = ['failed', 'degraded', 'skipped'];
// What a synthetic check's line may say; `pending`: openvibe-shared/ready answered before its first run finished.
const SYNTHETIC_STATUSES = new Set(['ok', 'skipped', 'pending']);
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
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** Do these ISO_RE parts name a real date and clock time? Date.parse rolls 2026-02-31 into March and 24:00 into the next day. */
function realDate([, y, mo, d, h, mi, s, oh = '0', om = '0']) {
    const [year, month, day, hour, minute, second, offH, offM] = [y, mo, d, h, mi, s, oh, om].map(Number);
    if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59 || offH > 23 || offM > 59) return false;
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** A strict ISO 8601 time that names a real date -> epoch ms, or null when it is anything else. */
function parseTime(v) {
    const m = typeof v === 'string' ? ISO_RE.exec(v) : null;
    if (!m || !realDate(m)) return null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
}

/** Is an epoch ms older than the limit, or more than SKEW_SECONDS later than now? */
function tooOld(t, nowMs, staleSeconds) {
    return nowMs - t > staleSeconds * 1000 || t - nowMs > SKEW_SECONDS * 1000;
}

const union = (a, more) => a.concat(more.filter((n) => !a.includes(n)));

/**
 * Does this service's own body give current evidence that check `name` is degraded? Its `checks` entry says so
 * explicitly, as openvibe-shared/ready writes it (`required: false` with status `fail`, or `required: true` with
 * status `skipped`), with its own usable `checked_at` that is not stale, and the body's `degraded` list names it
 * too. A missing status, a missing `required`, or a missing `degraded` list is not evidence.
 */
function currentlyDegraded(own, name, nowMs, staleSeconds) {
    const c = own && plainObject(own.checks) && Object.hasOwn(own.checks, name) ? own.checks[name] : null;
    if (!plainObject(c)) return false;
    const at = parseTime(c.checked_at);
    if (at === null || tooOld(at, nowMs, staleSeconds)) return false;
    const says = (c.required === false && c.status === 'fail') || (c.required === true && c.status === 'skipped');
    return says && Array.isArray(own.degraded) && own.degraded.includes(name);
}

/**
 * Does this JSON body claim readiness (the structured format), so that it is ready only with its evidence?
 * Any readiness field, `ready` in any form, a `status` other than legacy liveness `ok`, or a mistyped format key.
 */
function claimsReadiness(b) {
    if (!b) return false;
    if (STRUCTURED.some((k) => Object.hasOwn(b, k)) || Object.hasOwn(b, 'ready')) return true;
    if (Object.hasOwn(b, 'status') && b.status !== LIVENESS_STATUS) return true;
    return Object.keys(b).some((k) => !FORMAT_KEYS.includes(k) && SQUASHED_KEYS.has(squash(k)));
}

/** The names a legacy liveness body may give this service: its id, or `openvibe-<id>` (Computer's /api/health). */
const legacyNames = (service) => [service, `openvibe-${service}`];

/**
 * @param {{ ok: boolean|null, status?: number, error?: string, body?: string }} probe readiness.probe()'s answer
 * @param {{ nowMs: number, service: string, staleSeconds?: number }} opts `service`: the id this answer must name
 */
function readyState(probe, { nowMs, service, staleSeconds = STALE_SECONDS } = {}) {
    const out = { state: 'unreachable', checkedAt: null, failed: [], degraded: [], unconfirmed: [], skipped: [], stale: [], unverified: [], synthetic: [], answeredAs: null };
    if (!probe || !probe.status) return out;
    const { b, broken } = parseBody(probe.body);
    let badSynthetic = false;
    const structured = claimsReadiness(b);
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
        const listSynthetic = (name, c) => {
            const at = parseTime(c.checked_at);
            const status = SYNTHETIC_STATUSES.has(c.status) ? c.status : 'fail';
            out.synthetic.push({ name, status, checkedAt: at === null ? null : new Date(at).toISOString() });
        };
        const realChecks = plainObject(own.checks) ? own.checks : {};
        for (const [name, c] of Object.entries(realChecks)) {
            if (NAME_RE.test(name) && plainObject(c) && c.synthetic === true) listSynthetic(name, c);
        }
        // openvibe-shared/ready keeps synthetic results out of `checks`, in their own map (name -> result).
        // An entry that is not a named result, says it is not synthetic, or shares a name with a check in
        // `checks` is malformed: it never hides that check, and the answer is unverified.
        if (Object.hasOwn(own, 'synthetic')) {
            if (!plainObject(own.synthetic)) badSynthetic = true;
            else for (const [name, c] of Object.entries(own.synthetic)) {
                if (!NAME_RE.test(name) || !plainObject(c) || Object.hasOwn(realChecks, name) || (Object.hasOwn(c, 'synthetic') && c.synthetic !== true)) { badSynthetic = true; continue; }
                listSynthetic(name, c);
            }
        }
    }
    // Demo/QA checks are shown apart and never count for or against the service.
    const synthetic = new Set(out.synthetic.map((c) => c.name));
    const real = (n) => !synthetic.has(n);
    out.failed = out.failed.filter(real);
    out.degraded = out.degraded.filter(real);
    out.skipped = out.skipped.filter(real);
    if (!probe.ok) { out.state = 'not_ready'; return out; }

    // A 2xx is ready only when the body does not say otherwise.
    const checks = own && plainObject(own.checks) ? Object.entries(own.checks) : [];
    const required = [];
    let passed = false;
    let badChecks = false;
    for (const [name, c] of checks) {
        if (!NAME_RE.test(name) || !plainObject(c)) { badChecks = true; continue; }
        if (Object.hasOwn(c, 'required') && typeof c.required !== 'boolean') badChecks = true;
        if (Object.hasOwn(c, 'synthetic') && typeof c.synthetic !== 'boolean') badChecks = true;
        if (synthetic.has(name)) continue;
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
    const saidFailed = own && Array.isArray(own.failed) && own.failed.some(real);
    if ((b && (b.ready === false || b.status === 'not_ready')) || out.failed.length || saidFailed) { out.state = 'not_ready'; return out; }

    // A check is named degraded now only with its own current evidence: its entry in `checks` says so (a failed
    // optional check, a skipped required one) at its own usable, fresh time, and agrees with the body's `degraded`
    // list. A name with stale, missing or contradictory evidence keeps the service from green, but is not named.
    // `unconfirmed` keeps those names, so a stale one beside a current one is shown as unverified, not dropped.
    const unconfirmed = out.degraded.filter((n) => !currentlyDegraded(own, n, nowMs, staleSeconds));
    out.degraded = out.degraded.filter((n) => !unconfirmed.includes(n));
    out.unconfirmed = unconfirmed;

    if (broken) out.unverified.push('body');
    if (structured && !own) out.unverified.push('service');
    if (own) {
        if (out.checkedAt === null) out.unverified.push('checked_at');
        if (Object.hasOwn(own, 'ready') && typeof own.ready !== 'boolean') out.unverified.push('ready');
        if (Object.hasOwn(own, 'status') && !READY_STATUSES.has(own.status)) out.unverified.push('status');
        for (const k of LISTS) if (Object.hasOwn(own, k) && !Array.isArray(own[k])) out.unverified.push(k);
        if (!plainObject(own.checks) || badChecks) out.unverified.push('checks');
        if (badSynthetic) out.unverified.push('synthetic');
        for (const [name, c] of required) if (parseTime(c.checked_at) === null) out.unverified.push(name);
    }
    if (out.unverified.length) { out.state = 'unverified'; return out; }

    if (own) {
        for (const [name, c] of required) if (tooOld(parseTime(c.checked_at), nowMs, staleSeconds)) out.stale.push(name);
        if (tooOld(Date.parse(out.checkedAt), nowMs, staleSeconds) || out.stale.length) { out.state = 'stale'; return out; }
    }
    // openvibe-shared/ready: green only when at least one check really passed.
    // Any entry in `degraded`, even one whose name is not shown, keeps it from green.
    // A `status: 'degraded'` explained only by synthetic checks is not degraded.
    const saidDegraded = own && Array.isArray(own.degraded) && own.degraded.some(real);
    const onlySynthetic = own && Array.isArray(own.degraded) && own.degraded.length > 0 && !saidDegraded;
    if (out.degraded.length || unconfirmed.length || saidDegraded || (b && b.status === 'degraded' && !onlySynthetic) || (own && !passed)) { out.state = 'degraded'; return out; }
    out.state = 'ready';
    return out;
}

/**
 * The id a service's readiness body must name: the inventory entry's `ready.service` when the service calls itself
 * something else, otherwise its inventory id. null when `ready.service` is set but is not a service id (the
 * inventory refuses that entry; a caller reading the raw file must then not trust any body for it).
 * One rule for `ovhost status` and deploy/scripts/ready-health.sh.
 */
function readyIdentity(id, ready) {
    const alias = ready && typeof ready === 'object' ? ready.service : undefined;
    if (alias == null) return id;
    return typeof alias === 'string' && NAME_RE.test(alias) ? alias : null;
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
        case 'degraded': return `degraded(${list([...r.degraded, ...(r.unconfirmed && r.unconfirmed.length ? ['unverified'] : [])]) || 'unverified'})`;
        case 'stale': return `STALE(${list(r.stale) || `since ${r.checkedAt}`})`;
        case 'unverified': return `UNVERIFIED(${list(r.unverified)})`;
        case 'wrong_service': return `NOT READY (answered as ${r.answeredAs || 'another service'})`;
        case 'not_ready': return `NOT READY (${r.status}${r.failed.length ? `: ${list(r.failed)}` : ''})`;
        default: return `NOT READY (${r.error || 'unreachable'})`;
    }
}

/** The `ovhost status` line for demo/QA checks, or null: `demo/QA, not counted: seed ok at <time>; proof fail (no time)`. */
function syntheticLine(r) {
    if (!r || !Array.isArray(r.synthetic) || !r.synthetic.length) return null;
    return `demo/QA, not counted: ${r.synthetic.map((c) => `${c.name} ${c.status} ${c.checkedAt ? `at ${c.checkedAt}` : '(no time)'}`).join('; ')}`;
}

module.exports = { readyState, readyLabel, readyIdentity, syntheticLine, serving, parseBody, parseTime, tooOld, NAME_RE, STALE_SECONDS, SKEW_SECONDS };
