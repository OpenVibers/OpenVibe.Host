'use strict';
/**
 * `ovhost errors` (lib/error-groups.js, plan 359): each service's journal error lines grouped by shape, with ids,
 * emails, addresses, numbers and secrets folded; a shape seen in every one of the last hours is one stuck loop per
 * service and shape (Bench's outbox retried for days without a grant, 2026-11-02), never one per line.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { shape, unitsOf, cause, isError } = require('../lib/error-groups');

const HOUR = 3600 * 1000;
const PROM_FILE = '/var/lib/prometheus/node-exporter/openvibe_error_groups.prom';

function entry(host, hoursAgo, message, { priority = 6, unit = 'openvibe-live.service', minutes = 30 } = {}) {
    const at = host.exec.now() - hoursAgo * HOUR - minutes * 60 * 1000;
    return JSON.stringify({ __REALTIME_TIMESTAMP: String(at * 1000), MESSAGE: message, PRIORITY: String(priority), _SYSTEMD_UNIT: unit });
}

/** A Bench-like loop: three deliveries an hour for `hours` hours, each with its own event id, all refused. */
function loop(host, hours, skip = -1) {
    const out = [];
    for (let h = 0; h < hours; h += 1) {
        if (h === skip) continue;
        for (let i = 0; i < 3; i += 1) out.push(entry(host, h, `outbox: deliver evt_${h}${i}a7b6c5d4 to http://127.0.0.1:4300/v1/publish?attempt=${h * 3 + i} failed: 403 missing grant events.publish`, { minutes: 10 + i * 15 }));
    }
    return out;
}

function journal(host, lines) {
    host.journalctl = (args) => (args.includes('openvibe-live.service') ? { stdout: `${lines.join('\n')}\n` } : { stdout: '' });
}

