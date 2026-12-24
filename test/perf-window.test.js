'use strict';
/**
 * Matched timing windows (lib/perf-window.js, plan 302): `ovhost perf-window <service>` gives the change in p50/p95
 * between a recent window and the window before it only when neither holds a restart (seen by Prometheus or in
 * the release log), a release, or too few requests; --across-restart leaves the restart itself out of both; a
 * Prometheus or restart series that does not answer is unknown, never zero.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');

const PROM = 'http://127.0.0.1:9090/api/v1/query?';
const H = 3600 * 1000;
const LOG = '/var/lib/openvibe-host/releases/live.jsonl';
// openvibe-shared/metrics' default buckets (seconds); past the last one is only +Inf.
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** A fake Prometheus over timed requests { t, ms, method, route } and process starts (ms) of the job "live". */
function withProm(host, { requests = [], starts = [], down = false, noStartSeries = false } = {}) {
    host.promQueries = [];
    const get = Map.prototype.get.bind(host.http);
    const vector = (v) => ({ status: 200, body: { status: 'success', data: { resultType: 'vector', result: v == null ? [] : [{ metric: {}, value: [0, String(v)] }] } } });
    host.http.get = (url) => {
        if (!url.startsWith(PROM)) return get(url);
        return () => {
            if (down) return { status: 503, body: 'down' };
            const qs = new URLSearchParams(url.slice(PROM.length));
            const query = qs.get('query');
            const at = Number(qs.get('time')) * 1000;
            host.promQueries.push({ query, at });
            const labels = (s) => Object.fromEntries([...s.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[2].replace(/\\(.)/g, '$1')]));
            const pick = (sel, range) => {
                const l = labels(sel);
                return requests.filter((r) => l.job === 'live' && r.method === l.method && (!l.route || r.route === l.route) && r.t > at - range * 1000 && r.t <= at);
            };
            let m = /^sum\(increase\(http_request_duration_seconds_count\{(.*)\}\[(\d+)s\]\)\)$/.exec(query);
            if (m) { const n = pick(m[1], Number(m[2])).length; return vector(n || null); }
            m = /^histogram_quantile\(([\d.]+), sum by \(le\) \(increase\(http_request_duration_seconds_bucket\{(.*)\}\[(\d+)s\]\)\)\)$/.exec(query);
            if (m) {
                const xs = pick(m[2], Number(m[3])).map((r) => r.ms / 1000).sort((a, b) => a - b);
                // As Prometheus does: a quantile in the +Inf bucket answers the largest finite bound.
                const v = xs.length ? xs[Math.max(0, Math.ceil(Number(m[1]) * xs.length) - 1)] : 'NaN';
                return vector(v > BUCKETS[BUCKETS.length - 1] ? BUCKETS[BUCKETS.length - 1] : v);
            }
            m = /^sum by \(le\) \(increase\(http_request_duration_seconds_bucket\{(.*)\}\[(\d+)s\]\)\)$/.exec(query);
            if (m) {
                const xs = pick(m[1], Number(m[2])).map((r) => r.ms / 1000);
                if (!xs.length) return vector(null);
                const result = [...BUCKETS, Infinity].map((le) => ({ metric: { le: le === Infinity ? '+Inf' : String(le) }, value: [0, String(xs.filter((x) => x <= le).length)] }));
                return { status: 200, body: { status: 'success', data: { resultType: 'vector', result } } };
            }
            m = /^sum\(changes\(process_start_time_seconds\{job="live"\}\[(\d+)s\]\)\)$/.exec(query);
            if (m) return vector(noStartSeries ? null : starts.filter((s) => s > at - Number(m[1]) * 1000 && s <= at).length);
            return { status: 400, body: { status: 'error', error: `unknown query ${query}` } };
        };
    };
    return host;
}

