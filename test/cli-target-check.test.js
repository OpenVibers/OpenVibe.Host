'use strict';
const assert = require('assert');
const { scenario, push, test, runTests } = require('./helpers');
const releases = require('../lib/releases');
const { liveHost } = require('./strategy-hosts');

// Every executor method main() reaches (the inventory read, the lock file, git, systemctl), by name.
function watch(host) {
    const touched = [];
    const real = host.exec;
    host.exec = new Proxy(real, {
        get(target, name) {
            const v = target[name];
            if (typeof v !== 'function') return v;
            return (...args) => { touched.push(String(name)); return v.apply(target, args); };
        },
    });
    return touched;
}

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
    test('value-switch-and-target: a switch given a value, a missing or blank value, a blank service or an invalid target is refused before the inventory', async () => {
        const host = scenario();
        const first = push(host, 'live', { 'server/index.js': 'console.log(2);' }, 'server change');
        assert.strictEqual((await host.cli('deploy', 'live', '--json')).code, 0);
        push(host, 'live', { 'server/index.js': 'console.log(3);' }, 'another change');
        const records = (await releases.list(host.exec, host.inv, 'live')).length;
        const touched = watch(host);
        const cases = [
            // An explicit "off" used to turn the switch on: --force=false forced, --no-fetch=false skipped the fetch.
            [['deploy', 'live', '--force=false'], /--force=false: a switch takes no value; leave it out to keep it off/],
            [['deploy', 'live', '--wait-idle=0', '--no-announce=no'], /--wait-idle=0, --no-announce=no: these are switches and take no value/],
            [['plan', 'live', '--no-fetch=false'], /--no-fetch=false: a switch takes no value/],
            [['rollback', 'live', '--json=false'], /--json=false: a switch takes no value/],
            // A value flag that took the next option as its value, or got none.
            [['deploy', 'live', '--to', '--force'], /--to "--force" is not a sha or ref name \(--to needs a value; --force is an option\)/],
            [['deploy', 'live', '--events-env', '--no-announce'], /--events-env needs a value, not the option --no-announce/],
            [['deploy', 'live', '--inventory='], /--inventory needs a value, not a blank one/],
            [['deploy', 'live', '--to'], /--to needs a value/],
            // A blank target used to mean the default one: a rollback went to the previous release.
            [['rollback', 'live', '--to='], /--to "" is not a sha or ref name or release id \(--to needs a value; a blank one is not the default target\)/],
            [['rollback', 'live', '--to', '  '], /--to "  " is not a sha or ref name or release id/],
            [['deploy', 'live', '--to='], /--to "" is not a sha or ref name/],
            [['plan', 'live', '--to='], /--to "" is not a sha or ref name/],
            [['rollback', 'live', '--to', 'not a release'], /--to "not a release" is not a sha or ref name or release id/],
            [['rollback', 'live', '--to', '../releases/x'], /is not a sha or ref name or release id/],
            // A blank or malformed service.
            [['deploy', ''], /deploy needs a <service>; nothing was done/],
            [['rollback', '  '], /rollback needs a <service>; nothing was done/],
            [['deploy', 'Live'], /"Live" is not a service id/],
        ];
        for (const [argv, pattern] of cases) {
            touched.length = 0;
            const r = await host.cli(...argv);
            assert.strictEqual(r.code, 1, `${JSON.stringify(argv)}: ${r.out}`);
            assert.match(r.out, pattern, JSON.stringify(argv));
            assert.deepStrictEqual(touched, [], `${JSON.stringify(argv)} reached the executor`);
        }
        assert.strictEqual(host.repo('live').head, first);
        assert.deepStrictEqual(host.deployLockEvents.filter((e) => e.startsWith('acquire')), ['acquire:live']);
        assert.strictEqual((await releases.list(host.exec, host.inv, 'live')).length, records);
        // An in-place rollback to a commit the checkout does not have is refused before the lock and the release log.
        touched.length = 0;
        const gone = await host.cli('rollback', 'live', '--to', 'deadbeefdeadbeef');
        assert.strictEqual(gone.code, 1, gone.out);
        assert.match(gone.out, /commit deadbeefdeadbeef is not in/);
        assert.ok(!touched.includes('createExclusive'), 'took the service lock');
        assert.strictEqual((await releases.list(host.exec, host.inv, 'live')).length, records);
        // A library caller's blank target is not "the previous release" either.
        const lib = require('../lib');
        const ctx = { exec: host.exec, inv: host.inv, log: () => {} };
        for (const to of ['', ' ']) {
            touched.length = 0;
            await assert.rejects(lib.rollback(ctx, 'live', { to }), (e) => e.exitCode === 1 && /is not a sha or ref name/.test(e.message));
            await assert.rejects(lib.deploy(ctx, 'live', { to }), (e) => e.exitCode === 1 && /is not a sha or ref name/.test(e.message));
            assert.ok(!touched.includes('createExclusive'), `to=${JSON.stringify(to)}: took the service lock`);
        }
        assert.strictEqual(host.repo('live').head, first);
        assert.strictEqual((await releases.list(host.exec, host.inv, 'live')).length, records);
        // The plain forms still work.
        const ok = await host.cli('deploy', 'live', '--force', '--no-announce', '--json');
        assert.strictEqual(ok.code, 0, ok.out);
    }),

    test('value-switch-and-target: a release-layout rollback to an invalid or missing release is refused before the lock', async () => {
        const host = await liveHost();
        const before = (await releases.list(host.exec, host.inv, 'live')).length;
        const touched = watch(host);
        for (const [to, pattern] of [['a/b', /"a\/b" is not a release id or sha/], ['20990101-000000-deadbeef', /no release 20990101-000000-deadbeef in/]]) {
            touched.length = 0;
            const r = await host.cli('rollback', 'live', '--to', to);
            assert.strictEqual(r.code, 1, r.out);
            assert.match(r.out, pattern);
            assert.ok(!touched.includes('createExclusive'), `${to}: took the service lock`);
            assert.deepStrictEqual(host.deployLockEvents, [], `${to}: took the host deploy lock`);
            assert.strictEqual(host.current(), host.firstRelease);
            assert.strictEqual((await releases.list(host.exec, host.inv, 'live')).length, before, `${to}: wrote a release record`);
        }
    }),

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