runTests([
    test('one case is one shape: ids, emails, addresses, numbers, times and secrets are folded', () => {
        const a = shape('2026-12-22T03:18:00.123Z deliver evt_9f8a7b6c to user ana@example.com from 10.0.0.7:5544 failed after 1250ms (token=not-a-real-one) /api/streams/4411?x=1 id 3f2b1c9e-1d2a-4b5c-8d9e-0f1a2b3c4d5e');
        const b = shape('2026-12-22T04:01:59Z deliver evt_00aa11bb to user bo@example.org from 192.168.1.20:80 failed after 3ms (token=also-not-real) /api/streams/7?y=2 id 00000000-1111-2222-3333-444444444444');
        assert.strictEqual(a, b);
        for (const raw of ['ana@example.com', '10.0.0.7', 'not-a-real-one', 'evt_9f8a7b6c', '4411', '3f2b1c9e']) assert.ok(!a.includes(raw), `${raw} is folded out of "${a}"`);
        assert.match(a, /\(token=<secret>\) \/api\/streams\/<n>\?… id <id>$/);
        assert.strictEqual(shape('{"level":50,"msg":"publish failed","err":{"message":"Events source bench.outbox not found"}}'), 'publish failed: Events source bench.outbox not found');
        assert.strictEqual(shape('missing_source for bench'), 'missing_source for bench', 'a plain word with an underscore stays');
        assert.ok(shape('x'.repeat(500)).length <= 200, 'shapes are bounded');
        assert.ok(isError('6', '{"level":50,"msg":"publish rejected"}') && isError('6', '{"level":"error","msg":"x"}') && !isError('6', '{"level":30,"msg":"ok"}'), 'a JSON logger\'s error level counts');
        assert.strictEqual(cause('deliver failed: 403 missing grant events.publish'), 'grant');
        assert.strictEqual(cause('Events source bench.outbox not found'), 'source');
        assert.strictEqual(cause('database connection reset'), 'other');
    }),

    test('worker templates are read as every instance, auxiliary units too', () => {
        assert.deepStrictEqual(unitsOf({ units: ['x.service'], workerUnits: ['x-worker@.service'], auxiliaryUnits: [{ unit: 'x-helper.service' }] }), ['x.service', 'x-worker@*.service', 'x-helper.service']);
    }),

    test('a worker failing the same way every hour is one stuck loop with its cause, not one per line', async () => {
        const host = scenario();
        journal(host, [
            ...loop(host, 8),
            entry(host, 1, 'GET /api/clips/991 500 12ms'),
            entry(host, 3, 'GET /api/clips/17 500 4ms'),
            entry(host, 2, 'listening on 4910'),
            entry(host, 2, 'viewer joined stream 42'),
            entry(host, 4, 'pool: connection terminated unexpectedly', { priority: 3 }),
        ]);
        const r = await host.cli('errors', 'live');
        assert.strictEqual(r.code, 1, r.out);
        assert.deepStrictEqual(host.journalctlCalls[0], {
            args: ['-u', 'openvibe-live.service', '--since', '-24h', '-n', '50000', '--no-pager', '-o', 'json', '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT'],
            as: null,
            privileged: true,
        });
        assert.match(r.out, /^live: 27 error line\(s\) in 3 group\(s\), last 24 h$/m);
        assert.match(r.out, /^ +24x {2}STUCK grant +outbox: deliver <id> to http:\/\/<ip>\/v1\/publish\?… failed: 403 missing grant events\.publish$/m);
        assert.match(r.out, /^ +2x {2}2\/6 h +GET \/api\/clips\/<n> 500 <n>ms$/m);
        assert.match(r.out, /^1 stuck loop\(s\): the same error every hour for 6 h$/m);
        assert.ok(!/listening|viewer joined/.test(r.out), 'lines that are not errors are not counted');
        assert.ok(!/evt_\d|127\.0\.0\.1|attempt=/.test(r.out), 'no raw id, address or query leaves the command');

        const j = JSON.parse((await host.cli('errors', 'live', '--json')).out);
        assert.strictEqual(j.loops.length, 1);
        assert.deepStrictEqual({ ...j.loops[0], shape: undefined }, { service: 'live', unit: 'openvibe-live.service', cause: 'grant', count: 24, shape: undefined });
        assert.strictEqual(j.services[0].loops, 1);
    }),

    test('a shape that skipped an hour is recurring but not stuck', async () => {
        const host = scenario();
        journal(host, loop(host, 8, 3));
        const r = await host.cli('errors', 'live');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /^ +21x {2}5\/6 h/m);
        assert.match(r.out, /^no stuck loop in the last 6 h$/m);
        assert.strictEqual((await host.cli('errors', 'live', '--stuck-hours', '2')).code, 1, 'the last two hours were all failing');
    }),

    test('--metrics writes one gauge per service for the OpenVibeErrorLoop rule', async () => {
        const host = scenario();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        journal(host, loop(host, 7));
        assert.strictEqual((await host.cli('errors', 'live', 'tools')).code, 1);
        assert.ok(!host.files.get(PROM_FILE), 'nothing is written without --metrics');
        assert.strictEqual((await host.cli('errors', 'live', 'tools', '--metrics')).code, 1);
        const prom = host.files.get(PROM_FILE).content;
        assert.match(prom, /^openvibe_error_loops\{service="live"\} 1$/m);
        assert.match(prom, /^openvibe_error_loops\{service="tools"\} 0$/m);
        assert.match(prom, /^openvibe_error_groups_last_run_timestamp_seconds \d+$/m);
    }),

    test('groups past --top are counted as others', async () => {
        const host = scenario();
        journal(host, ['alpha', 'bravo', 'charlie', 'delta'].map((w, i) => entry(host, i, `${w} job failed`)));
        const r = await host.cli('errors', 'live', '--top', '2');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /^live: 4 error line\(s\) in 3 group\(s\)/m);
        assert.match(r.out, /^ +2x {2}others$/m);
    }),

    test('a journal that cannot be read fails the run (exit 2) and writes no gauge for it', async () => {
        const host = scenario();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        host.journalctl = () => ({ code: 1, stderr: 'No journal files were found.' });
        const r = await host.cli('errors', 'live', '--metrics');
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, /^live: not read \(journalctl exit 1\)$/m);
        assert.ok(!/openvibe_error_loops\{/.test(host.files.get(PROM_FILE).content));
    }),

    test('options are checked before the journal is read', async () => {
        const host = scenario();
        for (const argv of [['--since', '0'], ['--since', '169'], ['--stuck-hours', '1'], ['--top', 'x'], ['--since', '3', '--stuck-hours', '6']]) {
            const r = await host.cli('errors', ...argv);
            assert.strictEqual(r.code, 1, `${argv.join(' ')}: ${r.out}`);
        }
        assert.strictEqual(host.journalctlCalls.length, 0);
    }),
]);
