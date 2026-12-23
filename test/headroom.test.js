'use strict';
/**
 * `ovhost headroom` (lib/headroom.js, plan card 75 OPS-02): Prometheus's readings decide whether batch work may run on
 * this host and whether finished media should be offloaded. A reading that is missing defers batch work, a disk alarm
 * offloads even when the CPU is busy, interactive work is never moved, and nothing is written.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { decide, queryUrl, rulesUrl, QUERIES } = require('../lib/headroom');

const PROM = 'http://127.0.0.1:9090';
const JOBS = ['events', 'live', 'media', 'tools']; // the scenario inventory's services with a port
const vec = (rows, extra = {}) => ({ status: 200, body: { status: 'success', data: { resultType: 'vector', result: rows }, ...extra } });
const NOW_S = scenario().exec.now() / 1000; // an instant query's samples carry its evaluation time: now
const one = (v, metric = {}, at = NOW_S) => ({ metric, value: [at, v] });
const num = (v) => (typeof v === 'number' ? String(v) : v); // a sample is a string in Prometheus; tests may pass null/''/'NaN'

const goodRule = (name, over = {}) => ({ name, type: 'alerting', health: 'ok', state: 'inactive', lastError: '', lastEvaluation: null, ...over });

/**
 * A host whose Prometheus answers each call. disk/cpu: a number, null (empty vector), a raw sample, or 'down'.
 * loop: [[job, sample]...]. up: [[job, 0|1]...]. rules: an array of rule objects, or 'down'. warn: query -> warnings.
 */
function withPrometheus({ stamp = NOW_S, disk = 0.30, cpu = 0.40, loop = JOBS.map((j, i) => [j, [0.05, 0.12, 0.03, 0.04][i]]), alerts = [], up = null, rules = null, warn = {}, diskRows = null, interval = 60 } = {}) {
    const host = scenario();
    const one = (v, metric = {}) => ({ metric, value: [stamp, v] });
    const iso = new Date(host.exec.now() - 30000).toISOString();
    const set = (q, rows) => host.http.set(queryUrl(PROM, q), () => (rows === 'down' ? { status: 503, body: 'down' } : vec(rows, warn[q] ? { warnings: warn[q] } : {})));
    set(QUERIES.diskFree, disk === 'down' ? 'down' : diskRows || (disk === null ? [] : [one(num(disk))]));
    set(QUERIES.cpuBusy, cpu === 'down' ? 'down' : cpu === undefined || cpu === null ? [] : [one(num(cpu))]);
    set(QUERIES.loopP99, loop === 'down' ? 'down' : loop.map(([job, v]) => one(num(v), { job, stat: 'p99' })));
    set(QUERIES.alerts, alerts === 'down' ? 'down' : alerts.map((a) => one('1', { alertname: a, alertstate: 'firing' })));
    set(QUERIES.up, up === 'down' ? 'down' : (up || ['node', ...JOBS].map((j) => [j, 1])).map(([job, v]) => one(String(v), { job })));
    const ruleList = rules || [goodRule('DiskAlmostFull'), goodRule('MemoryLow')];
    host.http.set(rulesUrl(PROM), () => (rules === 'down' ? { status: 503, body: 'down' } : { status: 200, body: { status: 'success', data: { groups: [{ name: 'openvibe', interval, lastEvaluation: iso, rules: ruleList.map((r) => ({ ...r, lastEvaluation: r.lastEvaluation === null ? iso : r.lastEvaluation })) }] } } }));
    return host;
}

const run = async (host) => { const { code, out } = await host.cli('headroom', '--json'); return { code, r: JSON.parse(out) }; };
const snapshot = (host) => JSON.stringify([...host.files].map(([p, f]) => [p, f.content]));
const goodReadings = () => ({ diskFree: 0.5, cpuBusy: 0.1, loop: { service: 'live', seconds: 0.05 }, services: { expected: ['live'], missing: [], down: [] }, alerts: [], rules: { missing: [], unhealthy: [], firing: [] } });

