'use strict';
/**
 * Matched timing windows (plan 302). `ovhost perf-window <service>` compares a service's request timing in two
 * windows that do not overlap, and says plainly when the two cannot be compared, instead of printing a number that
 * mixes a restart, two releases or a handful of requests into one percentile.
 *
 *   recent    the last --recent seconds, ending now
 *   baseline  the --baseline seconds before it
 *   --across-restart: recent runs from the end of the last restart in the release log to now, and the baseline
 *             ends where that restart began, so the restart itself is in neither window
 *
 * Each window reads, from Prometheus at the window's end, the shared http_request_duration_seconds histogram
 * (job = the service id, one method, optionally one route template): its request count, p50 and p95, and
 * changes(process_start_time_seconds), the restarts Prometheus saw (a crash or a hand restart counts too). The
 * release log adds the deploys and rollbacks inside the window. A window is clean when it has no restart, no
 * release, and at least --min-samples requests, and its p50 and p95 fall inside the histogram's finite buckets
 * (past the largest one, histogram_quantile answers that bound, not a measurement). Anything that could not be
 * read is unknown, never zero: a Prometheus that does not answer, a missing restart series or an unreadable
 * release log makes the window not comparable. Read-only: it changes nothing on the host.
 */
const releases = require('./releases');
const { DEFAULT_PROMETHEUS } = require('./alerts');

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
// The release records whose restart puts two processes (or two releases) in one window.
const CHANGED = new Set(['deployed', 'rolled-back', 'failed-rolled-back', 'rollback-failed']);
const restartedBy = (r) => r && (r.restarted === true || CHANGED.has(r.result));

const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const iso = (ms) => new Date(ms).toISOString();

function selector({ service, method, route }) {
    return `job="${esc(service)}",method="${esc(method)}"${route ? `,route="${esc(route)}"` : ''}`;
}

/** One instant query at `atMs`: the result vector; throws when unread. */
async function instant(exec, prom, query, atMs) {
    const url = `${prom}/api/v1/query?query=${encodeURIComponent(query)}&time=${(atMs / 1000).toFixed(3)}`;
    const r = await exec.request(url, { timeoutMs: 8000 });
    let doc = null;
    try { doc = r.status === 200 ? JSON.parse(r.body) : null; } catch { doc = null; }
    if (!doc || doc.status !== 'success' || !doc.data || !Array.isArray(doc.data.result)) {
        throw new Error(r.status ? `Prometheus answered ${r.status}` : `Prometheus unreachable (${r.error || 'no answer'})`);
    }
    return doc.data.result;
}

/** The first value of an instant query as a number, null when the answer is empty or NaN; throws when unread. */
async function scalar(exec, prom, query, atMs) {
    const first = (await instant(exec, prom, query, atMs))[0];
    const n = first && Array.isArray(first.value) ? Number(first.value[1]) : NaN;
    return Number.isFinite(n) ? n : null;
}

/**
 * The quantile `p` falls in the +Inf bucket: histogram_quantile then answers the largest finite bound, which is
 * not a measurement (two windows whose p95 is 12 s and 60 s both read "10 s"). Returns that bound in ms, else null.
 */
function aboveTopBucket(rows, p) {
    // Prometheus writes the last bound "+Inf", which Number() reads as NaN.
    const bound = (le) => (/^\+?Inf$/i.test(String(le)) ? Infinity : Number(le));
    const buckets = rows.map((r) => ({ le: bound(r && r.metric ? r.metric.le : NaN), n: Number(r && Array.isArray(r.value) ? r.value[1] : NaN) }))
        .filter((b) => !Number.isNaN(b.le) && Number.isFinite(b.n));
    const inf = buckets.find((b) => b.le === Infinity);
    const finite = buckets.filter((b) => Number.isFinite(b.le)).sort((a, b) => a.le - b.le);
    if (!inf || !finite.length || !(inf.n > 0)) return null;
    const top = finite[finite.length - 1];
    return top.n < p * inf.n ? Math.round(top.le * 10000) / 10 : null;
}

