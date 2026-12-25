'use strict';
/**
 * `ovhost headroom-proof` (lib/headroom-proof.js, plan card 75 OPS-02): seven days before a change beside the seven
 * after it, each pair the same weekday, for CPU, the worst event-loop p99, minutes below the disk alarm line and
 * Media's waiting jobs. A day Prometheus does not fully cover, a reading that fails or answers partially, and a day
 * not over yet are never zero: the proof stays NOT COMPLETE. Nothing is written.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { scenario, test, runTests } = require('./helpers');
const { queriesOf, READINGS, POINTS } = require('../lib/headroom-proof');
const { LIMITS } = require('../lib/headroom');

const PROM = 'http://127.0.0.1:9090/api/v1/query?';
const DAY = 86400000;

/**
 * A fake Prometheus. model(key, side, day) → { value, points } for the day, 'down' (503), 'partial' (warnings),
 * 'stale' (stamped an hour off), 'pointsDown' (only the count of points fails), or null (no series at all). side is 'before' or 'after', day 1..7.
 */
function withProm(host, changeMs, model) {
    host.promQueries = [];
    const byQuery = new Map();
    for (const r of READINGS) { const q = queriesOf(r); byQuery.set(q.value, [r.key, 'value']); byQuery.set(q.points, [r.key, 'points']); }
    const get = Map.prototype.get.bind(host.http);
    host.http.get = (url) => {
        if (!url.startsWith(PROM)) return get(url);
        return () => {
            const qs = new URLSearchParams(url.slice(PROM.length));
            const at = Number(qs.get('time')) * 1000;
            host.promQueries.push({ query: qs.get('query'), at });
            const [key, part] = byQuery.get(qs.get('query')) || [];
            assert.ok(key, `unexpected query ${qs.get('query')}`);
            const side = at <= changeMs ? 'before' : 'after';
            const day = Math.round((side === 'before' ? at - (changeMs - 7 * DAY) : at - changeMs) / DAY);
            const m = model(key, side, day);
            if (m === 'down') return { status: 503, body: 'down' };
            if (m === 'pointsDown' && part === 'points') return { status: 503, body: 'down' };
            const row = (stampMs, v) => ({ metric: {}, value: [stampMs / 1000, String(v)] });
            let result = [];
            if (m === 'stale') result = [row(at - 3600000, POINTS)];
            else if (m === 'partial') result = [row(at, POINTS)];
            else if (m && m[part] != null) result = [row(at, m[part])];
            const body = { status: 'success', data: { resultType: 'vector', result }, ...(m === 'partial' ? { warnings: ['some series dropped'] } : {}) };
            return { status: 200, body };
        };
    };
    return host;
}

// A steady host: CPU 50% before and 30% after, loop 0.2 s then 0.1 s, 10 then 0 disk minutes a day, jobs 4/9 then 2/5.
const BASE = {
    before: { cpu: 0.5, loop: 0.2, disk: 10, jobsMean: 4, jobsPeak: 9 },
    after: { cpu: 0.3, loop: 0.1, disk: 0, jobsMean: 2, jobsPeak: 5 },
};
const steady = (key, side) => ({ value: BASE[side][key], points: POINTS });
const snapshot = (host) => JSON.stringify([...host.files].map(([p, f]) => [p, f.content]));
const at = (host, days) => new Date(host.exec.now() - days * DAY).toISOString();

async function proof(model, { daysAgo = 8, host = scenario() } = {}) {
    const change = at(host, daysAgo);
    withProm(host, Date.parse(change), model);
    const before = snapshot(host);
    const json = await host.cli('headroom-proof', '--change', change, '--json');
    const text = await host.cli('headroom-proof', '--change', change);
    assert.strictEqual(snapshot(host), before, 'headroom-proof writes no file');
    return { host, code: json.code, r: JSON.parse(json.out), text: text.out, textCode: text.code, change };
}

const reading = (r, key) => r.readings.find((x) => x.key === key);

