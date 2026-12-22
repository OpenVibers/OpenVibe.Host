'use strict';
/**
 * `ovhost headroom` (plan card 75, OPS-02): today's measurements decide whether queueable work may run on this host,
 * not a nominal budget. It reads the host's Prometheus (instant queries, nothing is written) and answers three lanes:
 *
 *   interactive  always "serve": request-serving work is never moved by this; "strained" names the slowest event loop.
 *   batch        "run" only when every reading is present and inside its limit and no disk/memory alert fires;
 *                otherwise "defer" with each reason. A reading Prometheus does not have is never counted as headroom.
 *   storage      "offload" (finished media to the object tiers first) when the root disk is below the offload line or
 *                DiskAlmostFull fires, even when the CPU is busy: freeing the disk keeps archives playable.
 *
 * It decides and reports only: it starts, stops and moves nothing. Exit code: 0 batch may run, 1 defer, 2 Prometheus
 * did not answer (also defer), so a batch wrapper can gate itself with `ovhost headroom && …`.
 */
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
};

const queryUrl = (prom, q) => `${prom}/api/v1/query?query=${encodeURIComponent(q)}`;
const pct = (x) => `${(x * 100).toFixed(1)}%`;

/** One instant query → the result vector, or null when Prometheus did not answer it. */
async function query(exec, prom, q) {
    const r = await exec.request(queryUrl(prom, q), { timeoutMs: 5000 });
    if (r.status !== 200) return null;
    try {
        const j = JSON.parse(r.body);
        return j && j.status === 'success' && j.data && Array.isArray(j.data.result) ? j.data.result : null;
    } catch { return null; }
}

const numberOf = (row) => { const v = Number(row && row.value && row.value[1]); return Number.isFinite(v) ? v : null; };

/** The readings: each null when Prometheus has none. */
async function measure(exec, prom) {
    const [disk, cpu, loop, alerts] = await Promise.all(Object.values(QUERIES).map((q) => query(exec, prom, q)));
    let worst = null;
    for (const row of loop || []) {
        const v = numberOf(row);
        if (v != null && (!worst || v > worst.seconds)) worst = { service: String((row.metric && row.metric.job) || '?'), seconds: v };
    }
    return {
        answered: [disk, cpu, loop, alerts].some((x) => x !== null),
        diskFree: disk && disk.length ? numberOf(disk[0]) : null,
        cpuBusy: cpu && cpu.length ? numberOf(cpu[0]) : null,
        loop: worst,
        alerts: alerts ? [...new Set(alerts.map((a) => String((a.metric && a.metric.alertname) || '')).filter(Boolean))].sort() : null,
    };
}

/** Readings → the three lanes, each with its reasons. Pure, so the rules are tested without a Prometheus. */
function decide(m, limits = LIMITS) {
    const defer = [];
    if (m.diskFree == null) defer.push('no disk reading');
    else if (m.diskFree < limits.diskFreeBatch) defer.push(`disk free ${pct(m.diskFree)} is below ${pct(limits.diskFreeBatch)}`);
    if (m.cpuBusy == null) defer.push('no CPU reading');
    else if (m.cpuBusy > limits.cpuBusy) defer.push(`CPU ${pct(m.cpuBusy)} busy over 15 minutes, above ${pct(limits.cpuBusy)}`);
    if (!m.loop) defer.push('no event-loop reading');
    else if (m.loop.seconds > limits.loopP99) defer.push(`${m.loop.service} event-loop p99 ${m.loop.seconds.toFixed(2)} s, above ${limits.loopP99} s`);
    if (m.alerts == null) defer.push('alert state unknown');
    else for (const a of m.alerts) defer.push(`${a} is firing`);

    const diskAlarm = (m.alerts || []).includes('DiskAlmostFull');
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
    const measurements = await measure(ctx.exec, prom);
    return { ok: measurements.answered, prometheus: prom, measurements, decision: decide(measurements), limits: LIMITS };
}

module.exports = { headroom, decide, measure, queryUrl, QUERIES, LIMITS };
