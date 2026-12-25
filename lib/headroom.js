'use strict';
/**
 * `ovhost headroom` (plan card 75, OPS-02): today's measurements decide whether queueable work may run on this host,
 * not a nominal budget. It reads the host's Prometheus (instant queries, nothing is written) and answers three lanes:
 *
 *   interactive  always "serve": request-serving work is never moved by this; "strained" names the slowest event loop.
 *   batch        "run" only when every reading is present, usable and inside its limit, the host and every declared
 *                service target is up with a usable event-loop value, the DiskAlmostFull and MemoryLow rules are
 *                installed and evaluating healthily, and neither fires nor is pending; otherwise "defer" with each
 *                reason. A reading Prometheus does not have (missing, NaN, null, partial, from a dead target, stamped
 *                more than 2 minutes from now, or a job reported twice) is never headroom, and an
 *                empty firing list proves nothing unless the rules that would fill it are known to evaluate.
 *   storage      "offload" (finished media to the object tiers first) when the root disk is below the offload line or
 *                DiskAlmostFull fires, even when the CPU is busy: freeing the disk keeps archives playable.
 *
 * It decides and reports only: it starts, stops and moves nothing. Exit code: 0 batch may run, 1 defer, 2 Prometheus
 * did not answer (also defer), so a batch wrapper can gate itself with `ovhost headroom && …`.
 */
const { scrapeJobs } = require('../scripts/prometheus-config');

const DEFAULT_PROMETHEUS = 'http://127.0.0.1:9090';

const LIMITS = {
    diskFreeOffload: 0.20, // root filesystem free share below which finished media should leave the local disk
    diskFreeBatch: 0.15, // DiskAlmostFull's line: below it no new batch work (remux copies multiply disk use)
    cpuBusy: 0.80, // host CPU busy share over 15 minutes
    loopP99: 0.25, // seconds: the worst service's event-loop p99 over 15 minutes
};

const ROOT = 'mountpoint="/",fstype!~"tmpfs|overlay"';
const QUERIES = {
    diskFree: `min(node_filesystem_avail_bytes{${ROOT}} / node_filesystem_size_bytes{${ROOT}})`,
    cpuBusy: '1 - avg(rate(node_cpu_seconds_total{mode="idle"}[15m]))',
    loopP99: 'max by (job) (max_over_time(nodejs_eventloop_lag_seconds{stat="p99"}[15m]))',
    alerts: 'ALERTS{alertstate="firing",alertname=~"DiskAlmostFull|MemoryLow"}',
    up: 'min by (job) (up)', // 1 only when every target of the job answered its last scrape: the freshness of the rest
};
const REQUIRED_RULES = ['DiskAlmostFull', 'MemoryLow'];
// A rule not evaluated within this long is not evaluating, whatever interval its group reports: its state describes an
// older moment (Prometheus evaluates every minute by default, so this is three evaluations).
const MAX_EVALUATION_AGE_MS = 180000;
const RULE_STATES = ['inactive', 'pending', 'firing']; // the states Prometheus's rules API defines
// An instant query answers at Prometheus's evaluation time, so a sample stamped further from now than this describes
// another moment (a cached or replayed answer, a wrong clock) and is no reading.
const SAMPLE_SKEW_MS = 120000;
// A sample value as Prometheus writes it: a plain decimal, optionally signed, with an optional exponent. Number() alone
// would also read '0x1', '0b1', '0o1' and padded text, which are no samples.
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const queryUrl = (prom, q) => `${prom}/api/v1/query?query=${encodeURIComponent(q)}`;
const rulesUrl = (prom) => `${prom}/api/v1/rules?type=alert`;
const pct = (x) => `${(x * 100).toFixed(1)}%`;

/** A Prometheus JSON answer's data, or null: not 200, not JSON, not success, or carrying warnings (a partial result). */
async function ask(exec, url) {
    const r = await exec.request(url, { timeoutMs: 5000 });
    if (r.status !== 200) return null;
    try {
        const j = JSON.parse(r.body);
        if (!j || j.status !== 'success' || !j.data) return null;
        if (Array.isArray(j.warnings) && j.warnings.length) return null;
        return j.data;
    } catch { return null; }
}

/** One instant query → the result vector, or null when Prometheus did not answer it (or answered partially). */
async function query(exec, prom, q) {
    const d = await ask(exec, queryUrl(prom, q));
    return d && Array.isArray(d.result) ? d.result : null;
}

