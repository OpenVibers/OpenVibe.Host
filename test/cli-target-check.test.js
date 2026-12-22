'use strict';
const assert = require('assert');
const { scenario, push, test, runTests } = require('./helpers');
const releases = require('../lib/releases');

// plan/deploy/rollback refuse what they would otherwise ignore: an unknown option, a second service, a
// --ready-timeout that is not a number of seconds. The refusal comes before the lock, a fetch or a restart.
async function refused(host, argv, pattern) {
    const before = host.calls.length;
    const head = host.repo('live').head;
    const r = await host.cli(...argv);
    assert.strictEqual(r.code, 1, `${argv.join(' ')}: ${r.out}`);
    assert.match(r.out, pattern);
    assert.match(r.out, /nothing was done/);
    assert.deepStrictEqual(host.calls.slice(before), [], `${argv.join(' ')} ran something`);
    assert.deepStrictEqual(host.deployLockEvents, [], `${argv.join(' ')} took the deploy lock`);
    assert.strictEqual(host.repo('live').head, head);
}

runTests([
    test('deploy refuses an option it does not take, before the lock, a fetch or a restart', async () => {
        const host = scenario();
        push(host, 'live', { 'server/index.js': 'console.log(2);' }, 'server change');
        await refused(host, ['deploy', 'live', '--wait-idel'], /deploy does not take --wait-idel;.*--wait-idle/);
        await refused(host, ['deploy', 'live', '--dry-run'], /does not take --dry-run;.*ovhost plan <service>/);
        await refused(host, ['deploy', 'live', '--pr', '642'], /does not take --pr;/);
        await refused(host, ['rollback', 'live', '--prepare-only'], /rollback does not take --prepare-only;/);
        await refused(host, ['plan', 'live', '--force'], /plan does not take --force;/);
        assert.deepStrictEqual(host.restarts(), []);
        assert.deepStrictEqual(await releases.list(host.exec, host.inv, 'live'), []);
    }),

    test('deploy takes one service: a second one is refused, not silently left behind', async () => {
        const host = scenario();
        push(host, 'live', { 'server/index.js': 'console.log(2);' }, 'server change');
        await refused(host, ['deploy', 'live', 'media'], /deploy takes one service, not 2 \(live media\).*once per service/);
        await refused(host, ['rollback', 'live', 'media'], /rollback takes one service/);
        assert.deepStrictEqual(host.restarts(), []);
    }),

    test('--ready-timeout must be whole seconds from 1 to 3600', async () => {
        const host = scenario();
        push(host, 'live', { 'server/index.js': 'console.log(2);' }, 'server change');
        for (const v of ['abc', '-5', '0', '1.5', '3601', '']) {
            await refused(host, ['deploy', 'live', '--ready-timeout', v], /--ready-timeout must be a whole number of seconds from 1 to 3600/);
        }
        const r = await host.cli('deploy', 'live', '--ready-timeout', '30', '--json');
        assert.strictEqual(r.code, 0, r.out);
    }),

    test('an unknown service is refused and nothing runs; known options still deploy', async () => {
        const host = scenario();
        const to = push(host, 'live', { 'server/index.js': 'console.log(2);' }, 'server change');
        const before = host.calls.length;
        const u = await host.cli('deploy', 'livee', '--wait-idle');
        assert.strictEqual(u.code, 1, u.out);
        assert.match(u.out, /unknown service "livee"/);
        assert.deepStrictEqual(host.calls.slice(before).filter((c) => ['git', 'systemctl', 'flock'].includes(c.cmd)), []);
        const r = await host.cli('deploy', 'live', '--wait-idle', '--no-announce', '--json');
        assert.strictEqual(r.code, 0, r.out);
        assert.strictEqual(host.repo('live').head, to);
        assert.deepStrictEqual(host.restarts(), ['openvibe-live.service']);
    }),
]);