/** n requests spread evenly over [fromMs, toMs), each taking ms. */
function spread(fromMs, toMs, n, ms, route = '/api/vibes/:id') {
    return Array.from({ length: n }, (_, i) => ({ t: fromMs + Math.floor(((toMs - fromMs) * i) / n) + 1, ms, method: 'GET', route }));
}

function release(host, records) {
    host.put(LOG, records.map((r) => JSON.stringify({ service: 'live', action: 'deploy', ...r })).join('\n') + '\n');
}

runTests([
    test('two clean windows: each apart, with its release, and the change in p50 and p95 (exit 0)', async () => {
        const host = scenario();
        const now = host.exec.now();
        release(host, [{ id: 'rel_a', startedAt: new Date(now - 30 * H).toISOString(), finishedAt: new Date(now - 30 * H + 60000).toISOString(), from: 'a'.repeat(40), to: 'b'.repeat(40), result: 'deployed', restarted: true }]);
        withProm(host, { requests: [...spread(now - 25 * H, now - H, 400, 100), ...spread(now - H, now, 300, 160)], starts: [now - 30 * H + 30000] });
        const r = await host.cli('perf-window', 'live', '--route', '/api/vibes/:id');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /baseline .* release bbbbbbbbbbbb {2}400 req {2}p50 100 ms {2}p95 100 ms/);
        assert.match(r.out, /recent .* 300 req {2}p50 160 ms {2}p95 160 ms/);
        assert.match(r.out, /change: p50 \+60 ms, p95 \+60 ms/);
        const ends = [...new Set(host.promQueries.map((q) => q.at))].sort();
        assert.deepStrictEqual(ends, [now - H, now], 'each window is read at its own end');
        assert.ok(host.promQueries.every((q) => q.query.includes('[3600s]') || q.query.includes('[86400s]')));
        const j = JSON.parse((await host.cli('perf-window', 'live', '--route', '/api/vibes/:id', '--json')).out);
        assert.strictEqual(j.measuredAt, new Date(now).toISOString(), 'the report says when it was measured');
        assert.deepStrictEqual(j.delta, { p50Ms: 60, p95Ms: 60 });
    }),
    test('a restart Prometheus saw (no release record: a crash) makes the recent window not comparable (exit 2, no change)', async () => {
        const host = scenario();
        const now = host.exec.now();
        withProm(host, { requests: [...spread(now - 25 * H, now - H, 400, 100), ...spread(now - H, now, 300, 900)], starts: [now - 20 * 60000] });
        const r = await host.cli('perf-window', 'live');
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, /recent .*NOT COMPARABLE: 1 restart\(s\) inside the window/);
        assert.doesNotMatch(r.out, /change:/);
        assert.match(r.out, /no change is given/);
    }),
    test('a release in the release log inside the baseline makes it not comparable', async () => {
        const host = scenario();
        const now = host.exec.now();
        release(host, [{ id: 'rel_b', startedAt: new Date(now - 5 * H).toISOString(), finishedAt: new Date(now - 5 * H + 60000).toISOString(), to: 'c'.repeat(40), result: 'deployed', restarted: false }]);
        withProm(host, { requests: [...spread(now - 25 * H, now - H, 400, 100), ...spread(now - H, now, 300, 100)] });
        const j = JSON.parse((await host.cli('perf-window', 'live', '--json')).out);
        assert.strictEqual(j.comparable, false);
        assert.deepStrictEqual(j.baseline.reasons, ['1 release(s) inside the window']);
        assert.strictEqual(j.baseline.releases[0].id, 'rel_b');
        assert.strictEqual(j.recent.clean, true);
        assert.strictEqual(j.delta, undefined);
    }),
    test('too few requests in a window is not comparable', async () => {
        const host = scenario();
        const now = host.exec.now();
        withProm(host, { requests: [...spread(now - 25 * H, now - H, 400, 100), ...spread(now - H, now, 12, 50)] });
        const r = await host.cli('perf-window', 'live');
        assert.strictEqual(r.code, 2);
        assert.match(r.out, /recent .*12 request\(s\), fewer than 200/);
        assert.strictEqual((await host.cli('perf-window', 'live', '--min-samples', '10')).code, 0, '--min-samples lowers the bar');
    }),
    test('a Prometheus that does not answer, or no restart series, is unknown and never read as zero', async () => {
        const host = scenario();
        withProm(host, { down: true });
        const r = await host.cli('perf-window', 'live');
        assert.strictEqual(r.code, 2);
        assert.match(r.out, /baseline .*NOT COMPARABLE: not read: Prometheus answered 503/);
        assert.match(r.out, /recent .*\? req {2}p50 \? {2}p95 \?/);
        const host2 = scenario();
        const now = host2.exec.now();
        withProm(host2, { requests: [...spread(now - 25 * H, now - H, 400, 100), ...spread(now - H, now, 300, 100)], noStartSeries: true });
        const j = JSON.parse((await host2.cli('perf-window', 'live', '--json')).out);
        assert.strictEqual(j.comparable, false);
        assert.strictEqual(j.recent.restarts, null);
        assert.match(j.recent.reasons[0], /^restarts unknown/);
        const host3 = scenario();
        withProm(host3, { requests: [...spread(now - 25 * H, now - H, 400, 100), ...spread(now - H, now, 300, 100)] });
        const read = host3.exec.readFile;
        host3.exec.readFile = async (p, o) => { if (p === LOG) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return read(p, o); };
        const k = JSON.parse((await host3.cli('perf-window', 'live', '--json')).out);
        assert.strictEqual(k.comparable, false, 'an unreadable release log is not "no releases"');
        assert.deepStrictEqual(k.recent.reasons, ['releases unknown: the release log did not read']);
        assert.match((await host3.cli('perf-window', 'live', '--across-restart')).out, /the release log did not read; nothing compared/);
    }),
    test('--across-restart: the windows meet the last restart, which is in neither; requests during it are left out', async () => {
        const host = scenario();
        const now = host.exec.now();
        const started = now - 2 * H;
        const finished = started + 3 * 60000;
        release(host, [
            { id: 'rel_old', startedAt: new Date(now - 40 * H).toISOString(), finishedAt: new Date(now - 40 * H + 60000).toISOString(), to: 'a'.repeat(40), result: 'deployed', restarted: true },
            { id: 'rel_new', startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(), from: 'a'.repeat(40), to: 'd'.repeat(40), result: 'deployed', restarted: true },
            { id: 'rel_noop', startedAt: new Date(now - H).toISOString(), finishedAt: new Date(now - H + 5000).toISOString(), to: 'd'.repeat(40), result: 'unchanged', restarted: false },
        ]);
        withProm(host, {
            requests: [...spread(started - 24 * H, started, 400, 100), ...spread(started, finished, 50, 5000), ...spread(finished, now, 300, 120)],
            starts: [now - 40 * H + 30000, started + 60000],
        });
        const r = await host.cli('perf-window', 'live', '--across-restart', '--json');
        assert.strictEqual(r.code, 0, r.out);
        const j = JSON.parse(r.out);
        assert.strictEqual(j.anchor.id, 'rel_new');
        assert.deepStrictEqual([j.baseline.from, j.baseline.to], [new Date(started - 24 * H).toISOString(), new Date(started).toISOString()]);
        assert.deepStrictEqual([j.recent.from, j.recent.to], [new Date(finished).toISOString(), new Date(now).toISOString()]);
        assert.deepStrictEqual([j.baseline.release, j.recent.release], ['a'.repeat(40), 'd'.repeat(40)]);
        assert.deepStrictEqual([j.baseline.samples, j.recent.samples, j.recent.p95Ms], [400, 300, 120], 'the slow requests during the restart are in neither window');
        assert.deepStrictEqual(j.delta, { p50Ms: 20, p95Ms: 20 });
        const none = scenario();
        withProm(none, {});
        const n = await none.cli('perf-window', 'live', '--across-restart');
        assert.strictEqual(n.code, 2);
        assert.match(n.out, /no restart in the release log to measure across; nothing compared/);
        assert.strictEqual(none.promQueries.length, 0);
    }),
    test('a p95 past the largest histogram bucket is not measured: no exact change from two 10 s ceilings (exit 2)', async () => {
        const host = scenario();
        const now = host.exec.now();
        // 90 % fast, 10 % far past the 10 s bucket: 12 s before, 60 s now. histogram_quantile says 10 s for both.
        withProm(host, { requests: [...spread(now - 25 * H, now - H, 360, 100), ...spread(now - 25 * H, now - H, 40, 12000), ...spread(now - H, now, 270, 100), ...spread(now - H, now, 30, 60000)] });
        const r = await host.cli('perf-window', 'live');
        assert.strictEqual(r.code, 2, r.out);
        assert.doesNotMatch(r.out, /change:/);
        assert.match(r.out, /recent .*p50 100 ms {2}p95 >10000 ms {2}NOT COMPARABLE: p95 above 10000 ms, the histogram's largest bucket: not measured/);
        const j = JSON.parse((await host.cli('perf-window', 'live', '--json')).out);
        assert.deepStrictEqual([j.baseline.p95Ms, j.baseline.p95AboveMs, j.recent.p95Ms, j.recent.p50Ms], [null, 10000, null, 100]);
        assert.strictEqual(j.delta, undefined);
        // Inside the buckets (p95 at 5 s) it is measured and compared as before.
        const ok = scenario();
        withProm(ok, { requests: [...spread(now - 25 * H, now - H, 360, 100), ...spread(now - 25 * H, now - H, 40, 2000), ...spread(now - H, now, 270, 100), ...spread(now - H, now, 30, 5000)] });
        const k = JSON.parse((await ok.cli('perf-window', 'live', '--json')).out);
        assert.strictEqual(k.comparable, true);
        assert.deepStrictEqual(k.delta, { p50Ms: 0, p95Ms: 3000 });
    }),
    test('after a rollback that failed, the release serving is unknown, not the release that never came up', async () => {
        const host = scenario();
        const now = host.exec.now();
        release(host, [
            { id: 'rel_old', startedAt: new Date(now - 40 * H).toISOString(), finishedAt: new Date(now - 40 * H + 60000).toISOString(), to: 'a'.repeat(40), result: 'deployed', restarted: true },
            { id: 'rel_bad', startedAt: new Date(now - 2 * H).toISOString(), finishedAt: new Date(now - 2 * H + 60000).toISOString(), from: 'a'.repeat(40), to: 'e'.repeat(40), result: 'rollback-failed', restarted: true },
        ]);
        withProm(host, { requests: [...spread(now - 26 * H, now - 2 * H, 400, 100), ...spread(now - 2 * H + 60000, now, 300, 100)] });
        const j = JSON.parse((await host.cli('perf-window', 'live', '--across-restart', '--json')).out);
        assert.strictEqual(j.anchor.id, 'rel_bad');
        assert.strictEqual(j.baseline.release, 'a'.repeat(40));
        assert.strictEqual(j.recent.release, null, 'neither release came up: the report does not name one');
        assert.match((await host.cli('perf-window', 'live', '--across-restart')).out, /recent .* release unknown/);
    }),
    test('usage: a bad method, route or duration is refused before anything is read', async () => {
        const host = scenario();
        withProm(host, {});
        for (const argv of [['--method', 'TRACE'], ['--route', 'x"} or vector(1)'], ['--recent', '10x'], ['--recent', '1m'], ['--baseline', '90d'], ['--min-samples', '0'], ['--across-restart', '--recent', '1h']]) {
            const r = await host.cli('perf-window', 'live', ...argv);
            assert.strictEqual(r.code, 1, `${argv.join(' ')}: ${r.out}`);
        }
        assert.strictEqual((await host.cli('perf-window')).code, 1);
        assert.strictEqual(host.promQueries.length, 0);
    }),
]);
