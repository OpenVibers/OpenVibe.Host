'use strict';
/**
 * `ovhost errors` (lib/error-groups.js, plan 359): each service's journal error lines grouped by shape, with ids,
 * emails, addresses, numbers and secrets folded; a shape seen in every one of the last hours is one stuck loop per
 * service and shape (Bench's outbox retried for days without a grant, 2026-11-02), never one per line.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { errorGroups, shape, unitsOf, cause, isError, READ_TIMEOUT_MS } = require('../lib/error-groups');

const HOUR = 3600 * 1000;
const PROM_FILE = '/var/lib/prometheus/node-exporter/openvibe_error_groups.prom';

function entry(host, hoursAgo, message, { priority = 6, unit = 'openvibe-live.service', minutes = 30, about = undefined } = {}) {
    const at = host.exec.now() - hoursAgo * HOUR - minutes * 60 * 1000;
    return JSON.stringify({ __REALTIME_TIMESTAMP: String(at * 1000), MESSAGE: message, PRIORITY: String(priority), _SYSTEMD_UNIT: unit, UNIT: about });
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

/** The fake journal: `lines` for live's units; `reaches` answers whether the journal holds anything older than the stuck window. */
function journal(host, lines, { reaches = true, unit = 'openvibe-live.service' } = {}) {
    host.journalOpts = [];
    host.journalctl = (args, opts) => {
        host.journalOpts.push(opts);
        if (args.includes('--until')) return { stdout: reaches ? `${JSON.stringify({ __REALTIME_TIMESTAMP: String((host.exec.now() - 49 * HOUR) * 1000), PRIORITY: '6' })}\n` : '' };
        return { stdout: args.includes(unit) ? `${lines.join('\n')}\n` : '' };
    };
}

