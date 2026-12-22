'use strict';
/**
 * Worker health in `ovhost status`: each worker instance carries systemd's own answer, so a restart loop,
 * a failure class and a failed lookup are shown apart from a worker that runs or one that drained and
 * exited, and nothing is started, stopped or restarted to find out.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { workerHealth, parseSystemdTime, needsAttention } = require('../lib/worker-health');
const { status } = require('../lib/commands/status');
const { normalise } = require('../lib/inventory');

const NOW = Date.parse('2026-09-22T12:00:00Z'); // the fake host's clock
const at = (iso) => `Tue ${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

/** The standard fake host plus a service with one API unit and a worker template with five instances. */
function jobsHost() {
    const host = scenario();
    const doc = JSON.parse(host.read('/etc/openvibe/host.json'));
    doc.services.jobs = { repo: '/opt/openvibe.jobs', owner: 'ubuntu', units: ['jobs-api.service'], workerUnits: ['jobs-worker@.service'] };
    host.put('/etc/openvibe/host.json', JSON.stringify(doc, null, 2), { mode: 0o640, owner: 'root' });
    host.addUnit('jobs-api.service');
    host.addUnit('jobs-worker@a.service', { stateChange: at('2026-09-21T08:00:00Z') });
    host.addUnit('jobs-worker@b.service', { restarts: 7, stateChange: at('2026-09-22T11:58:30Z') });
    host.addUnit('jobs-worker@c.service', { active: 'failed', sub: 'failed', result: 'oom-kill', mainPid: 0, stateChange: at('2026-09-22T11:40:00Z') });
    host.addUnit('jobs-worker@d.service', { active: 'inactive', sub: 'dead', mainPid: 0 });
    host.addUnit('jobs-worker@e.service', { restarts: 4, stateChange: at('2026-09-20T09:00:00Z') });
    return host;
}

/** status() called directly, so a test can give the worker lookup a short bound. */
const ctxOf = (host, extra = {}) => ({ exec: host.exec, inv: normalise(JSON.parse(host.read('/etc/openvibe/host.json'))), log: () => {}, ...extra });
/** A guard so a status that hangs fails the test instead of the run. */
const within = (ms, p) => { let t; return Promise.race([p, new Promise((resolve, reject) => { t = setTimeout(() => reject(new Error(`status did not return within ${ms} ms`)), ms); })]).finally(() => clearTimeout(t)); };
/** Wrap the fake host's command runner: fn(cmd, args, opts, run) answers or returns undefined to pass through. */
const intercept = (host, fn) => { const run = host.exec.run; host.exec.run = async (cmd, args, opts) => { const r = await fn(cmd, args, opts || {}, run); return r === undefined ? run(cmd, args, opts) : r; }; };

const stateChanges = (host) => host.calls.filter((c) => c.cmd === 'systemctl' && !['show', 'is-active', 'is-enabled', 'cat', 'status', 'list-units'].includes(c.args[0]));

