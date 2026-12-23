'use strict';
/**
 * The hourly error-groups run (deploy/systemd/openvibe-errorgroups.{service,timer}, plan 359): the unit runs
 * `ovhost errors --metrics` over every service, so the OpenVibeErrorLoop ticket has a gauge to read. A stuck loop
 * (exit 1) is a good run whose finding is in the gauge; a failed read (exit 2) fails the unit. The timer comes round
 * well inside the rules' 3-hour freshness window, and it is off until an operator installs it.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { unitDirectives } = require('../lib/envfile');
const { scenario, test, runTests } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const service = read('deploy/systemd/openvibe-errorgroups.service');
const timer = read('deploy/systemd/openvibe-errorgroups.timer');
const rules = read('deploy/prometheus/openvibe-rules.yml');
const docs = read('docs/operator-alerts.md');
const HOUR = 3600 * 1000;
const PROM_FILE = '/var/lib/prometheus/node-exporter/openvibe_error_groups.prom';

const directive = (text, name) => { const m = new RegExp(`^${name}=(.*)$`, 'm').exec(text); return m ? m[1].trim() : null; };
/** systemd time spans as used here: 45min, 1h, 5min, 30s. */
function seconds(span) {
    const units = { s: 1, sec: 1, min: 60, m: 60, h: 3600 };
    let total = 0;
    for (const [, n, u] of String(span).matchAll(/(\d+)\s*(min|sec|s|m|h)/g)) total += Number(n) * units[u];
    return total;
}
const successCodes = () => [0, ...String(directive(service, 'SuccessExitStatus') || '').split(/\s+/).filter(Boolean).map(Number)];

/** Live's worker refused for eight hours straight; every other service's journal is quiet. */
function stuckLive(host) {
    const lines = [];
    for (let h = 0; h < 8; h += 1) {
        const at = host.exec.now() - h * HOUR - 20 * 60 * 1000;
        lines.push(JSON.stringify({ __REALTIME_TIMESTAMP: String(at * 1000), MESSAGE: `outbox: deliver evt_${h}0a7b6c5d4 failed: 403 missing grant events.publish`, PRIORITY: '3', _SYSTEMD_UNIT: 'openvibe-live.service' }));
    }
    host.journalctl = (args) => {
        if (args.includes('--until')) return { stdout: `${JSON.stringify({ __REALTIME_TIMESTAMP: String((host.exec.now() - 49 * HOUR) * 1000), PRIORITY: '6' })}\n` };
        return { stdout: args.includes('openvibe-live.service') ? `${lines.join('\n')}\n` : '' };
    };
}

/** The unit's own command line, run through the CLI on the fake host. */
async function runUnit(host) {
    const argv = unitDirectives([service]).execStart;
    assert.strictEqual(argv[0], '/usr/local/bin/ovhost');
    return host.cli(...argv.slice(1));
}

/** The textfile's samples: [{ name, service, value }]. */
function samples(host) {
    const f = host.files.get(PROM_FILE);
    const out = [];
    for (const line of String(f ? f.content : '').split('\n')) {
        const m = /^(\w+)\{service="([^"]+)"\} (\S+)$/.exec(line);
        if (m) out.push({ name: m[1], service: m[2], value: Number(m[3]) });
    }
    return out;
}
/**
 * Which of the rules file's error-group alerts fire on these samples at `nowSec`, read from each rule's own expr (the
 * two shapes the file uses; a shape this does not know fails the test rather than read as quiet).
 */
function firing(host, nowSec) {
    const fired = [];
    const all = samples(host);
    const series = (name) => all.filter((x) => x.name === name);
    const cmp = (a, op, b) => ({ '>': a > b, '<': a < b, '==': a === b })[op];
    for (const [, alert, expr] of rules.matchAll(/alert: (OpenVibeErrorGroups\w*|OpenVibeErrorLoop)\n\s+expr: ([^\n]+)/g)) {
        let m = /^max by \(service\) \((\w+) (>|<|==) (\d+) and on \(service\) \(time\(\) - (\w+)\) < (\d+)\)$/.exec(expr);
        if (m) {
            const stamp = new Map(series(m[4]).map((x) => [x.service, x.value]));
            for (const x of series(m[1])) if (cmp(x.value, m[2], Number(m[3])) && stamp.has(x.service) && nowSec - stamp.get(x.service) < Number(m[5])) fired.push(`${alert}{${x.service}}`);
            continue;
        }
        m = /^time\(\) - (min|max)\((\w+)\) > (\d+)$/.exec(expr);
        if (m) {
            const vals = series(m[2]).map((x) => x.value);
            if (vals.length && nowSec - Math[m[1]](...vals) > Number(m[3])) fired.push(alert);
            continue;
        }
        assert.fail(`${alert}: an expr this test cannot evaluate: ${expr}`);
    }
    return fired;
}