/** The same inventory with live's worker template and an auxiliary unit. */
function withWorkers(host) {
    const ctx = host.ctx();
    const live = { ...ctx.inv.services.live, workerUnits: ['openvibe-live-worker@.service'], auxiliaryUnits: [{ unit: 'openvibe-live-thumbs.service' }] };
    return { ...ctx, inv: { ...ctx.inv, services: { ...ctx.inv.services, live } } };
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
        assert.deepStrictEqual(host.journalctlCalls.find((c) => c.args.includes('-u')), {
            args: ['-u', 'openvibe-live.service', '--since', '-24h', '-n', '50000', '--no-pager', '-o', 'json', '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,UNIT,OBJECT_SYSTEMD_UNIT'],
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
        assert.deepStrictEqual({ ...j.loops[0], shape: undefined }, { service: 'live', unit: 'openvibe-live.service', units: ['openvibe-live.service'], unattributed: 0, cause: 'grant', count: 24, shape: undefined });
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
        assert.match(prom, /^openvibe_error_groups_last_run_timestamp_seconds\{service="live"\} \d+$/m);
        assert.match(prom, /^openvibe_error_groups_read_ok\{service="tools"\} 1$/m);
    }),

    test('groups past --top are counted as others', async () => {
        const host = scenario();
        journal(host, ['alpha', 'bravo', 'charlie', 'delta'].map((w, i) => entry(host, i, `${w} job failed`)));
        const r = await host.cli('errors', 'live', '--top', '2');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /^live: 4 error line\(s\) in 3 group\(s\)/m);
        assert.match(r.out, /^ +2x {2}others$/m);
    }),

    test('a journal that cannot be read fails the run (exit 2) and says so in the gauges, never as zero', async () => {
        const host = scenario();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        host.journalctl = () => ({ code: 1, stderr: 'No journal files were found.' });
        const r = await host.cli('errors', 'live', '--metrics');
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, /^live: not read \(journalctl exit 1\); stuck loops unknown$/m);
        assert.ok(!/no stuck loop/.test(r.out), r.out);
        const prom = host.files.get(PROM_FILE).content;
        assert.ok(!/openvibe_error_loops\{/.test(prom));
        assert.match(prom, /^openvibe_error_groups_read_ok\{service="live"\} 0$/m);
    }),

    // Review of 3803aed2, point 1: typed grouping and truthful scope.
    test('retry-level-attribution-window-metrics: retry counts fold, a stated level decides, each line names its own unit', async () => {
        // Ordinary varying retry counts are one case, an HTTP error status stays.
        const retry = ['deliver failed (attempt 3)', 'deliver failed (attempt 4)', 'deliver failed (attempt 437)', 'deliver failed, retry #12 of 20', 'deliver failed after 9 retries'].map(shape);
        assert.deepStrictEqual(retry.slice(0, 3), ['deliver failed (attempt <n>)', 'deliver failed (attempt <n>)', 'deliver failed (attempt <n>)']);
        assert.strictEqual(retry[3], 'deliver failed, retry #<n> of <n>');
        assert.strictEqual(retry[4], 'deliver failed after <n> retries');
        assert.strictEqual(shape('worker 7 of 12 failed on port 4300: 503'), 'worker <n> of <n> failed on port <n>: 503');
        // A line that states info or warn is not an error, whatever its words; one that states error is.
        for (const m of ['{"level":30,"msg":"publish failed, will retry"}', '{"level":40,"msg":"retry failed"}', 'INFO deliver failed, retrying', '[info] missing cache, refilled', 'level=info msg="retry failed"', '2026-12-22T03:18:00Z WARN: retry failed']) assert.strictEqual(isError('6', m), false, m);
        for (const m of ['{"level":50,"msg":"x"}', '{"level":"error","msg":"x"}', 'ERROR deliver', 'Error: boom', 'deliver failed: 403']) assert.strictEqual(isError('6', m), true, m);

        const host = scenario();
        const lines = [];
        for (let h = 0; h < 7; h += 1) {
            lines.push(entry(host, h, `outbox deliver failed (attempt ${h * 2 + 1})`, { unit: 'openvibe-live-worker@1.service', minutes: 10 }));
            lines.push(entry(host, h, `outbox deliver failed (attempt ${h * 2 + 2})`, { unit: 'openvibe-live-worker@2.service', minutes: 20 }));
            lines.push(entry(host, h, '{"level":30,"msg":"retry failed, backing off"}', { minutes: 25 }));
            lines.push(entry(host, h, `INFO token refresh failed ${h}, using the cached one`, { minutes: 35 }));
            lines.push(entry(host, h, 'openvibe-live.service: Failed with result \'exit-code\'.', { unit: 'init.scope', about: 'openvibe-live.service', priority: 4, minutes: 40 }));
        }
        lines.push(entry(host, 1, 'outbox deliver failed (attempt 99)', { unit: 'openvibe-other.service', minutes: 50 }));
        journal(host, lines, { unit: 'openvibe-live-worker@*.service' });
        const r = await errorGroups(withWorkers(host), { services: ['live'] });
        const live = r.services[0];
        assert.strictEqual(live.lines, 7 * 3 + 1, 'the info lines are not counted');
        assert.strictEqual(r.loops.length, 2, JSON.stringify(r.loops));
        const outbox = r.loops.find((l) => /outbox/.test(l.shape));
        assert.strictEqual(outbox.shape, 'outbox deliver failed (attempt <n>)');
        assert.strictEqual(outbox.count, 15);
        assert.deepStrictEqual(outbox.units, ['openvibe-live-worker@1.service', 'openvibe-live-worker@2.service']);
        assert.strictEqual(outbox.unit, null, 'two instances: no single unit is claimed');
        assert.strictEqual(outbox.unattributed, 1, 'a line from a unit the service does not have is not put on a worker');
        const exited = r.loops.find((l) => /exit-code/.test(l.shape));
        assert.strictEqual(exited.unit, 'openvibe-live.service', "systemd's own line is put on the unit it is about, not init.scope");
    }),

    // Review of 3803aed2, point 2: a capped, short or stalled read is partial or failed, never complete, never a hang.
    test('retry-level-attribution-window-metrics: a capped, cut or short read is partial, and a stalled one is killed', async () => {
        const host = scenario();
        // Capped: the newest lines only reach back half an hour, so "no loop" is unknown.
        journal(host, Array.from({ length: 10 }, (_, i) => entry(host, 0, `job ${i} failed`, { minutes: i })));
        let r = await errorGroups(host.ctx(), { services: ['live'], maxLines: 10 });
        assert.strictEqual(r.ok, false);
        assert.deepStrictEqual([r.services[0].read, r.services[0].partial, r.services[0].loops_known, r.services[0].read_hours], ['partial', ['capped'], false, 0.1]);
        // Capped, but the newest lines cover the stuck window: the loop it saw is known, the groups are partial.
        journal(host, loop(host, 7));
        r = await errorGroups(host.ctx(), { services: ['live'], maxLines: 21 });
        assert.deepStrictEqual([r.ok, r.services[0].read, r.services[0].loops_known, r.services[0].loops], [true, 'partial', true, 1]);
        // A cut line: partial, and no loop is unknown.
        journal(host, [entry(host, 0, 'job failed'), '{"__REALTIME_TIMESTAMP":"17']);
        let c = await host.cli('errors', 'live');
        assert.strictEqual(c.code, 2, c.out);
        assert.match(c.out, /^live: partial read \(unparsable lines\); stuck loops unknown$/m);
        assert.match(c.out, /^stuck loops unknown for live: the read failed or was partial$/m);
        assert.ok(!/no stuck loop/.test(c.out), c.out);
        // A journal that does not reach back over the stuck window cannot say "no loop".
        journal(host, [entry(host, 0, 'job failed')], { reaches: false });
        c = await host.cli('errors', 'live');
        assert.strictEqual(c.code, 2, c.out);
        assert.match(c.out, /^live: partial read \(the journal does not reach back 6 h\); stuck loops unknown$/m);
        // Stalled: every journalctl call carries a deadline; one that runs out (exit 124) is a failed read.
        journal(host, []);
        await host.cli('errors', 'live');
        assert.ok(host.journalOpts.length >= 2 && host.journalOpts.every((o) => o.timeoutMs > 0 && o.timeoutMs <= READ_TIMEOUT_MS), JSON.stringify(host.journalOpts));
        host.journalctl = (args, opts) => (args.includes('--until') ? { stdout: entry(host, 49, 'x') } : opts.timeoutMs ? { code: 124 } : { code: 0, stdout: '' });
        c = await host.cli('errors', 'live');
        assert.strictEqual(c.code, 2, c.out);
        assert.match(c.out, /^live: not read \(journalctl timed out after 60 s\); stuck loops unknown$/m);
    }),

    // Review of 3803aed2, point 3: each run updates only the services it read; a failure is explicit, not an erasure.
    test('retry-level-attribution-window-metrics: a scoped or failed read leaves the other services\' gauges alone', async () => {
        const host = scenario();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        journal(host, loop(host, 7));
        assert.strictEqual((await host.cli('errors', '--metrics')).code, 1);
        let prom = host.files.get(PROM_FILE).content;
        for (const svc of ['live', 'media', 'tools', 'events']) assert.match(prom, new RegExp(`^openvibe_error_groups_read_ok\\{service="${svc}"\\} 1$`, 'm'));
        assert.match(prom, /^openvibe_error_loops\{service="live"\} 1$/m);

        // Scoped: only tools is read; live keeps its loop.
        assert.strictEqual((await host.cli('errors', 'tools', '--metrics')).code, 0);
        prom = host.files.get(PROM_FILE).content;
        assert.match(prom, /^openvibe_error_loops\{service="live"\} 1$/m);
        assert.match(prom, /^openvibe_error_loops\{service="tools"\} 0$/m);

        // live's read fails while media's succeeds: live says so (read_ok 0, no loop value), media and tools stay.
        const inner = host.journalctl;
        host.journalctl = (args, opts) => (args.includes('openvibe-live.service') ? { code: 1 } : inner(args, opts));
        const r = await host.cli('errors', 'live', 'media', '--metrics');
        assert.strictEqual(r.code, 2, r.out);
        prom = host.files.get(PROM_FILE).content;
        assert.ok(!/^openvibe_error_loops\{service="live"\}/m.test(prom), 'an unread service publishes no loop value');
        assert.match(prom, /^openvibe_error_groups_read_ok\{service="live"\} 0$/m);
        assert.match(prom, /^openvibe_error_loops\{service="media"\} 0$/m);
        assert.match(prom, /^openvibe_error_loops\{service="tools"\} 0$/m);
        assert.match(prom, /^openvibe_error_groups_read_ok\{service="events"\} 1$/m);
        assert.strictEqual((prom.match(/^# TYPE openvibe_error_loops gauge$/gm) || []).length, 1, 'one family header');

        // --metrics with nowhere to write is a failure the run reports.
        const bare = scenario();
        journal(bare, []);
        const b = await bare.cli('errors', 'live', '--metrics');
        assert.strictEqual(b.code, 2, b.out);
        assert.match(b.out, /^metrics not written: no textfile directory /m);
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