async function readWindow(ctx, prom, sel, job, { startMs, endMs }, records, minSamples, skipId = null) {
    const { exec } = ctx;
    const range = `[${Math.max(1, Math.round((endMs - startMs) / 1000))}s]`;
    const w = { from: iso(startMs), to: iso(endMs), samples: null, p50Ms: null, p95Ms: null, restarts: null, releases: null, clean: false, reasons: [] };
    try {
        const count = await scalar(exec, prom, `sum(increase(http_request_duration_seconds_count{${sel}}${range}))`, endMs);
        w.samples = count == null ? 0 : Math.round(count);
        const q = async (p) => {
            const v = await scalar(exec, prom, `histogram_quantile(${p}, sum by (le) (increase(http_request_duration_seconds_bucket{${sel}}${range})))`, endMs);
            return v == null ? null : Math.round(v * 10000) / 10;
        };
        w.p50Ms = await q(0.5);
        w.p95Ms = await q(0.95);
        const buckets = await instant(exec, prom, `sum by (le) (increase(http_request_duration_seconds_bucket{${sel}}${range}))`, endMs);
        for (const [key, p] of [['p50', 0.5], ['p95', 0.95]]) {
            const top = w[`${key}Ms`] == null ? null : aboveTopBucket(buckets, p);
            if (top == null) continue;
            w[`${key}Ms`] = null;
            w[`${key}AboveMs`] = top;
            w.reasons.push(`${key} above ${top} ms, the histogram's largest bucket: not measured`);
        }
        const restarts = await scalar(exec, prom, `sum(changes(process_start_time_seconds{job="${esc(job)}"}${range}))`, endMs);
        if (restarts == null) w.reasons.push('restarts unknown: Prometheus has no process_start_time_seconds for this service in the window');
        else w.restarts = Math.round(restarts);
    } catch (e) {
        w.reasons.push(`not read: ${e.message}`);
    }
    if (records) {
        w.releases = records.filter((r) => {
            const a = Date.parse(r.startedAt);
            const b = Date.parse(r.finishedAt || r.startedAt);
            return restartedBy(r) && r.id !== skipId && Number.isFinite(a) && b >= startMs && a <= endMs;
        }).map((r) => ({ id: r.id, action: r.action, result: r.result, at: r.startedAt, to: r.to || null }));
    } else w.reasons.push('releases unknown: the release log did not read');
    if (w.restarts > 0) w.reasons.push(`${w.restarts} restart(s) inside the window`);
    if (w.releases && w.releases.length) w.reasons.push(`${w.releases.length} release(s) inside the window`);
    if (w.samples != null && w.samples < minSamples) w.reasons.push(`${w.samples} request(s), fewer than ${minSamples}`);
    if (w.samples >= minSamples && (w.p50Ms == null || w.p95Ms == null) && !w.reasons.length) w.reasons.push('no percentile: the histogram answered nothing');
    w.clean = !w.reasons.length;
    return w;
}

/**
 * The release serving at `ms`: the `to` of the last restart that finished before it (the `from` when it failed
 * back; unknown after a rollback that failed, when neither release came up and the files may be either).
 */
function servingAt(records, ms) {
    let sha = null;
    for (const r of records || []) {
        if (!restartedBy(r) || Date.parse(r.finishedAt || r.startedAt) > ms) continue;
        sha = r.result === 'rollback-failed' ? null : r.result === 'failed-rolled-back' ? r.from || sha : r.to || sha;
    }
    return sha;
}