/**
 * A sample's number, only when it is a real one and current: a finite string or number stamped within SAMPLE_SKEW_MS
 * of nowMs. null, '', [], 'NaN', '+Inf' and malformed text ('0x1', ' 1 ') are none (a real 0 stays 0), and so is a
 * sample from another moment.
 */
function numberOf(row, nowMs) {
    const pair = row && Array.isArray(row.value) && row.value.length === 2 ? row.value : null;
    if (!pair) return null;
    const at = Number(pair[0]) * 1000;
    if (typeof pair[0] !== 'number' || !Number.isFinite(at) || !Number.isFinite(nowMs) || Math.abs(at - nowMs) > SAMPLE_SKEW_MS) return null;
    const raw = pair[1];
    if (typeof raw === 'string' ? !DECIMAL.test(raw) : typeof raw !== 'number') return null;
    const v = Number(raw);
    return Number.isFinite(v) ? v : null;
}

/** A vector that must hold exactly one usable series (min()/avg() aggregates) → its number, else null. */
const single = (vec, nowMs) => (vec && vec.length === 1 ? numberOf(vec[0], nowMs) : null);

/** A `by (job)` vector → job -> number (null when unusable). A job that appears twice is unusable: one row could hide the other. */
function byJob(vec, nowMs) {
    const m = new Map();
    for (const row of vec || []) {
        const job = String((row && row.metric && row.metric.job) || '');
        m.set(job, m.has(job) ? null : numberOf(row, nowMs));
    }
    return m;
}

/** The jobs the inventory scrapes: the service ids with a port and metrics on, or null when the inventory cannot be read. */
async function expectedJobs(ctx) {
    try {
        const raw = JSON.parse(await ctx.exec.readFile(ctx.inv.file, { privileged: true }));
        return scrapeJobs(raw).map((j) => j.id);
    } catch { return null; }
}

/** The required alert rules → { missing, unhealthy, firing, pending } from /api/v1/rules, or null when it did not answer. */
function ruleState(data, nowMs) {
    if (!data || !Array.isArray(data.groups)) return null;
    const found = new Map(); // name -> [{ rule, group }]
    for (const g of data.groups) {
        for (const r of Array.isArray(g && g.rules) ? g.rules : []) {
            if (r && r.type === 'alerting' && REQUIRED_RULES.includes(r.name)) {
                if (!found.has(r.name)) found.set(r.name, []);
                found.get(r.name).push({ r, g });
            }
        }
    }
    const missing = REQUIRED_RULES.filter((n) => !found.has(n));
    const unhealthy = [];
    const firing = [];
    const pending = []; // the rule's condition holds now, but not yet for its `for:` (MemoryLow has no direct reading here)
    for (const [name, list] of found) {
        let bad = null;
        for (const { r, g } of list) {
            const at = Date.parse(r.lastEvaluation || g.lastEvaluation);
            const maxAge = MAX_EVALUATION_AGE_MS;
            if (r.health !== 'ok') bad = `health ${r.health || 'unknown'}`;
            else if (r.lastError) bad = 'last evaluation failed';
            else if (!Number.isFinite(at) || at < Date.parse('2000-01-01T00:00:00Z') || nowMs - at > maxAge || at - nowMs > maxAge) bad = 'not evaluated recently';
            else if (!RULE_STATES.includes(r.state)) bad = 'state unknown'; // no state is no proof the rule is quiet
            if (r.state === 'firing') firing.push(name);
            else if (r.state === 'pending') pending.push(name);
        }
        if (bad) unhealthy.push(`${name} (${bad})`);
    }
    return { missing, unhealthy: unhealthy.sort(), firing: [...new Set(firing)].sort(), pending: [...new Set(pending)].filter((n) => !firing.includes(n)).sort() };
}

/** The readings, each null when Prometheus has none that can be trusted. */
async function measure(ctx, prom) {
    const { exec } = ctx;
    const [disk, cpu, loop, alerts, up, rulesData, expected] = await Promise.all([
        ...[QUERIES.diskFree, QUERIES.cpuBusy, QUERIES.loopP99, QUERIES.alerts, QUERIES.up].map((q) => query(exec, prom, q)),
        ask(exec, rulesUrl(prom)),
        expectedJobs(ctx),
    ]);
    // Each declared service needs a usable event-loop value and a target that answered its last scrape (max_over_time
    // alone keeps a dead service's old samples for 15 minutes); the node target feeds the disk and CPU readings.
    const nowMs = exec.now();
    const loopByJob = byJob(loop, nowMs);
    const upByJob = byJob(up, nowMs);
    let worst = null;
    const missing = [];
    const down = [];
    if (expected) {
        for (const id of expected) {
            const v = loopByJob.get(id);
            if (v == null) missing.push(id);
            else if (!worst || v > worst.seconds) worst = { service: id, seconds: v };
            if (up && upByJob.get(id) !== 1) down.push(id);
        }
        if (up && upByJob.get('node') !== 1) down.push('node');
    }
    const answered = [disk, cpu, loop, alerts, up, rulesData].some((x) => x !== null);
    return {
        answered,
        diskFree: single(disk, nowMs),
        cpuBusy: single(cpu, nowMs),
        loop: worst,
        services: expected && loop && up ? { expected, missing, down } : null, // null: the declared set or a vector is unknown
        alerts: alerts ? [...new Set(alerts.map((a) => String((a.metric && a.metric.alertname) || '')).filter(Boolean))].sort() : null,
        rules: ruleState(rulesData, nowMs),
    };
}