runTests([
    test('every reading inside its limit: batch runs (exit 0), storage keeps, interactive serves', async () => {
        const host = withPrometheus();
        const before = snapshot(host);
        const calls = host.calls.length;
        const { code, out } = await host.cli('headroom');
        assert.strictEqual(code, 0, out);
        assert.match(out, /^batch: RUN/m);
        assert.match(out, /^interactive: serve; worst event-loop p99 0\.12 s \(live\)$/m);
        assert.match(out, /^storage: keep; disk free 30\.0%$/m);
        assert.strictEqual(snapshot(host), before, 'headroom writes no file');
        const made = host.calls.slice(calls).filter((c) => c.cmd === 'curl');
        assert.ok(made.length === 6 && made.every((c) => c.args[1] === 'GET'), 'five Prometheus queries and the rules read, nothing else');
    }),
    test('a real zero (idle CPU, a flat event loop) is a reading, not a missing one', async () => {
        const { code, r } = await run(withPrometheus({ cpu: 0, loop: JOBS.map((j) => [j, 0]) }));
        assert.strictEqual(code, 0);
        assert.strictEqual(r.measurements.cpuBusy, 0);
        assert.strictEqual(r.decision.batch.action, 'run');
    }),
    test('a busy CPU and a slow event loop defer batch work and name both (exit 1)', async () => {
        const host = withPrometheus({ cpu: 0.93, loop: [['events', 0.04], ['live', 0.04], ['media', 0.02], ['tools', 1.8]] });
        const { code, r } = await run(host);
        assert.strictEqual(code, 1);
        assert.strictEqual(r.decision.batch.action, 'defer');
        assert.deepStrictEqual(r.decision.batch.reasons, ['CPU 93.0% busy over 15 minutes, above 80.0%', 'tools event-loop p99 1.80 s, above 0.25 s']);
        assert.deepStrictEqual(r.decision.interactive, { action: 'serve', strained: true, reason: 'worst event-loop p99 1.80 s (tools)' });
        assert.strictEqual(r.decision.storage.action, 'keep', 'disk is fine, nothing to offload');
    }),
    test('low disk: offload finished media first even under CPU pressure, and no new batch work', () => {
        const low = decide({ ...goodReadings(), diskFree: 0.12, cpuBusy: 0.95, alerts: ['DiskAlmostFull'] });
        assert.deepStrictEqual(low.storage, { action: 'offload', reason: 'DiskAlmostFull is firing' });
        assert.strictEqual(low.batch.action, 'defer');
        assert.ok(low.batch.reasons.includes('disk free 12.0% is below 15.0%'));
        assert.ok(low.batch.reasons.includes('DiskAlmostFull is firing'));
        const early = decide({ ...goodReadings(), diskFree: 0.18, cpuBusy: 0.30 });
        assert.deepStrictEqual(early.storage, { action: 'offload', reason: 'disk free 18.0% is below 20.0%' });
        assert.strictEqual(early.batch.action, 'run', 'above the alarm line batch work may still run while media offloads');
    }),
    test('a missing reading is never headroom: batch defers and storage says unknown', async () => {
        const { code, r } = await run(withPrometheus({ disk: null, loop: [] }));
        assert.strictEqual(code, 1);
        assert.ok(r.decision.batch.reasons.includes('no disk reading'));
        assert.ok(r.decision.batch.reasons.includes('no event-loop reading'));
        assert.deepStrictEqual(r.decision.storage, { action: 'unknown', reason: 'no disk reading' });
        assert.deepStrictEqual(decide({ ...goodReadings(), alerts: null }).batch, { action: 'defer', reasons: ['alert state unknown'] });
    }),
    test('Prometheus down: exit 2, batch deferred, said in words', async () => {
        const host = withPrometheus({ disk: 'down', cpu: 'down', loop: 'down', alerts: 'down', up: 'down', rules: 'down' });
        const { code, out } = await host.cli('headroom');
        assert.strictEqual(code, 2);
        assert.match(out, /Prometheus did not answer at http:\/\/127\.0\.0\.1:9090/);
        assert.match(out, /^batch: DEFER/m);
    }),

    // Point 1: usable, fresh values for every declared target.
    test('a declared service absent from the event-loop vector defers batch work and is named', async () => {
        const { code, r } = await run(withPrometheus({ loop: [['live', 0.05], ['media', 0.02], ['tools', 0.03]] }));
        assert.strictEqual(code, 1);
        assert.deepStrictEqual(r.decision.batch.reasons, ['no usable event-loop reading for events']);
    }),
    test('a NaN or empty event-loop value for a declared service defers; the others do not hide it', async () => {
        for (const bad of ['NaN', '', null, '+Inf']) {
            const { code, r } = await run(withPrometheus({ loop: [['events', 0.04], ['live', bad], ['media', 0.02], ['tools', 0.03]] }));
            assert.strictEqual(code, 1, `sample ${JSON.stringify(bad)}`);
            assert.deepStrictEqual(r.decision.batch.reasons, ['no usable event-loop reading for live'], `sample ${JSON.stringify(bad)}`);
        }
    }),
    test('a null, empty or NaN CPU sample is no CPU reading (null is not a zero)', async () => {
        for (const bad of [null, '', 'NaN']) {
            const { code, r } = await run(withPrometheus({ cpu: bad }));
            assert.strictEqual(code, 1, `sample ${JSON.stringify(bad)}`);
            assert.strictEqual(r.measurements.cpuBusy, null);
            assert.deepStrictEqual(r.decision.batch.reasons, ['no CPU reading']);
        }
    }),
    test('a partial vector (Prometheus warnings) is not a reading', async () => {
        const { code, r } = await run(withPrometheus({ warn: { [QUERIES.loopP99]: ['partial results: a store did not answer'] } }));
        assert.strictEqual(code, 1);
        assert.ok(r.decision.batch.reasons.includes('declared services or their readings unknown'));
        assert.ok(r.decision.batch.reasons.includes('no event-loop reading'));
        const cpu = await run(withPrometheus({ warn: { [QUERIES.cpuBusy]: ['partial'] } }));
        assert.deepStrictEqual(cpu.r.decision.batch.reasons, ['no CPU reading']);
    }),
    test('a target that stopped answering defers even while its old samples are still in the 15-minute window', async () => {
        const { code, r } = await run(withPrometheus({ up: [['node', 1], ['events', 1], ['live', 0], ['media', 1], ['tools', 1]] }));
        assert.strictEqual(code, 1);
        assert.deepStrictEqual(r.decision.batch.reasons, ['target not up: live']);
        const node = await run(withPrometheus({ up: [['events', 1], ['live', 1], ['media', 1], ['tools', 1]] }));
        assert.deepStrictEqual(node.r.decision.batch.reasons, ['target not up: node']);
    }),
    test('more than one disk series is not a disk reading (cardinality)', async () => {
        const { r } = await run(withPrometheus({ diskRows: [one('0.5'), one('0.9')] }));
        assert.strictEqual(r.measurements.diskFree, null);
        assert.ok(r.decision.batch.reasons.includes('no disk reading'));
    }),
    test('an inventory that cannot be read leaves the declared services unknown: defer', async () => {
        const host = withPrometheus();
        const ctx = host.ctx();
        ctx.exec = Object.create(ctx.exec, { readFile: { value: async () => { throw new Error('EACCES'); } } });
        const r = await require('../lib/headroom').headroom(ctx, {});
        assert.strictEqual(r.decision.batch.action, 'defer');
        assert.deepStrictEqual(r.decision.batch.reasons, ['declared services or their readings unknown', 'no event-loop reading']);
    }),

    // Point 2: an empty firing vector proves nothing unless the rules are installed and evaluating.
    test('an empty alert vector with a required rule not installed defers; low disk still offloads and interactive still serves', async () => {
        const host = withPrometheus({ disk: 0.12, rules: [goodRule('MemoryLow')] });
        const { code, r } = await run(host);
        assert.strictEqual(code, 1);
        assert.ok(r.decision.batch.reasons.includes('alert rule not installed: DiskAlmostFull'));
        assert.deepStrictEqual(r.decision.storage, { action: 'offload', reason: 'disk free 12.0% is below 20.0%' });
        assert.strictEqual(r.decision.interactive.action, 'serve');
    }),
    test('a rule that errors or has not been evaluated lately defers', async () => {
        const err = await run(withPrometheus({ rules: [goodRule('DiskAlmostFull', { health: 'err', lastError: 'boom' }), goodRule('MemoryLow')] }));
        assert.deepStrictEqual(err.r.decision.batch.reasons, ['alert rule not evaluating: DiskAlmostFull (health err)']);
        const stale = await run(withPrometheus({ rules: [goodRule('DiskAlmostFull'), goodRule('MemoryLow', { lastEvaluation: '2020-01-01T00:00:00Z' })] }));
        assert.deepStrictEqual(stale.r.decision.batch.reasons, ['alert rule not evaluating: MemoryLow (not evaluated recently)']);
        const never = await run(withPrometheus({ rules: [goodRule('DiskAlmostFull', { lastEvaluation: '0001-01-01T00:00:00Z' }), goodRule('MemoryLow')] }));
        assert.deepStrictEqual(never.r.decision.batch.reasons, ['alert rule not evaluating: DiskAlmostFull (not evaluated recently)']);
    }),
    test('the rules endpoint not answering defers: alert rules unknown', async () => {
        const { code, r } = await run(withPrometheus({ rules: 'down' }));
        assert.strictEqual(code, 1);
        assert.deepStrictEqual(r.decision.batch.reasons, ['alert rules unknown']);
    }),
    test('a rule the rules API says is firing counts even when the ALERTS vector is empty, and offloads', async () => {
        const { code, r } = await run(withPrometheus({ rules: [goodRule('DiskAlmostFull', { state: 'firing' }), goodRule('MemoryLow')] }));
        assert.strictEqual(code, 1);
        assert.deepStrictEqual(r.decision.batch.reasons, ['DiskAlmostFull is firing']);
        assert.deepStrictEqual(r.decision.storage, { action: 'offload', reason: 'DiskAlmostFull is firing' });
    }),
    // Evidence freshness: an answer that describes another moment, a rule whose condition holds now, a job reported twice.
    test('samples stamped more than two minutes from now are no readings: batch defers', async () => {
        for (const off of [-3600, -86400, 600]) {
            const { code, r } = await run(withPrometheus({ stamp: NOW_S + off }));
            assert.strictEqual(code, 1, `offset ${off} s`);
            assert.strictEqual(r.decision.batch.action, 'defer');
            assert.strictEqual(r.measurements.diskFree, null);
            assert.strictEqual(r.measurements.cpuBusy, null);
            assert.ok(r.decision.batch.reasons.includes('no usable event-loop reading for events, live, media, tools'), JSON.stringify(r.decision.batch.reasons));
            assert.deepStrictEqual(r.decision.storage, { action: 'unknown', reason: 'no disk reading' });
        }
        const near = await run(withPrometheus({ stamp: NOW_S - 90 }));
        assert.strictEqual(near.code, 0, 'a sample 90 s old is still current');
    }),
    test('a required rule that is pending (its condition holds now) defers batch work', async () => {
        const { code, r } = await run(withPrometheus({ rules: [goodRule('DiskAlmostFull'), goodRule('MemoryLow', { state: 'pending' })] }));
        assert.strictEqual(code, 1);
        assert.deepStrictEqual(r.decision.batch.reasons, ['MemoryLow is pending (its condition holds now)']);
        assert.strictEqual(r.decision.storage.action, 'keep', 'a pending memory rule moves no media');
        assert.strictEqual(r.decision.interactive.action, 'serve');
    }),
    test('a job reported twice is no reading: one row cannot hide a slow loop or a down target', async () => {
        const loop = await run(withPrometheus({ loop: [['events', 0.04], ['live', 2.0], ['live', 0.01], ['media', 0.02], ['tools', 0.03]] }));
        assert.strictEqual(loop.code, 1);
        assert.deepStrictEqual(loop.r.decision.batch.reasons, ['no usable event-loop reading for live']);
        const up = await run(withPrometheus({ up: [['node', 1], ['events', 1], ['live', 0], ['live', 1], ['media', 1], ['tools', 1]] }));
        assert.strictEqual(up.code, 1);
        assert.deepStrictEqual(up.r.decision.batch.reasons, ['target not up: live']);
    }),
    test('a malformed sample (hex, binary, octal, padded) is no reading; a real zero still is', async () => {
        for (const bad of ['0x1', '0b1', '0o1', ' 0.1 ', '1\n']) {
            const { code, r } = await run(withPrometheus({ cpu: bad }));
            assert.strictEqual(code, 1, `sample ${JSON.stringify(bad)}`);
            assert.strictEqual(r.measurements.cpuBusy, null, `sample ${JSON.stringify(bad)}`);
            assert.deepStrictEqual(r.decision.batch.reasons, ['no CPU reading'], `sample ${JSON.stringify(bad)}`);
        }
        const up = await run(withPrometheus({ up: [['node', 1], ['events', 1], ['live', '0x1'], ['media', 1], ['tools', 1]] }));
        assert.strictEqual(up.code, 1);
        assert.deepStrictEqual(up.r.decision.batch.reasons, ['target not up: live'], 'an up of "0x1" is not 1');
        for (const ok of ['0', '0.0', '-0', '1e-3', '.5']) {
            const { code, r } = await run(withPrometheus({ cpu: ok }));
            assert.strictEqual(code, 0, `sample ${ok}`);
            assert.ok(r.measurements.cpuBusy === Number(ok), `sample ${ok} read as ${r.measurements.cpuBusy}`);
        }
    }),
    test('a required rule whose state is missing or not one Prometheus defines is not known to be quiet: defer', async () => {
        for (const state of [undefined, '', 'unknown', 'Firing']) {
            const { code, r } = await run(withPrometheus({ rules: [goodRule('DiskAlmostFull', { state }), goodRule('MemoryLow')] }));
            assert.strictEqual(code, 1, `state ${JSON.stringify(state)}`);
            assert.deepStrictEqual(r.decision.batch.reasons, ['alert rule not evaluating: DiskAlmostFull (state unknown)'], `state ${JSON.stringify(state)}`);
        }
    }),
    test('a rule evaluated more than three minutes ago is not evaluating, whatever interval its group reports', async () => {
        const hourAgo = new Date(scenario().exec.now() - 3600000).toISOString();
        for (const interval of [3600, 1e9]) {
            const { code, r } = await run(withPrometheus({ interval, rules: [goodRule('DiskAlmostFull'), goodRule('MemoryLow', { lastEvaluation: hourAgo })] }));
            assert.strictEqual(code, 1, `interval ${interval}`);
            assert.deepStrictEqual(r.decision.batch.reasons, ['alert rule not evaluating: MemoryLow (not evaluated recently)'], `interval ${interval}`);
        }
        const recent = await run(withPrometheus({ interval: 3600 }));
        assert.strictEqual(recent.code, 0, 'a rule evaluated 30 s ago is current');
    }),
    test('decide: unverified rules or services are never headroom', () => {
        assert.deepStrictEqual(decide({ ...goodReadings(), rules: null }).batch, { action: 'defer', reasons: ['alert rules unknown'] });
        assert.deepStrictEqual(decide({ ...goodReadings(), services: null }).batch, { action: 'defer', reasons: ['declared services or their readings unknown'] });
        assert.strictEqual(decide(goodReadings()).batch.action, 'run');
    }),
]);