runTests([
    test('the unit runs ovhost errors --metrics over every service, as root, never failing on a found loop', () => {
        const d = unitDirectives([service]);
        assert.deepStrictEqual(d.execStart, ['/usr/local/bin/ovhost', 'errors', '--metrics'], 'every service, gauges written');
        assert.strictEqual(d.user, 'root', 'the journal and the textfile collector are root\'s');
        assert.strictEqual(directive(service, 'Type'), 'oneshot');
        assert.ok(successCodes().includes(1), 'exit 1 (a stuck loop, written to the gauge) is a good run');
        assert.ok(!successCodes().includes(2), 'exit 2 (a journal not read, or no gauge written) fails the unit');
        assert.strictEqual(directive(service, 'UMask'), '0022', 'node_exporter can read the textfile');
        assert.strictEqual(directive(service, 'NoNewPrivileges'), 'true');
    }),

    test('a stuck worker: the unit\'s run succeeds and writes the gauge OpenVibeErrorLoop reads', async () => {
        const host = scenario();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        stuckLive(host);
        const r = await runUnit(host);
        assert.ok(successCodes().includes(r.code), `exit ${r.code} would fail the unit: ${r.out}`);
        assert.strictEqual(r.code, 1, r.out);
        const prom = host.files.get(PROM_FILE).content;
        assert.match(prom, /^openvibe_error_loops\{service="live"\} 1$/m);
        assert.match(prom, /^openvibe_error_loops\{service="tools"\} 0$/m, 'every service is read, not only one');
        assert.match(prom, /^openvibe_error_groups_last_run_timestamp_seconds\{service="live"\} \d+$/m);
        assert.match(rules, /alert: OpenVibeErrorLoop\n\s+expr: [^\n]*openvibe_error_loops > 0/, 'the rule reads this gauge');
    }),

    test('a journal that cannot be read fails the unit and marks the gauge unread', async () => {
        const host = scenario();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        host.journalctl = () => ({ code: 1, stderr: 'No journal files were found.' });
        const r = await runUnit(host);
        assert.strictEqual(r.code, 2, r.out);
        assert.ok(!successCodes().includes(r.code));
        assert.match(host.files.get(PROM_FILE).content, /^openvibe_error_groups_read_ok\{service="live"\} 0$/m);
    }),

    test('an inventory that cannot be loaded fails the unit: it is not the stuck-loop exit the unit accepts', async () => {
        for (const [why, spoil] of [
            ['missing', (host) => host.files.delete('/etc/openvibe/host.json')],
            ['not JSON', (host) => host.put('/etc/openvibe/host.json', '{"services": {', { mode: 0o640, owner: 'root' })],
        ]) {
            const host = scenario();
            host.put('/var/lib/prometheus/node-exporter/.keep', '');
            spoil(host);
            const r = await runUnit(host);
            assert.strictEqual(r.code, 2, `${why}: ${r.out}`);
            assert.ok(!successCodes().includes(r.code), `${why}: exit ${r.code} would pass the unit with no gauge written`);
            assert.match(r.out, /host\.json/, why);
            assert.ok(!host.files.get(PROM_FILE), `${why}: nothing was read, nothing is written`);
        }
        const named = await scenario().cli('errors', 'nosuch');
        assert.strictEqual(named.code, 2, `a service the inventory does not list is not a stuck loop: ${named.out}`);
    }),

    test('runs that stop (inventory refused, timer off) do not leave the rules silent: a ticket says nothing is measured', async () => {
        const host = scenario();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        const sec = () => Math.floor(host.exec.now() / 1000);
        assert.deepStrictEqual(firing(host, sec()), [], 'never run (the timer not installed): every rule is quiet');
        stuckLive(host);
        assert.strictEqual((await runUnit(host)).code, 1);
        assert.deepStrictEqual(firing(host, sec()), ['OpenVibeErrorLoop{live}'], 'a fresh run names the loop');
        // Healthy hourly runs, each as late as the timer allows: no ticket about missed runs.
        const gap = (3600 + 300 + 45 * 60) * 1000;
        host.advance(gap);
        assert.deepStrictEqual(firing(host, sec()), ['OpenVibeErrorLoop{live}'], 'the worst gap between good runs is not a missed run');
        // From now on every run reads nothing: the inventory is refused (exit 2, the unit failed, nothing written).
        host.put('/etc/openvibe/host.json', '{"services": {', { mode: 0o640, owner: 'root' });
        for (let h = 0; h < 4; h += 1) {
            host.advance(HOUR);
            const r = await runUnit(host);
            assert.strictEqual(r.code, 2, r.out);
        }
        const now = firing(host, sec());
        assert.ok(!now.includes('OpenVibeErrorLoop{live}'), 'the loop\'s measurement is too old to count');
        assert.deepStrictEqual(now, ['OpenVibeErrorGroupsMissed'], 'Live still loops and nothing reads it: one ticket says so, not silence');
    }),

    test('the timer comes round hourly, and a run never leaves the gauge older than the rules\' 3-hour window', () => {
        assert.strictEqual(seconds(directive(timer, 'OnUnitActiveSec')), 3600);
        assert.ok(directive(timer, 'OnBootSec'), 'it starts after a boot too');
        const fresh = Number(/alert: OpenVibeErrorLoop\n\s+expr: [^\n]*\(time\(\) - openvibe_error_groups_last_run_timestamp_seconds\) < (\d+)/.exec(rules)[1]);
        const worst = seconds(directive(timer, 'OnUnitActiveSec')) + seconds(directive(timer, 'RandomizedDelaySec') || '0s') + seconds(directive(service, 'TimeoutStartSec'));
        assert.ok(worst < fresh, `a gauge can be ${worst} s old between runs, the rules ignore it after ${fresh} s`);
        assert.ok(seconds(directive(service, 'TimeoutStartSec')) < 3600, 'a run ends before the next is due');
        assert.match(timer, /^WantedBy=timers\.target$/m);
    }),

    test('off until an operator installs it: not in the default enable line, only its own opt-in line', () => {
        const enables = docs.split('\n').filter((l) => /systemctl .*enable/.test(l));
        const own = enables.filter((l) => l.includes('openvibe-errorgroups.timer'));
        assert.strictEqual(own.length, 1, 'one opt-in line');
        assert.match(own[0], /enable --now openvibe-errorgroups\.timer$/, 'its line enables only this timer');
        assert.match(docs, /openvibe-errorgroups\.timer` runs `ovhost errors --metrics` every hour/);
        assert.ok(!/nothing runs it on a timer yet/i.test(rules), 'the rule comment names the timer');
    }),
]);
