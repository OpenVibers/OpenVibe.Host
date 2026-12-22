'use strict';
/**
 * `ovhost firewall check|apply|rollback` against the fake host: a policy without management access is refused,
 * the rollback is armed before any rule changes, and a policy the independent check cannot verify is rolled back.
 * ufw and the outside check are modelled here (host.onCommand); nothing reaches the real machine.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { main } = require('../lib/cli');

const SELF = '/usr/local/lib/openvibe-host/bin/ovhost';
const PROBE = '/usr/local/bin/ov-mgmt-probe';
const OLD_RULES = '### old user.rules\n';
const POLICY = '/root/policy.json';
const GOOD = { incoming: 'deny', allow: [{ port: 22, proto: 'tcp' }, { port: '80', proto: 'tcp' }, { port: '49152:65535', proto: 'udp' }] };

function cli(host, ...argv) {
    const lines = [];
    return main(argv, { exec: host.exec, out: (s) => lines.push(s), env: {}, selfPath: SELF })
        .then((code) => ({ code, out: lines.join('\n') }));
}

/** A host with ufw (inactive, old rules), the outside probe answering `probe`, and optionally a firewall block. */
function setup({ firewall = { verify: { argv: [PROBE, '203.0.113.7', '22'], as: 'ovcheck' }, recovery: 'the provider web console' }, probe = 0, ufwFails = null } = {}) {
    const host = scenario();
    if (firewall) {
        const doc = JSON.parse(host.read('/etc/openvibe/host.json'));
        doc.firewall = firewall;
        host.put('/etc/openvibe/host.json', JSON.stringify(doc), { mode: 0o640, owner: 'root' });
    }
    host.put('/etc/ufw/user.rules', OLD_RULES, { mode: 0o640, owner: 'root' });
    host.put('/etc/ufw/ufw.conf', 'ENABLED=no\n', { mode: 0o644, owner: 'root' });
    host.ufw = { active: false };
    host.onCommand = (cmd, args) => {
        if (cmd === PROBE) return { code: typeof probe === 'function' ? probe(host) : probe };
        if (cmd !== 'ufw') return undefined;
        if (ufwFails && ufwFails(args)) return { code: 1, stderr: 'ufw: error' };
        const a = args.join(' ');
        if (a === 'status') return { stdout: `Status: ${host.ufw.active ? 'active' : 'inactive'}\n` };
        if (a === '--force reset') { host.ufw.active = false; host.put('/etc/ufw/user.rules', '', { owner: 'root' }); }
        if (a === '--force enable') { host.ufw.active = true; host.put('/etc/ufw/user.rules', '### new\n', { owner: 'root' }); }
        if (a === 'disable') host.ufw.active = false;
        return {};
    };
    return host;
}

const ufwCalls = (host) => host.calls.filter((c) => c.cmd === 'ufw').map((c) => c.args.join(' '));
const changes = (host) => ufwCalls(host).filter((a) => a !== 'status');
const policy = (host, p) => host.put(POLICY, JSON.stringify(p), { mode: 0o600, owner: 'root' });

