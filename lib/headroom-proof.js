'use strict';
/**
 * `ovhost headroom-proof --change <iso>` (plan card 75, OPS-02): the card's dated proof. It reads, from the host's
 * Prometheus, seven days before a change (the day the headroom gate went on, or an approved synthetic load began) and
 * the seven days after it, and pairs them: after-day k with the before-day exactly seven days earlier, so each pair is
 * the same weekday and the same hours. Per day:
 *
 *   cpu        the host CPU busy share (headroom's own cpuBusy reading), mean over the day
 *   loop       the worst service's event-loop p99 (headroom's loopP99 reading), worst over the day
 *   disk       minutes the root disk was below DiskAlmostFull's line (headroom's diskFree under LIMITS.diskFreeBatch),
 *              counted from node_exporter itself, so a missing or broken alert rule cannot read as "no alarm"
 *   jobs       Media's batch queue (media_jobs{status="queued"}), mean and peak waiting jobs
 *
 * Each value is a 5-minute subquery over the day, read with its own count of points. A day is covered only when
 * Prometheus has at least COVERED of its points; a pair is matched only when both of its days are covered. A reading
 * that did not answer, was partial, NaN, or stamped at another moment is unknown, never zero, and a day not over yet
 * is pending. The change is given per reading only over matched pairs, and the proof is complete only when all seven
 * pairs are matched for every reading. Read-only: it changes nothing on the host.
 */
const { QUERIES, LIMITS, numberOf } = require('./headroom');
const { DEFAULT_PROMETHEUS } = require('./alerts');

const DAY_MS = 86400000;
const DAYS = 7; // whole weeks only: a pair seven days apart is the same weekday
const STEP = '5m';
const POINTS = DAY_MS / 300000; // 288 five-minute points in a day
const COVERED = 0.95; // a day with fewer points than this share of POINTS is not covered

const JOBS_QUEUED = 'sum(media_jobs{status="queued"})';
// Each reading: the per-point expression, the day's value from its points, and the summary over matched days.
const READINGS = [
    { key: 'cpu', label: 'CPU busy (mean)', expr: QUERIES.cpuBusy, day: 'avg_over_time', unit: 'share', sum: 'mean' },
    { key: 'loop', label: 'worst event-loop p99 (worst of the day)', expr: `max(${QUERIES.loopP99})`, day: 'max_over_time', unit: 's', sum: 'mean' },
    { key: 'disk', label: `minutes below ${LIMITS.diskFreeBatch * 100}% disk free`, expr: QUERIES.diskFree, day: 'below', unit: 'min', sum: 'total' },
    { key: 'jobsMean', label: 'Media jobs waiting (mean)', expr: JOBS_QUEUED, day: 'avg_over_time', unit: 'jobs', sum: 'mean' },
    { key: 'jobsPeak', label: 'Media jobs waiting (peak)', expr: JOBS_QUEUED, day: 'max_over_time', unit: 'jobs', sum: 'max' },
];

const iso = (ms) => new Date(ms).toISOString();
const queryAt = (prom, q, atMs) => `${prom}/api/v1/query?query=${encodeURIComponent(q)}&time=${(atMs / 1000).toFixed(3)}`;

/** The two queries of one reading over the day ending at its window's end: its value and its count of points. */
function queriesOf(r) {
    const sub = (e) => `(${e})[1d:${STEP}]`;
    const value = r.day === 'below'
        ? `sum_over_time(${sub(`(${r.expr}) < bool ${LIMITS.diskFreeBatch}`)}) * 5`
        : `${r.day}(${sub(r.expr)})`;
    return { value, points: `count_over_time(${sub(r.expr)})` };
}

/** One instant query at atMs → its single usable number, or a reason it is none. Partial answers are no answer. */
async function one(exec, prom, q, atMs) {
    const r = await exec.request(queryAt(prom, q, atMs), { timeoutMs: 8000 });
    let doc = null;
    try { doc = r.status === 200 ? JSON.parse(r.body) : null; } catch { doc = null; }
    if (!doc || doc.status !== 'success' || !doc.data || !Array.isArray(doc.data.result)) {
        return { error: r.status ? `Prometheus answered ${r.status}` : `Prometheus unreachable (${r.error || 'no answer'})` };
    }
    if (Array.isArray(doc.warnings) && doc.warnings.length) return { error: 'Prometheus answered partially' };
    if (!doc.data.result.length) return { value: null };
    if (doc.data.result.length !== 1) return { error: `${doc.data.result.length} series where one was expected` };
    const v = numberOf(doc.data.result[0], atMs);
    return v == null ? { error: 'no usable value at that moment' } : { value: v };
}

