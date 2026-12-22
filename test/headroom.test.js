'use strict';
/**
 * `ovhost headroom` (lib/headroom.js, plan card 75 OPS-02): Prometheus's readings decide whether batch work may run on
 * this host and whether finished media should be offloaded. A reading that is missing defers batch work, a disk alarm
 * offloads even when the CPU is busy, interactive work is never moved, and nothing is written.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { decide, queryUrl, QUERIES } = require('../lib/headroom');

const PROM = 'http://127.0.0.1:9090';
const vec = (rows) => ({ status: 200, body: { status: 'success', data: { resultType: 'vector', result: rows } } });
const one = (v, metric = {}) => ({ metric, value: [1766400000, String(v)] });

/** A host whose Prometheus answers each query; a reading given as undefined is an empty vector, 'down' is no answer. */
function withPrometheus({ disk = 0.30, cpu = 0.40, loop = [['live', 0.05], ['report', 0.12]], alerts = [] } = {}) {
    const host = scenario();
    const set = (q, rows) => host.http.set(queryUrl(PROM, q), () => (rows === 'down' ? { status: 503, body: 'down' } : vec(rows)));
    set(QUERIES.diskFree, disk === 'down' ? 'down' : disk == null ? [] : [one(disk)]);
    set(QUERIES.cpuBusy, cpu === 'down' ? 'down' : cpu == null ? [] : [one(cpu)]);
    set(QUERIES.loopP99, loop === 'down' ? 'down' : loop.map(([job, s]) => one(s, { job, stat: 'p99' })));
    set(QUERIES.alerts, alerts === 'down' ? 'down' : alerts.map((a) => one(1, { alertname: a, alertstate: 'firing' })));
    return host;
}

const snapshot = (host) => JSON.stringify([...host.files].map(([p, f]) => [p, f.content]));

runTests([
    test('every reading inside its limit: batch runs (exit 0), storage keeps, interactive serves', async () => {
        const host = withPrometheus();
        const before = snapshot(host);
        const calls = host.calls.length;
        const { code, out } = await host.cli('headroom');
        assert.strictEqual(code, 0, out);
        assert.match(out, /^batch: RUN/m);
        assert.match(out, /^interactive: serve; worst event-loop p99 0\.12 s \(report\)$/m);
        assert.match(out, /^storage: keep; disk free 30\.0%$/m);
        assert.strictEqual(snapshot(host), before, 'headroom writes no file');
        const made = host.calls.slice(calls);
        assert.ok(made.length === 4 && made.every((c) => c.cmd === 'curl' && c.args[1] === 'GET'), 'four Prometheus reads and nothing else');
    }),
    test('a busy CPU and a slow event loop defer batch work and name both (exit 1)', async () => {
        const host = withPrometheus({ cpu: 0.93, loop: [['live', 0.04], ['design', 1.8]] });
        const { code, out } = await host.cli('headroom', '--json');
        assert.strictEqual(code, 1);
        const r = JSON.parse(out);
        assert.strictEqual(r.decision.batch.action, 'defer');
        assert.deepStrictEqual(r.decision.batch.reasons, ['CPU 93.0% busy over 15 minutes, above 80.0%', 'design event-loop p99 1.80 s, above 0.25 s']);
        assert.deepStrictEqual(r.decision.interactive, { action: 'serve', strained: true, reason: 'worst event-loop p99 1.80 s (design)' });
        assert.strictEqual(r.decision.storage.action, 'keep', 'disk is fine, nothing to offload');
    }),
    test('low disk: offload finished media first even under CPU pressure, and no new batch work', () => {
        const low = decide({ diskFree: 0.12, cpuBusy: 0.95, loop: { service: 'live', seconds: 0.05 }, alerts: ['DiskAlmostFull'] });
        assert.deepStrictEqual(low.storage, { action: 'offload', reason: 'DiskAlmostFull is firing' });
        assert.strictEqual(low.batch.action, 'defer');
        assert.ok(low.batch.reasons.includes('disk free 12.0% is below 15.0%'));
        assert.ok(low.batch.reasons.includes('DiskAlmostFull is firing'));
        const early = decide({ diskFree: 0.18, cpuBusy: 0.30, loop: { service: 'live', seconds: 0.05 }, alerts: [] });
        assert.deepStrictEqual(early.storage, { action: 'offload', reason: 'disk free 18.0% is below 20.0%' });
        assert.strictEqual(early.batch.action, 'run', 'above the alarm line batch work may still run while media offloads');
    }),
    test('a missing reading is never headroom: batch defers and storage says unknown', async () => {
        const host = withPrometheus({ disk: null, loop: [] });
        const { code, out } = await host.cli('headroom', '--json');
        assert.strictEqual(code, 1);
        const r = JSON.parse(out);
        assert.deepStrictEqual(r.decision.batch.reasons, ['no disk reading', 'no event-loop reading']);
        assert.deepStrictEqual(r.decision.storage, { action: 'unknown', reason: 'no disk reading' });
        const noAlerts = decide({ diskFree: 0.5, cpuBusy: 0.1, loop: { service: 'live', seconds: 0.01 }, alerts: null });
        assert.deepStrictEqual(noAlerts.batch, { action: 'defer', reasons: ['alert state unknown'] });
    }),
    test('Prometheus down: exit 2, batch deferred, said in words', async () => {
        const host = withPrometheus({ disk: 'down', cpu: 'down', loop: 'down', alerts: 'down' });
        const { code, out } = await host.cli('headroom');
        assert.strictEqual(code, 2);
        assert.match(out, /Prometheus did not answer at http:\/\/127\.0\.0\.1:9090/);
        assert.match(out, /^batch: DEFER/m);
    }),
]);
