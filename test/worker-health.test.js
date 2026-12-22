'use strict';
/**
 * Worker health in `ovhost status`: each worker instance carries systemd's own answer, so a restart loop,
 * a failure class and a failed lookup are shown apart from a worker that runs or one that drained and
 * exited, and nothing is started, stopped or restarted to find out.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { workerHealth, parseSystemdTime, needsAttention } = require('../lib/worker-health');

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
]);