runTests([
    test('check refuses a policy that drops SSH, or keeps it only for an undeclared source', async () => {
        const host = setup();
        policy(host, { incoming: 'deny', allow: [{ port: 443, proto: 'tcp' }, { port: 22, proto: 'udp' }] });
        let r = await cli(host, 'firewall', 'check', POLICY);
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, /REFUSED: it drops management access \(22\/tcp\)/);
        policy(host, { incoming: 'deny', allow: [{ port: 22, proto: 'tcp', from: '198.51.100.0/24' }] });
        assert.strictEqual((await cli(host, 'firewall', 'check', POLICY)).code, 2);
        policy(host, { incoming: 'deny', allow: [{ port: '20:30', proto: 'tcp' }] });
        r = await cli(host, 'firewall', 'check', POLICY);
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /ufw allow proto tcp from any to any port 20:30/);
        assert.deepStrictEqual(changes(host), [], 'check changes nothing');
    }),

    test('apply refuses a policy without management access before touching anything', async () => {
        const host = setup();
        policy(host, { incoming: 'deny', allow: [{ port: 80, proto: 'tcp' }] });
        const r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, /drops management access .*nothing applied/);
        assert.deepStrictEqual(ufwCalls(host), []);
        assert.deepStrictEqual(host.systemdRuns, []);
    }),

    test('apply is off until the inventory declares an outside check, and refuses a loopback one', async () => {
        let host = setup({ firewall: null });
        policy(host, GOOD);
        let r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 1, r.out);
        assert.match(r.out, /no firewall.verify check/);
        assert.deepStrictEqual(ufwCalls(host), []);
        host = setup({ firewall: { verify: { argv: [PROBE, '127.0.0.1', '22'] } } });
        policy(host, GOOD);
        r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 1, r.out);
        assert.match(r.out, /another machine, not loopback/);
        assert.deepStrictEqual(ufwCalls(host), []);
    }),

    test('a verified policy stays: rollback armed first, then cancelled', async () => {
        const host = setup();
        policy(host, GOOD);
        const r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /applied and reached from outside/);
        assert.strictEqual(host.systemdRuns.length, 1);
        const run = host.systemdRuns[0];
        assert.match(run.unit, /^ovhost-firewall-rollback-/);
        assert.deepStrictEqual(run.argv, [SELF, 'firewall', 'rollback']);
        assert.ok(run.props.includes('RuntimeMaxSec=120'), 'the rollback unit is bounded');
        const armedAt = host.calls.findIndex((c) => c.cmd === 'systemd-run');
        const firstChange = host.calls.findIndex((c) => c.cmd === 'ufw' && c.args[0] !== 'status');
        assert.ok(armedAt >= 0 && armedAt < firstChange, 'armed before the first rule changes');
        assert.ok(changes(host).includes('allow proto tcp from any to any port 22'));
        const probe = host.calls.find((c) => c.cmd === PROBE);
        assert.strictEqual(probe.as, 'ovcheck');
        assert.ok(host.calls.some((c) => c.cmd === 'systemctl' && c.args[0] === 'stop' && c.args[1] === `${run.unit}.timer`));
        assert.strictEqual(host.read('/var/lib/openvibe-host/firewall/pending.json'), null);
        assert.strictEqual(host.ufw.active, true);
    }),

    test('a refused outside check rolls back to the previous rules and state', async () => {
        const host = setup({ probe: 1 });
        policy(host, GOOD);
        const r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /NOT verified \(the independent check could not reach the management port\); previous rules restored/);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_RULES);
        assert.strictEqual(host.ufw.active, false, 'ufw was inactive before, so it is disabled again');
        assert.strictEqual(host.read('/var/lib/openvibe-host/firewall/pending.json'), null);
    }),

    test('an observer that cannot answer is not called a host failure, and still rolls back', async () => {
        const host = setup({ probe: 255 });
        policy(host, GOOD);
        const r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /gave no answer \(the observer, not the host, may be at fault\)/);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_RULES);
    }),

    test('no rule changes when the rollback cannot be armed', async () => {
        const host = setup();
        host.onSystemdRun = () => ({ code: 1, stderr: 'Failed to start transient timer unit' });
        policy(host, GOOD);
        const r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 1, r.out);
        assert.match(r.out, /could not arm the automatic rollback/);
        assert.deepStrictEqual(changes(host), []);
        assert.strictEqual(host.read('/var/lib/openvibe-host/firewall/pending.json'), null);
    }),

    test('a failed rollback is manual intervention: the timer stays armed and names the recovery path', async () => {
        let broken = true;
        const host = setup({ probe: 1, ufwFails: (args) => broken && args[0] === 'disable' });
        policy(host, GOOD);
        const r = await cli(host, 'firewall', 'apply', POLICY);
        assert.strictEqual(r.code, 4, r.out);
        assert.match(r.out, /MANUAL INTERVENTION.*ovhost-firewall-rollback-\S+\.timer retries it; else use the provider web console/);
        assert.ok(!host.calls.some((c) => c.cmd === 'systemctl' && c.args[0] === 'stop'), 'the armed rollback is kept');
        assert.notStrictEqual(host.read('/var/lib/openvibe-host/firewall/pending.json'), null);
        broken = false;
        const again = await cli(host, 'firewall', 'rollback');
        assert.strictEqual(again.code, 0, again.out);
        assert.match(again.out, /previous rules restored/);
        assert.strictEqual(host.ufw.active, false);
        assert.strictEqual((await cli(host, 'firewall', 'rollback')).out, 'firewall: nothing pending');
    }),
]);