/** One day's readings: key -> { value, points } or { value: null, reason }. */
async function readDay(exec, prom, startMs, endMs) {
    const out = {};
    await Promise.all(READINGS.map(async (r) => {
        const q = queriesOf(r);
        const [v, n] = await Promise.all([one(exec, prom, q.value, endMs), one(exec, prom, q.points, endMs)]);
        const points = n.value == null ? 0 : Math.round(n.value);
        if (v.error || n.error) out[r.key] = { value: null, points: null, reason: `not read: ${v.error || n.error}` };
        else if (points < POINTS * COVERED) out[r.key] = { value: null, points, reason: `${points} of ${POINTS} points` };
        else if (v.value == null) out[r.key] = { value: null, points, reason: 'no value' };
        else out[r.key] = { value: v.value, points };
    }));
    return { from: iso(startMs), to: iso(endMs), readings: out };
}

function summarize(kind, xs) {
    if (!xs.length) return null;
    if (kind === 'total') return xs.reduce((a, b) => a + b, 0);
    if (kind === 'max') return Math.max(...xs);
    return xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** The proof: seven pairs, each reading's change over its matched pairs, and whether it is complete. */
async function headroomProof(ctx, { changeMs, prometheus = null, env = {} }) {
    const { exec, inv } = ctx;
    const prom = String(prometheus || env.OVHOST_PROMETHEUS_URL || (inv.prometheus && inv.prometheus.url) || DEFAULT_PROMETHEUS).replace(/\/+$/, '');
    const now = exec.now();
    if (!Number.isFinite(changeMs) || changeMs > now) throw new TypeError('--change must be a past moment, such as 2026-12-20T00:00:00Z');
    const pairs = [];
    for (let k = 0; k < DAYS; k++) {
        const afterStart = changeMs + k * DAY_MS;
        const beforeStart = afterStart - DAYS * DAY_MS;
        const before = await readDay(exec, prom, beforeStart, beforeStart + DAY_MS);
        // An after-day not over yet is pending: read now it would be a partial day beside a whole one.
        const after = afterStart + DAY_MS > now
            ? { from: iso(afterStart), to: iso(afterStart + DAY_MS), pending: true, readings: null }
            : await readDay(exec, prom, afterStart, afterStart + DAY_MS);
        pairs.push({ day: k + 1, before, after });
    }
    const readings = READINGS.map((r) => {
        const matched = pairs.filter((p) => p.after.readings && p.before.readings[r.key].value != null && p.after.readings[r.key].value != null);
        const b = summarize(r.sum, matched.map((p) => p.before.readings[r.key].value));
        const a = summarize(r.sum, matched.map((p) => p.after.readings[r.key].value));
        return { key: r.key, label: r.label, unit: r.unit, summary: r.sum, matched: matched.length, before: b, after: a, change: b == null ? null : a - b };
    });
    const complete = readings.every((r) => r.matched === DAYS);
    return { change: iso(changeMs), measuredAt: iso(now), prometheus: prom, days: DAYS, pointsPerDay: POINTS, covered: COVERED, complete, readings, pairs };
}

function show(unit, v) {
    if (v == null) return '?';
    if (unit === 'share') return `${(v * 100).toFixed(1)}%`;
    if (unit === 's') return `${v.toFixed(3)} s`;
    return String(Math.round(v * 10) / 10);
}

/** The text report: each reading's before, after and change over its matched pairs, then what is missing. */
function format(r) {
    const d = (s) => s.slice(0, 16).replace('T', ' ');
    const lines = [`headroom proof around ${d(r.change)} UTC, ${r.days} matched days each side, measured ${r.measuredAt}`];
    for (const x of r.readings) {
        const ch = x.change == null ? '' : x.unit === 'share' ? `  change ${x.change >= 0 ? '+' : ''}${(x.change * 100).toFixed(1)} pts` : `  change ${x.change >= 0 ? '+' : ''}${show(x.unit, x.change)}`;
        lines.push(`${x.label}: before ${show(x.unit, x.before)}  after ${show(x.unit, x.after)}${ch}  (${x.matched} of ${r.days} days matched)`);
    }
    for (const p of r.pairs) {
        const why = [];
        if (p.after.pending) why.push(`after-day not over until ${d(p.after.to)} UTC`);
        for (const x of READINGS) {
            const b = p.before.readings[x.key];
            const a = p.after.readings && p.after.readings[x.key];
            if (b.value == null) why.push(`${x.key} before: ${b.reason}`);
            if (a && a.value == null) why.push(`${x.key} after: ${a.reason}`);
        }
        if (why.length) lines.push(`  day ${p.day} (${d(p.before.from)} and ${d(p.after.from)}): ${why.join('; ')}`);
    }
    lines.push(r.complete ? 'complete: every reading has all seven days matched' : 'NOT COMPLETE: a reading above lacks matched days, so this is no proof yet');
    return lines;
}

module.exports = { headroomProof, format, queriesOf, queryAt, READINGS, POINTS };