runTests([
    test('seven covered days each side: the change per reading, each pair the same weekday seven days apart (exit 0)', async () => {
        const { host, code, r, text, textCode } = await proof(steady);
        assert.strictEqual(code, 0, text);
        assert.strictEqual(textCode, 0);
        assert.strictEqual(r.complete, true);
        assert.strictEqual(r.pairs.length, 7);
        for (const p of r.pairs) {
            assert.strictEqual(Date.parse(p.after.from) - Date.parse(p.before.from), 7 * DAY, 'a pair is seven days apart');
            assert.strictEqual(new Date(p.after.from).getUTCDay(), new Date(p.before.from).getUTCDay());
        }
        assert.ok(Math.abs(reading(r, 'cpu').change - -0.2) < 1e-9);
        assert.strictEqual(reading(r, 'disk').before, 70, 'disk minutes add up over the week');
        assert.strictEqual(reading(r, 'disk').after, 0, 'a covered day below the line for no minute is a real 0');
        assert.strictEqual(reading(r, 'jobsPeak').before, 9);
        assert.ok(r.readings.every((x) => x.matched === 7));
        assert.match(text, /^CPU busy \(mean\): before 50\.0% {2}after 30\.0% {2}change -20\.0 pts {2}\(7 of 7 days matched\)$/m);
        assert.match(text, /^minutes below 15% disk free: before 70 {2}after 0 {2}change -70/m);
        assert.match(text, /^complete: every reading has all seven days matched$/m);
        const curls = host.calls.filter((c) => c.cmd === 'curl');
        assert.ok(curls.every((c) => c.args[1] === 'GET'), 'only reads');
        assert.ok(host.promQueries.every((q) => q.at <= host.exec.now()), 'no query asks about the future');
    }),
    test('a day with no disk series is unknown, never 0 alarm minutes: that pair is not matched (exit 2)', async () => {
        const { code, r, text } = await proof((key, side, day) => (key === 'disk' && side === 'after' && day === 3 ? null : steady(key, side)));
        assert.strictEqual(code, 2);
        assert.strictEqual(r.complete, false);
        assert.strictEqual(reading(r, 'disk').matched, 6);
        assert.strictEqual(reading(r, 'disk').before, 60, 'the unmatched before-day is left out too');
        assert.strictEqual(reading(r, 'cpu').matched, 7, 'other readings keep their days');
        assert.match(text, /day 3 .*disk after: 0 of 288 points/);
        assert.match(text, /^NOT COMPLETE/m);
    }),
    test('a partly covered day, a failed read, a partial answer, a failed count and a stale sample are no readings', async () => {
        const { code, r, text } = await proof((key, side, day) => {
            if (side === 'before' && day === 1 && key === 'cpu') return { value: 0.1, points: 200 };
            if (side === 'before' && day === 2 && key === 'loop') return 'down';
            if (side === 'after' && day === 4 && key === 'disk') return 'partial';
            if (side === 'after' && day === 5 && key === 'jobsPeak') return 'stale';
            if (side === 'after' && day === 6 && key === 'cpu') return 'pointsDown';
            return steady(key, side);
        });
        assert.strictEqual(code, 2);
        assert.strictEqual(reading(r, 'cpu').matched, 5);
        assert.strictEqual(reading(r, 'cpu').before, 0.5, 'the 200-point day is not averaged in');
        assert.strictEqual(reading(r, 'loop').matched, 6);
        assert.strictEqual(reading(r, 'disk').matched, 6);
        assert.strictEqual(reading(r, 'jobsPeak').matched, 6);
        assert.strictEqual(reading(r, 'jobsMean').matched, 6, 'both job readings count the same series, so a stale count spoils both');
        assert.match(text, /cpu before: 200 of 288 points/);
        assert.match(text, /day 6 .*cpu after: not read: Prometheus answered 503/, 'a failed count of points is a failed read, not an empty day');
        assert.match(text, /loop before: not read: Prometheus answered 503/);
        assert.match(text, /disk after: not read: Prometheus answered partially/);
        assert.match(text, /jobsPeak after: not read: no usable value at that moment/);
    }),
    test('days after the change not over yet are pending and never read (exit 2)', async () => {
        const { host, code, r, text } = await proof(steady, { daysAgo: 3.5 });
        assert.strictEqual(code, 2);
        assert.strictEqual(r.pairs.filter((p) => p.after.pending).length, 4);
        assert.ok(r.readings.every((x) => x.matched === 3));
        assert.ok(host.promQueries.every((q) => q.at <= host.exec.now()), 'a day not over is not read');
        assert.match(text, /day 4 .*after-day not over until/);
    }),
    test('Prometheus down: every reading unknown, nothing compared (exit 2)', async () => {
        const { code, r } = await proof(() => 'down');
        assert.strictEqual(code, 2);
        assert.ok(r.readings.every((x) => x.matched === 0 && x.before === null && x.change === null));
    }),
    test("the disk minutes count against the shipped DiskAlmostFull rule's own line", () => {
        const rules = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'prometheus', 'openvibe-rules.yml'), 'utf8');
        const m = /- alert: DiskAlmostFull\n\s+expr: .*< ([\d.]+)\n/.exec(rules);
        assert.ok(m, 'DiskAlmostFull is in the shipped rules');
        assert.strictEqual(Number(m[1]), LIMITS.diskFreeBatch);
        assert.match(queriesOf(READINGS.find((r) => r.key === 'disk')).value, new RegExp(`< bool ${LIMITS.diskFreeBatch}\\)`));
    }),
    test('usage: --change is required, with its zone, and in the past (exit 1)', async () => {
        const host = scenario();
        assert.strictEqual((await host.cli('headroom-proof')).code, 1);
        assert.strictEqual((await host.cli('headroom-proof', '--change', '2026-12-20')).code, 1);
        assert.strictEqual((await host.cli('headroom-proof', '--change', 'yesterday')).code, 1);
        const future = new Date(host.exec.now() + DAY).toISOString();
        const r = await host.cli('headroom-proof', '--change', future);
        assert.strictEqual(r.code, 1);
        assert.match(r.out + (r.err || ''), /past moment/);
    }),
]);