runTests([
    test('systemd times are read only in UTC; another zone is not guessed', () => {
        assert.strictEqual(parseSystemdTime('Tue 2026-12-22 10:00:00 UTC'), Date.parse('2026-12-22T10:00:00Z'));
        assert.strictEqual(parseSystemdTime('Tue 2026-12-22 10:00:00 CET'), null);
        assert.strictEqual(parseSystemdTime(''), null);
        assert.strictEqual(parseSystemdTime('n/a'), null);
    }),

    test('health classes from systemd state', () => {
        const recent = at('2026-09-22T11:59:00Z');
        const h = (st) => workerHealth({ restarts: 0, result: 'success', stateChange: recent, ...st }, NOW).health;
        assert.strictEqual(h({ active: 'active', sub: 'running' }), 'running');
        assert.strictEqual(h({ active: 'activating', sub: 'auto-restart', restarts: 1 }), 'restart-loop', 'waiting to restart after a crash');
        assert.strictEqual(h({ active: 'active', sub: 'running', restarts: 3 }), 'restart-loop', 'three automatic restarts and up for a minute');
        assert.strictEqual(h({ active: 'active', sub: 'running', restarts: 3, stateChange: at('2026-09-22T11:30:00Z') }), 'running', 'up for half an hour since its last restart');
        assert.strictEqual(h({ active: 'active', sub: 'running', restarts: 3, stateChange: '' }), 'running', 'no readable time is not a loop');
        assert.strictEqual(h({ active: 'activating', sub: 'start' }), 'starting');
        assert.strictEqual(h({ active: 'inactive', sub: 'dead' }), 'stopped');
        const f = workerHealth({ active: 'failed', sub: 'failed', result: 'start-limit-hit', restarts: 5, stateChange: recent }, NOW);
        assert.deepStrictEqual(f, { health: 'failed', restarts: 5, result: 'start-limit-hit', since: '2026-09-22T11:59:00.000Z' });
        assert.strictEqual(h({ active: 'unknown', sub: 'unknown' }), 'unknown');
        assert.deepStrictEqual(['running', 'starting', 'stopped', 'restart-loop', 'failed', 'unknown'].map(needsAttention), [false, false, false, true, true, true]);
    }),

    test('status shows each worker instance with its health, and changes nothing', async () => {
        const host = jobsHost();
        const r = await host.cli('status', 'jobs');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /workers\[jobs-worker@a=active jobs-worker@b=restart-loop\(7 restarts since 2026-09-22 11:58 UTC\) jobs-worker@c=failed\(oom-kill since 2026-09-22 11:40 UTC\) jobs-worker@d=inactive jobs-worker@e=active\(4 restarts\)\]/);
        const json = JSON.parse((await host.cli('status', 'jobs', '--json')).out);
        assert.deepStrictEqual(json[0].workers.map((w) => [w.unit, w.health, w.restarts, w.result, w.since]), [
            ['jobs-worker@a.service', 'running', 0, null, '2026-09-21T08:00:00.000Z'],
            ['jobs-worker@b.service', 'restart-loop', 7, null, '2026-09-22T11:58:30.000Z'],
            ['jobs-worker@c.service', 'failed', 0, 'oom-kill', '2026-09-22T11:40:00.000Z'],
            ['jobs-worker@d.service', 'stopped', 0, null, null],
            ['jobs-worker@e.service', 'running', 4, null, '2026-09-20T09:00:00.000Z'],
        ]);
        assert.deepStrictEqual(stateChanges(host), []);
    }),

    test('a lookup that fails is unknown, never stopped', async () => {
        const host = jobsHost();
        const run = host.exec.run;
        host.exec.run = async (cmd, args, opts) => {
            if (cmd === 'systemctl' && args[0] === 'show' && args[1] === 'jobs-worker@a.service') return { code: 1, stdout: '', stderr: 'Failed to connect to bus' };
            return run(cmd, args, opts);
        };
        let json = JSON.parse((await host.cli('status', 'jobs', '--json')).out);
        assert.deepStrictEqual(json[0].workers.find((w) => w.unit === 'jobs-worker@a.service').health, 'unknown');
        host.exec.run = async (cmd, args, opts) => {
            if (cmd === 'systemctl' && args[0] === 'list-units') return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory' };
            return run(cmd, args, opts);
        };
        json = JSON.parse((await host.cli('status', 'jobs', '--json')).out);
        assert.deepStrictEqual(json[0].workers.map((w) => [w.unit, w.health, w.restarts]), [['jobs-worker@.service', 'unknown', null]]);
        assert.match(json[0].workers[0].error, /Failed to connect to bus/);
        const r = await host.cli('status', 'jobs');
        assert.match(r.out, /workers\[jobs-worker@=unknown\]/);
    }),

    test('snapshot-and-partial: state, count and time come from one show; draining, partial and failed answers stay truthful', async () => {
        const host = jobsHost();
        host.addUnit('jobs-worker@f.service', { active: 'deactivating', sub: 'stop-sigterm', stateChange: at('2026-09-22T11:59:00Z') });
        host.addUnit('jobs-worker@g.service', { restarts: 2 });
        host.addUnit('jobs-worker@h.service', { restarts: 1 });
        intercept(host, async (cmd, args, opts, run) => {
            if (cmd !== 'systemctl') return undefined;
            // The list was taken a moment earlier, when every instance still ran.
            if (args[0] === 'list-units') { const r = await run(cmd, args, opts); return { ...r, stdout: r.stdout.replace(/ (?:failed|inactive|deactivating) \S+ /g, ' active running ') }; }
            // g answers in part (no NRestarts); h's systemctl fails after printing some properties.
            if (args[0] === 'show' && args[1] === 'jobs-worker@g.service') return { code: 0, stdout: 'LoadState=loaded\nActiveState=active\nSubState=running\n', stderr: '' };
            if (args[0] === 'show' && args[1] === 'jobs-worker@h.service') return { code: 1, stdout: 'LoadState=loaded\nActiveState=active\n', stderr: 'Failed to get properties: Connection timed out' };
            return undefined;
        });
        const json = JSON.parse((await host.cli('status', 'jobs', '--json')).out);
        assert.deepStrictEqual(json[0].workers.map((w) => [w.unit.replace(/^jobs-worker@|\.service$/g, ''), w.active, w.health, w.restarts]), [
            ['a', 'active', 'running', 0],
            ['b', 'active', 'restart-loop', 7],
            ['c', 'failed', 'failed', 0],
            ['d', 'inactive', 'stopped', 0],
            ['e', 'active', 'running', 4],
            ['f', 'deactivating', 'draining', 0],
            ['g', 'active', 'running', null],
            ['h', 'unknown', 'unknown', null],
        ]);
        assert.match(json[0].workers[7].error, /Connection timed out/);
        const r = await host.cli('status', 'jobs');
        assert.match(r.out, / jobs-worker@c=failed\(oom-kill since 2026-09-22 11:40 UTC\) jobs-worker@d=inactive /);
        assert.match(r.out, / jobs-worker@f=deactivating jobs-worker@g=active jobs-worker@h=unknown\]/);
        assert.strictEqual(workerHealth({ active: 'activating', sub: 'auto-restart-queued', restarts: null, stateChange: '' }, NOW).health, 'restart-loop');
        assert.strictEqual(workerHealth({ active: 'inactive', sub: 'dead', restarts: 5, result: 'success', stateChange: at('2026-09-22T11:59:00Z') }, NOW).health, 'stopped', 'an instance that exited is not a loop');
        assert.deepStrictEqual(stateChanges(host), []);
    }),

    test('bounded-status: a worker lookup that stalls is unknown within the bound, and its siblings keep their health', async () => {
        const host = jobsHost();
        const opts = [];
        intercept(host, (cmd, args, o) => {
            if (cmd === 'systemctl' && (args[0] === 'show' || args[0] === 'list-units') && /jobs-worker/.test(args[1] + args[args.length - 1])) opts.push(o);
            if (cmd === 'systemctl' && args[0] === 'show' && args[1] === 'jobs-worker@a.service') return new Promise(() => {});
            return undefined;
        });
        const rows = await within(2000, status(ctxOf(host, { workerLookupMs: 40 }), ['jobs']));
        assert.deepStrictEqual(rows[0].workers.map((w) => [w.unit, w.health]), [
            ['jobs-worker@a.service', 'unknown'],
            ['jobs-worker@b.service', 'restart-loop'],
            ['jobs-worker@c.service', 'failed'],
            ['jobs-worker@d.service', 'stopped'],
            ['jobs-worker@e.service', 'running'],
        ]);
        assert.match(rows[0].workers[0].error, /did not answer within 40 ms/);
        assert.deepStrictEqual(rows[0].units.map((u) => u.active), ['active']);
        // The real executor kills a systemctl that outlives the bound.
        assert.ok(opts.length >= 6 && opts.every((o) => o.timeoutMs === 40), JSON.stringify(opts));

        // A list that stalls is one unknown entry, and the rest of the row is still read.
        const host2 = jobsHost();
        intercept(host2, (cmd, args) => (cmd === 'systemctl' && args[0] === 'list-units' ? new Promise(() => {}) : undefined));
        const rows2 = await within(2000, status(ctxOf(host2, { workerLookupMs: 40 }), ['jobs']));
        assert.deepStrictEqual(rows2[0].workers.map((w) => [w.unit, w.health, w.restarts]), [['jobs-worker@.service', 'unknown', null]]);
        assert.match(rows2[0].workers[0].error, /did not answer within 40 ms/);
        assert.deepStrictEqual(rows2[0].units.map((u) => u.active), ['active']);
        // A systemctl the executor killed at the bound (exit 124) reads the same.
        const host3 = jobsHost();
        intercept(host3, (cmd, args) => (cmd === 'systemctl' && args[0] === 'show' && args[1] === 'jobs-worker@b.service' ? { code: 124, stdout: '', stderr: '' } : undefined));
        const rows3 = await status(ctxOf(host3), ['jobs']);
        assert.deepStrictEqual([rows3[0].workers[1].health, rows3[0].workers[1].restarts], ['unknown', null]);
        assert.match(rows3[0].workers[1].error, /did not answer within 5000 ms/);
    }),

    test('timezone-parity: a host in another time zone gives the same UTC time and the same loop', async () => {
        const utc = jobsHost();
        const berlin = jobsHost();
        // systemctl prints times in the zone it runs in: Europe/Berlin (CET, UTC+1) unless ovhost sets TZ=UTC.
        intercept(berlin, async (cmd, args, opts, run) => {
            if (cmd !== 'systemctl' || args[0] !== 'show' || (opts.env && opts.env.TZ === 'UTC')) return undefined;
            const r = await run(cmd, args, opts);
            return { ...r, stdout: r.stdout.replace(/^StateChangeTimestamp=\w+ (\S+) (\S+) UTC$/m, (l, d, t) => {
                const local = new Date(Date.parse(`${d}T${t}Z`) + 3600 * 1000).toISOString();
                return `StateChangeTimestamp=Tue ${local.slice(0, 10)} ${local.slice(11, 19)} CET`;
            }) };
        });
        const pick = (json) => json[0].workers.map((w) => [w.unit, w.health, w.restarts, w.result, w.since]);
        const a = JSON.parse((await utc.cli('status', 'jobs', '--json')).out);
        const b = JSON.parse((await berlin.cli('status', 'jobs', '--json')).out);
        assert.deepStrictEqual(pick(b), pick(a));
        assert.deepStrictEqual(pick(b)[1], ['jobs-worker@b.service', 'restart-loop', 7, null, '2026-09-22T11:58:30.000Z']);
        assert.match((await berlin.cli('status', 'jobs')).out, /jobs-worker@b=restart-loop\(7 restarts since 2026-09-22 11:58 UTC\)/);
    }),
]);