async function perfWindow(ctx, { service, method = 'GET', route = null, recentSeconds = 3600, baselineSeconds = 86400, minSamples = 200, acrossRestart = false, prometheus = null, env = {} }) {
    const { exec, inv } = ctx;
    if (!METHODS.has(method)) throw new TypeError(`method must be one of ${[...METHODS].join(', ')}`);
    if (route != null && !/^\/[^\s"\\]{0,199}$/.test(route)) throw new TypeError('route must be a route template such as /api/vibes/:id');
    const prom = String(prometheus || env.OVHOST_PROMETHEUS_URL || (inv.prometheus && inv.prometheus.url) || DEFAULT_PROMETHEUS).replace(/\/+$/, '');
    const now = exec.now();
    let records = null;
    try { records = await releases.list(exec, inv, service); } catch { records = null; }
    let recent;
    let baseline;
    let anchor = null;
    if (acrossRestart) {
        const last = records && [...records].reverse().find(restartedBy);
        if (!last) {
            return { ok: false, comparable: false, service, measuredAt: iso(now), error: records ? 'no restart in the release log to measure across' : 'the release log did not read' };
        }
        const startedMs = Date.parse(last.startedAt);
        const endedMs = Date.parse(last.finishedAt || last.startedAt);
        anchor = { id: last.id, action: last.action, result: last.result, startedAt: last.startedAt, finishedAt: last.finishedAt || last.startedAt };
        recent = { startMs: endedMs, endMs: now };
        baseline = { startMs: startedMs - baselineSeconds * 1000, endMs: startedMs };
    } else {
        recent = { startMs: now - recentSeconds * 1000, endMs: now };
        baseline = { startMs: recent.startMs - baselineSeconds * 1000, endMs: recent.startMs };
    }
    const sel = selector({ service, method, route });
    const out = { service, method, route, measuredAt: iso(now), prometheus: prom, minSamples, anchor };
    // The anchor restart touches both windows at their edges; it is the one thing they are measured across.
    out.baseline = await readWindow(ctx, prom, sel, service, baseline, records, minSamples, anchor && anchor.id);
    out.recent = await readWindow(ctx, prom, sel, service, recent, records, minSamples, anchor && anchor.id);
    out.baseline.release = servingAt(records, baseline.startMs);
    out.recent.release = servingAt(records, recent.startMs);
    out.comparable = out.baseline.clean && out.recent.clean;
    out.ok = !out.baseline.reasons.some((r) => r.startsWith('not read')) && !out.recent.reasons.some((r) => r.startsWith('not read'));
    if (out.comparable) {
        out.delta = { p50Ms: Math.round((out.recent.p50Ms - out.baseline.p50Ms) * 10) / 10, p95Ms: Math.round((out.recent.p95Ms - out.baseline.p95Ms) * 10) / 10 };
    }
    return out;
}

/** The text report: each window apart, then the change only when both are clean. */
function format(r) {
    if (r.error) return [`${r.service}: ${r.error}; nothing compared`];
    const what = `${r.service} ${r.method}${r.route ? ` ${r.route}` : ''}`;
    const ms = (v, above) => (above != null ? `>${above} ms` : v == null ? '?' : `${v} ms`);
    const line = (name, w) => `${name.padEnd(9)} ${w.from.slice(0, 16).replace('T', ' ')} to ${w.to.slice(0, 16).replace('T', ' ')} UTC  release ${w.release ? w.release.slice(0, 12) : 'unknown'}  ${w.samples == null ? '?' : w.samples} req  p50 ${ms(w.p50Ms, w.p50AboveMs)}  p95 ${ms(w.p95Ms, w.p95AboveMs)}${w.clean ? '' : `  NOT COMPARABLE: ${w.reasons.join('; ')}`}`;
    const lines = [`${what}, measured ${r.measuredAt}${r.anchor ? ` across ${r.anchor.action} ${r.anchor.id} (${r.anchor.startedAt} to ${r.anchor.finishedAt}, in neither window)` : ''}`];
    lines.push(line('baseline', r.baseline), line('recent', r.recent));
    if (r.comparable) lines.push(`change: p50 ${r.delta.p50Ms >= 0 ? '+' : ''}${r.delta.p50Ms} ms, p95 ${r.delta.p95Ms >= 0 ? '+' : ''}${r.delta.p95Ms} ms`);
    else lines.push('no change is given: a window above is not comparable');
    return lines;
}

module.exports = { perfWindow, format, servingAt };