/** Readings → the three lanes, each with its reasons. Pure, so the rules are tested without a Prometheus. */
function decide(m, limits = LIMITS) {
    const defer = [];
    if (m.diskFree == null) defer.push('no disk reading');
    else if (m.diskFree < limits.diskFreeBatch) defer.push(`disk free ${pct(m.diskFree)} is below ${pct(limits.diskFreeBatch)}`);
    if (m.cpuBusy == null) defer.push('no CPU reading');
    else if (m.cpuBusy > limits.cpuBusy) defer.push(`CPU ${pct(m.cpuBusy)} busy over 15 minutes, above ${pct(limits.cpuBusy)}`);
    if (!m.services) defer.push('declared services or their readings unknown');
    else {
        if (m.services.missing.length) defer.push(`no usable event-loop reading for ${m.services.missing.join(', ')}`);
        if (m.services.down.length) defer.push(`target not up: ${m.services.down.join(', ')}`);
    }
    if (!m.loop) defer.push('no event-loop reading');
    else if (m.loop.seconds > limits.loopP99) defer.push(`${m.loop.service} event-loop p99 ${m.loop.seconds.toFixed(2)} s, above ${limits.loopP99} s`);
    if (m.alerts == null) defer.push('alert state unknown');
    // An empty firing list proves nothing unless the rules that would fill it are installed and evaluating.
    if (!m.rules) defer.push('alert rules unknown');
    else {
        if (m.rules.missing.length) defer.push(`alert rule not installed: ${m.rules.missing.join(', ')}`);
        if (m.rules.unhealthy.length) defer.push(`alert rule not evaluating: ${m.rules.unhealthy.join(', ')}`);
    }
    const firing = [...new Set([...(m.alerts || []), ...((m.rules && m.rules.firing) || [])])].sort();
    for (const a of firing) defer.push(`${a} is firing`);
    for (const a of ((m.rules && m.rules.pending) || []).filter((x) => !firing.includes(x))) defer.push(`${a} is pending (its condition holds now)`);

    // Storage and interactive keep working from what is known: a known low disk or alarm still offloads.
    const diskAlarm = firing.includes('DiskAlmostFull');
    const storage = m.diskFree == null && !diskAlarm
        ? { action: 'unknown', reason: 'no disk reading' }
        : diskAlarm || m.diskFree < limits.diskFreeOffload
            ? { action: 'offload', reason: diskAlarm ? 'DiskAlmostFull is firing' : `disk free ${pct(m.diskFree)} is below ${pct(limits.diskFreeOffload)}` }
            : { action: 'keep', reason: `disk free ${pct(m.diskFree)}` };
    const strained = !!(m.loop && m.loop.seconds > limits.loopP99);
    return {
        batch: { action: defer.length ? 'defer' : 'run', reasons: defer },
        interactive: { action: 'serve', strained, reason: m.loop ? `worst event-loop p99 ${m.loop.seconds.toFixed(2)} s (${m.loop.service})` : 'no event-loop reading' },
        storage,
    };
}

/** One check → { ok, prometheus, measurements, decision, limits }. ok is false only when Prometheus did not answer. */
async function headroom(ctx, { prometheus = null, env = {} } = {}) {
    const prom = String(prometheus || env.OVHOST_PROMETHEUS_URL || DEFAULT_PROMETHEUS).replace(/\/+$/, '');
    const measurements = await measure(ctx, prom);
    return { ok: measurements.answered, prometheus: prom, measurements, decision: decide(measurements), limits: LIMITS };
}

module.exports = { headroom, decide, measure, queryUrl, rulesUrl, ruleState, numberOf, expectedJobs, QUERIES, LIMITS };
