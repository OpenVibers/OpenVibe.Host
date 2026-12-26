'use strict';
/**
 * `ovhost firewall check|apply|rollback|status` against the fake host: a policy without management access is
 * refused, everything that can refuse is checked before the first effect, the rollback is armed (bound to its
 * revision) before any rule changes, a change stays only when the live firewall is the applied revision and was
 * reached from outside before the deadline, and its fate is one decision that a late timer cannot overturn.
 * ufw (files, the loaded rules, `status verbose`) and the outside check are modelled here (host.onCommand);
 * nothing reaches the real machine.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { main } = require('../lib/cli');

const SELF = '/usr/local/lib/openvibe-host/bin/ovhost';
const PROBE = '/usr/local/bin/ov-mgmt-probe';
const POLICY = '/root/policy.json';
const STATE = '/var/lib/openvibe-host/firewall';
const PENDING = `${STATE}/pending.json`;
const METRICS = '/var/lib/prometheus/node-exporter/openvibe_firewall.prom';
const GOOD = { incoming: 'deny', allow: [{ port: 22, proto: 'tcp' }, { port: '80', proto: 'tcp' }, { port: '49152:65535', proto: 'udp' }] };
const FIREWALL = { verify: { argv: [PROBE, '203.0.113.7', '22'], as: 'ovcheck' }, recovery: 'the provider web console' };
// ufw's files in this model hold JSON: the defaults and [port, proto, from] rows.
const rules = (incoming, outgoing, rows) => JSON.stringify({ incoming, outgoing, rows });
const OLD_INACTIVE = rules('deny', 'allow', [['22', 'tcp', 'any']]);
const OLD_ACTIVE = rules('deny', 'allow', [['22', 'tcp', 'any'], ['443', 'tcp', 'any']]);

function cli(host, argv, { exec = host.exec, env = {} } = {}) {
    const lines = [];
    return main(argv, { exec, out: (s) => lines.push(s), env, selfPath: SELF })
        .then((code) => ({ code, out: lines.join('\n') }));
}

function render(st) {
    if (!st.active) return 'Status: inactive\n';
    const loaded = JSON.parse(st.loaded);
    const row = (to, from) => `${to.padEnd(27)}ALLOW IN    ${from}`;
    const v4 = loaded.rows.map(([port, p, from]) => row(`${port}/${p}`, from === 'any' ? 'Anywhere' : from));
    const v6 = loaded.rows.filter((r) => r[2] === 'any').map(([port, p]) => row(`${port}/${p} (v6)`, 'Anywhere (v6)'));
    return ['Status: active', 'Logging: on (low)', `Default: ${loaded.incoming} (incoming), ${loaded.outgoing} (outgoing), disabled (routed)`, 'New profiles: skip', '',
        'To                         Action      From', '--                         ------      ----', ...v4, ...v6, ''].join('\n');
}

/**
 * A host with ufw (its files, whether it is active and the rules it has loaded, like the kernel's), the outside
 * probe answering `probe` (a number, or a function of the host), and optionally a firewall block.
 * `onEnable(host)` runs after `ufw --force enable` loads the files (a stray rule, say).
 */
function setup({ firewall = FIREWALL, probe = 0, ufwFails = null, active = false, onEnable = null } = {}) {
    const host = scenario();
    if (firewall) {
        const doc = JSON.parse(host.read('/etc/openvibe/host.json'));
        doc.firewall = firewall;
        host.put('/etc/openvibe/host.json', JSON.stringify(doc), { mode: 0o640, owner: 'root' });
    }
    host.put(SELF, '#!/usr/bin/env node\n', { mode: 0o755, owner: 'root' });
    host.put(PROBE, '#!/bin/sh\n', { mode: 0o755, owner: 'root' });
    host.ensureDir('/var/lib/prometheus/node-exporter');
    const old = active ? OLD_ACTIVE : OLD_INACTIVE;
    host.put('/etc/ufw/user.rules', old, { mode: 0o640, owner: 'root' });
    host.put('/etc/ufw/ufw.conf', `ENABLED=${active ? 'yes' : 'no'}\n`, { mode: 0o644, owner: 'root' });
    host.put('/etc/default/ufw', 'IPV6=yes\n', { mode: 0o644, owner: 'root' });
    host.ufw = { active, loaded: old };
    const file = () => JSON.parse(host.read('/etc/ufw/user.rules'));
    const save = (st) => host.put('/etc/ufw/user.rules', JSON.stringify(st), { mode: 0o640, owner: 'root' });
    host.onCommand = (cmd, args) => {
        if (cmd === PROBE) return { code: typeof probe === 'function' ? probe(host) : probe };
        if (cmd !== 'ufw') return undefined;
        if (ufwFails && ufwFails(args)) return { code: 1, stderr: 'ufw: error' };
        const a = args.join(' ');
        if (a === 'status verbose' || a === 'status') return { stdout: render(host.ufw) };
        if (a === '--force reset') {
            host.ufw.active = false;
            save({ incoming: 'deny', outgoing: 'allow', rows: [] });
            host.put('/etc/ufw/user6.rules', '### reset\n', { mode: 0o640, owner: 'root' });
            host.put('/etc/ufw/ufw.conf', 'ENABLED=no\n', { mode: 0o640, owner: 'root' });
        } else if (args[0] === 'default') {
            const st = file(); st[args[2]] = args[1]; save(st);
        } else if (args[0] === 'allow') {
            const st = file(); st.rows.push([args[8], args[2], args[4]]); save(st);
        } else if (a === '--force enable') {
            host.ufw.active = true; host.ufw.loaded = host.read('/etc/ufw/user.rules');
            host.put('/etc/ufw/ufw.conf', 'ENABLED=yes\n', { mode: 0o640, owner: 'root' });
            if (onEnable) onEnable(host);
        } else if (a === 'disable') {
            host.ufw.active = false;
            host.put('/etc/ufw/ufw.conf', 'ENABLED=no\n', { mode: 0o640, owner: 'root' });
        } else if (a === 'reload') {
            // Real ufw: an inactive firewall is not reloaded, and that is still exit 0.
            if (!host.ufw.active) return { stdout: 'Firewall not enabled (skipping reload)\n' };
            host.ufw.loaded = host.read('/etc/ufw/user.rules');
        }
        return {};
    };
    return host;
}

const ufwCalls = (host) => host.calls.filter((c) => c.cmd === 'ufw').map((c) => c.args.join(' '));
const changes = (host) => ufwCalls(host).filter((a) => !a.startsWith('status'));
const policy = (host, p) => host.put(POLICY, JSON.stringify(p), { mode: 0o600, owner: 'root' });
const loadedRows = (host) => JSON.parse(host.ufw.loaded).rows.map((r) => r.join('/'));
const json = (host, p) => JSON.parse(host.read(p));
/** What the armed timer would run, run now: the argv systemd-run was given. */
const fireTimer = (host, run) => cli(host, run.argv.slice(1));
/** An executor that does `before` the moment the outside check starts (the timer firing during it, say). */
const duringCheck = (host, before) => ({ ...host.exec, run: async (cmd, args, opts) => { if (cmd === PROBE) await before(); return host.exec.run(cmd, args, opts); } });
/**
 * An apply session that is lost at `where(cmd, args)` (its SSH cut by the new rules, say): that call never
 * returns. `reached` resolves when it got there. A lost process's flock is freed by the kernel, so its lock is
 * nobody's.
 */
function lostAt(host, { run = () => false, write = () => false } = {}) {
    let arrived;
    const reached = new Promise((resolve) => { arrived = resolve; });
    const never = () => { arrived(); return new Promise(() => {}); };
    const exec = {
        ...host.exec,
        run: (cmd, args, opts) => (run(cmd, args) ? never() : host.exec.run(cmd, args, opts)),
        writeFile: (p, ...rest) => (write(p) ? never() : host.exec.writeFile(p, ...rest)),
        acquireDeployLock: async () => ({ release: async () => {} }),
    };
    return { exec, reached };
}
/**
 * Real ufw: enable, disable and reload rebuild the chains over several moments, and another ufw run meanwhile
 * fails (the xtables lock) or reads half-built chains. Both callers share this executor.
 */
function slowUfw(host) {
    let busy = false;
    return {
        ...host.exec,
        run: async (cmd, args, opts) => {
            if (cmd !== 'ufw') return host.exec.run(cmd, args, opts);
            if (busy) return { code: 1, signal: null, stdout: '', stderr: 'Another app is currently holding the xtables lock' };
            if (!['enable', 'disable', 'reload'].includes(args[args.length - 1])) return host.exec.run(cmd, args, opts);
            busy = true;
            try {
                for (let i = 0; i < 5; i += 1) await new Promise(setImmediate);
                return await host.exec.run(cmd, args, opts);
            } finally { busy = false; }
        },
    };
}

runTests([
    test('check refuses a policy that drops SSH, or keeps it only for an undeclared source', async () => {
        const host = setup();
        policy(host, { incoming: 'deny', allow: [{ port: 443, proto: 'tcp' }, { port: 22, proto: 'udp' }] });
        let r = await cli(host, ['firewall', 'check', POLICY]);
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, /REFUSED: it drops management access \(22\/tcp\)/);
        policy(host, { incoming: 'deny', allow: [{ port: 22, proto: 'tcp', from: '198.51.100.0/24' }] });
        assert.strictEqual((await cli(host, ['firewall', 'check', POLICY])).code, 2);
        policy(host, { incoming: 'deny', allow: [{ port: '20:30', proto: 'tcp' }] });
        r = await cli(host, ['firewall', 'check', POLICY]);
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /ufw allow proto tcp from any to any port 20:30/);
        assert.deepStrictEqual(changes(host), [], 'check changes nothing');
    }),

    test('apply refuses a policy without management access before touching anything', async () => {
        const host = setup();
        policy(host, { incoming: 'deny', allow: [{ port: 80, proto: 'tcp' }] });
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, /drops management access .*nothing applied/);
        assert.deepStrictEqual(ufwCalls(host), []);
        assert.deepStrictEqual(host.systemdRuns, []);
    }),

    test('apply is off until the inventory declares an outside check, and refuses a loopback one', async () => {
        let host = setup({ firewall: null });
        policy(host, GOOD);
        let r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 1, r.out);
        assert.match(r.out, /no firewall.verify check/);
        assert.deepStrictEqual(ufwCalls(host), []);
        for (const target of ['127.0.0.1', '0.0.0.0', '::1']) {
            host = setup({ firewall: { verify: { argv: [PROBE, target, '22'] } } });
            policy(host, GOOD);
            r = await cli(host, ['firewall', 'apply', POLICY]);
            assert.strictEqual(r.code, 1, `${target}: ${r.out}`);
            assert.match(r.out, /another machine, not loopback/);
            assert.deepStrictEqual(ufwCalls(host), []);
        }
    }),

    test('validate before effects: an ignored key, a deadline the check cannot meet, a missing probe or a bad source refuse with nothing touched', async () => {
        const cases = [
            [{ policy: { ...GOOD, deny: [{ port: 3306, proto: 'tcp' }] } }, 2, /the policy: unknown key deny/],
            [{ policy: { incoming: 'deny', allow: [{ port: 22, proto: 'tcp' }, { port: 5432, proto: 'tcp', to: '10.0.0.5' }] } }, 2, /allow\[1\]: unknown key to/],
            [{ firewall: { ...FIREWALL, confirmSeconds: 30, verify: { ...FIREWALL.verify, timeoutSeconds: 20 } } }, 1, /confirmSeconds \(30\) must be at least firewall.verify.timeoutSeconds \+ 30 \(50\)/],
            [{ firewall: { ...FIREWALL, confirmSeconds: 5 } }, 1, /confirmSeconds must be a whole number from 30 to 1800/],
            [{ firewall: { ...FIREWALL, management: [{ port: 22, proto: 'tcp', from: ['office'] }] } }, 1, /management\[0\].from must be a list of addresses/],
            [{ firewall: { ...FIREWALL, verify: { ...FIREWALL.verify, as: 'root; true' } } }, 1, /verify.as must be a user name/],
            [{ noProbe: true }, 1, /ov-mgmt-probe does not exist: nothing applied/],
            [{ noSelf: true }, 1, /not an absolute path to ovhost: nothing applied/],
        ];
        for (const [c, code, re] of cases) {
            const host = setup(c.firewall ? { firewall: c.firewall } : {});
            if (c.noProbe) host.files.delete(PROBE);
            if (c.noSelf) host.files.delete(SELF);
            policy(host, c.policy || GOOD);
            const r = await cli(host, ['firewall', 'apply', POLICY]);
            assert.strictEqual(r.code, code, `${re}: ${r.out}`);
            assert.match(r.out, re);
            assert.deepStrictEqual(changes(host), [], `${re}: no rule changed`);
            assert.deepStrictEqual(host.systemdRuns, [], `${re}: nothing armed`);
            assert.strictEqual(host.read(PENDING), null, `${re}: no snapshot`);
        }
    }),

    test('verified-vs-unproven: a verified revision stays, its rollback armed first, bound to it, and the decision recorded', async () => {
        const host = setup();
        policy(host, GOOD);
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /applied and reached from outside/);
        assert.strictEqual(host.systemdRuns.length, 1);
        const run = host.systemdRuns[0];
        const id = run.unit.replace(/^ovhost-firewall-rollback-/, '');
        assert.match(id, /^\d{8}T\d{6}-[0-9a-f]{8}-[0-9a-f]{8}$/);
        assert.deepStrictEqual(run.argv, [SELF, 'firewall', 'rollback', '--id', id, '--inventory', '/etc/openvibe/host.json'], 'the timer restores only its own revision, from the inventory apply used');
        assert.ok(run.props.includes('RuntimeMaxSec=120'), 'the rollback unit is bounded');
        const arm = host.calls.find((c) => c.cmd === 'systemd-run');
        assert.ok(arm.args.includes('--on-active=180s') && arm.args.includes('--on-unit-active=60s'), 'armed for the deadline, then retried every minute');
        const armedAt = host.calls.indexOf(arm);
        const firstChange = host.calls.findIndex((c) => c.cmd === 'ufw' && !c.args[0].startsWith('status'));
        assert.ok(armedAt >= 0 && armedAt < firstChange, 'armed before the first rule changes');
        assert.deepStrictEqual(loadedRows(host), ['22/tcp/any', '80/tcp/any', '49152:65535/udp/any']);
        assert.strictEqual(host.calls.find((c) => c.cmd === PROBE).as, 'ovcheck');
        const decision = json(host, `${STATE}/decision-${id}.json`);
        assert.strictEqual(decision.decision, 'keep');
        assert.strictEqual(decision.by, 'apply');
        assert.match(decision.reason, new RegExp(`revision ${json(host, `${STATE}/last.json`).revision}`));
        assert.strictEqual(json(host, `${STATE}/last.json`).outcome, 'applied');
        assert.strictEqual(host.read(PENDING), null);
        assert.match(host.read(METRICS), /^openvibe_firewall_change_pending 0$/m);
        assert.match(host.read(METRICS), /^openvibe_firewall_restore_failed 0$/m);
        // The timer, should it still fire, finds the change kept and leaves it.
        const late = await fireTimer(host, run);
        assert.strictEqual(late.code, 0, late.out);
        assert.deepStrictEqual(loadedRows(host), ['22/tcp/any', '80/tcp/any', '49152:65535/udp/any']);
    }),

    test('verified-vs-unproven: a reached port proves nothing when the live firewall is not the applied revision, or changed during the check', async () => {
        // ufw reported success, but the loaded rules carry one the policy does not.
        let host = setup({ onEnable: (h) => { const st = JSON.parse(h.ufw.loaded); st.rows.push(['8080', 'tcp', 'any']); h.ufw.loaded = JSON.stringify(st); } });
        policy(host, GOOD);
        let r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /NOT verified \(the live firewall is not revision [0-9a-f]{12} \(the live firewall holds|the live rules are not/);
        assert.ok(!host.calls.some((c) => c.cmd === PROBE), 'no check is run against a firewall that is not the revision');
        assert.strictEqual(host.ufw.active, false);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_INACTIVE);
        // The defaults did not take.
        host = setup({ onEnable: (h) => { const st = JSON.parse(h.ufw.loaded); st.incoming = 'allow'; h.ufw.loaded = JSON.stringify(st); } });
        policy(host, GOOD);
        r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /live defaults are allow incoming/);
        // The check reached the port, but the rules it reached were replaced while it ran.
        host = setup({ probe: (h) => { h.ufw.loaded = rules('deny', 'allow', [['22', 'tcp', 'any']]); return 0; } });
        policy(host, GOOD);
        r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /the firewall changed while the independent check ran/);
        assert.strictEqual(json(host, `${STATE}/last.json`).outcome, 'rolled back');
    }),

    test('a refused outside check rolls back to the previous rules, state, file modes and files that were absent', async () => {
        const host = setup({ probe: 1 });
        policy(host, GOOD);
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /NOT verified \(the independent check could not reach the management port\); previous rules restored/);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_INACTIVE);
        assert.strictEqual(host.read('/etc/ufw/ufw.conf'), 'ENABLED=no\n');
        assert.strictEqual(host.files.get('/etc/ufw/ufw.conf').mode, 0o644, 'the file mode comes back too');
        assert.strictEqual(host.read('/etc/ufw/user6.rules'), null, 'a file the reset created is removed');
        assert.strictEqual(host.ufw.active, false, 'ufw was inactive before, so it is disabled again');
        assert.strictEqual(host.read(PENDING), null);
        assert.ok(host.calls.some((c) => c.cmd === 'systemctl' && c.args[0] === 'stop' && /^ovhost-firewall-rollback-/.test(c.args[1])), 'the timer is not needed any more');
    }),

    test('an active firewall comes back active with its rules (ufw reload skips an inactive one)', async () => {
        // The change fails half-way: the reset has already disabled ufw.
        const host = setup({ active: true, ufwFails: (args) => args[0] === 'allow' && args[8] === '80' });
        policy(host, GOOD);
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /ufw allow proto tcp from any to any port 80 failed/);
        assert.strictEqual(host.ufw.active, true, 'active again');
        assert.deepStrictEqual(loadedRows(host), ['22/tcp/any', '443/tcp/any'], 'with the rules it had');
        assert.strictEqual(host.read('/etc/ufw/ufw.conf'), 'ENABLED=yes\n');
    }),

    test('an observer that cannot answer is not called a host failure, and still rolls back', async () => {
        const host = setup({ probe: 255 });
        policy(host, GOOD);
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /gave no answer \(the observer, not the host, may be at fault\)/);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_INACTIVE);
    }),

    test('no rule changes when the rollback cannot be armed', async () => {
        const host = setup();
        host.onSystemdRun = () => ({ code: 1, stderr: 'Failed to start transient timer unit' });
        policy(host, GOOD);
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 1, r.out);
        assert.match(r.out, /could not arm the automatic rollback/);
        assert.deepStrictEqual(changes(host), []);
        assert.strictEqual(host.read(PENDING), null);
    }),

    test('deadline-and-restore-failure: a check that answers after the deadline does not keep the change', async () => {
        const host = setup({ probe: (h) => { h.advance(181 * 1000); return 0; } });
        policy(host, GOOD);
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /verified only after the 180 s deadline/);
        assert.strictEqual(host.ufw.active, false);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_INACTIVE);
    }),

    test('deadline-and-restore-failure: the timer firing during the check decides; apply does not then claim the change', async () => {
        const host = setup();
        policy(host, GOOD);
        let timer = null;
        const exec = duringCheck(host, async () => { timer = await fireTimer(host, host.systemdRuns[0]); });
        const r = await cli(host, ['firewall', 'apply', POLICY], { exec });
        assert.strictEqual(timer.code, 0, timer.out);
        assert.match(timer.out, /previous rules restored/);
        assert.strictEqual(r.code, 3, r.out);
        assert.doesNotMatch(r.out, /applied and reached/);
        assert.strictEqual(host.ufw.active, false, 'the old (inactive) firewall stays');
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_INACTIVE);
        const id = host.systemdRuns[0].unit.replace(/^ovhost-firewall-rollback-/, '');
        assert.strictEqual(json(host, `${STATE}/decision-${id}.json`).decision, 'restore');
        assert.strictEqual(json(host, `${STATE}/decision-${id}.json`).by, 'timer');
    }),

    test('deadline-and-restore-failure: a late timer of an earlier revision leaves the pending one alone', async () => {
        const host = setup();
        policy(host, GOOD);
        assert.strictEqual((await cli(host, ['firewall', 'apply', POLICY])).code, 0);
        const first = host.systemdRuns[0];
        policy(host, { ...GOOD, allow: [...GOOD.allow, { port: 443, proto: 'tcp' }] });
        let late = null;
        const exec = duringCheck(host, async () => { late = await fireTimer(host, first); });
        const r = await cli(host, ['firewall', 'apply', POLICY], { exec });
        assert.strictEqual(late.code, 0, late.out);
        assert.match(late.out, /is no longer pending .*left alone/);
        assert.strictEqual(r.code, 0, r.out);
        assert.ok(loadedRows(host).includes('443/tcp/any'), 'the second revision is the one in force');
    }),

    test('deadline-and-restore-failure: a failed restore is durable, pages, keeps the retrying timer, and recovers', async () => {
        let broken = true;
        const host = setup({ probe: 1, ufwFails: (args) => broken && args[0] === 'disable' });
        policy(host, GOOD);
        const r = await cli(host, ['firewall', 'apply', POLICY]);
        assert.strictEqual(r.code, 4, r.out);
        assert.match(r.out, /MANUAL INTERVENTION.*ovhost-firewall-rollback-\S+\.timer retries it every minute; else use the provider web console/);
        assert.ok(!host.calls.some((c) => c.cmd === 'systemctl' && c.args[0] === 'stop'), 'the armed rollback is kept');
        assert.notStrictEqual(host.read(PENDING), null, 'the snapshot is kept');
        const last = json(host, `${STATE}/last.json`);
        assert.strictEqual(last.outcome, 'restore failed');
        assert.match(last.error, /ufw disable failed/);
        assert.strictEqual(last.recovery, 'the provider web console');
        assert.match(host.read(`${STATE}/history.jsonl`), /"outcome":"restore failed"/);
        assert.match(host.read(METRICS), /^openvibe_firewall_restore_failed 1$/m);
        const st = await cli(host, ['firewall', 'status']);
        assert.strictEqual(st.code, 4, st.out);
        assert.match(st.out, /MANUAL INTERVENTION: the previous rules are not back/);
        // The timer's own retry fails the same way, and says so.
        const retry = await fireTimer(host, host.systemdRuns[0]);
        assert.strictEqual(retry.code, 4, retry.out);
        broken = false;
        const again = await fireTimer(host, host.systemdRuns[0]);
        assert.strictEqual(again.code, 0, again.out);
        assert.match(again.out, /previous rules restored/);
        assert.strictEqual(host.ufw.active, false);
        assert.match(host.read(METRICS), /^openvibe_firewall_restore_failed 0$/m);
        assert.strictEqual(json(host, `${STATE}/last.json`).outcome, 'rolled back');
        assert.strictEqual((await cli(host, ['firewall', 'status'])).code, 0);
        assert.strictEqual((await cli(host, ['firewall', 'rollback'])).out, 'firewall: nothing pending');
    }),

    test('lost-session: the timer restores from the inventory OVHOST_INVENTORY chose, though systemd gives it no environment', async () => {
        const host = setup();
        const doc = JSON.parse(host.read('/etc/openvibe/host.json'));
        doc.stateDir = '/var/lib/openvibe-host-b';
        host.put('/etc/openvibe/host-b.json', JSON.stringify(doc), { mode: 0o640, owner: 'root' });
        policy(host, GOOD);
        // The new rules cut the session while the check runs: apply never hears back.
        const lost = lostAt(host, { run: (cmd) => cmd === PROBE });
        cli(host, ['firewall', 'apply', POLICY], { exec: lost.exec, env: { OVHOST_INVENTORY: '/etc/openvibe/host-b.json' } });
        await lost.reached;
        assert.notStrictEqual(host.read('/var/lib/openvibe-host-b/firewall/pending.json'), null, 'the snapshot is under the chosen stateDir');
        const run = host.systemdRuns[0];
        assert.deepStrictEqual(run.argv.slice(-2), ['--inventory', '/etc/openvibe/host-b.json'], 'the timer is told the inventory apply used');
        const t = await fireTimer(host, run);
        assert.strictEqual(t.code, 0, t.out);
        assert.match(t.out, /previous rules restored/);
        assert.strictEqual(host.ufw.active, false);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_INACTIVE);
        assert.strictEqual(host.read('/var/lib/openvibe-host-b/firewall/pending.json'), null);
    }),

    test('lost-session: apply lost right after it decided keep; the timer records the kept change and clears the pending gauge', async () => {
        const host = setup();
        policy(host, GOOD);
        const lost = lostAt(host, { write: (p) => p === `${STATE}/last.json` });
        cli(host, ['firewall', 'apply', POLICY], { exec: lost.exec });
        await lost.reached;
        const run = host.systemdRuns[0];
        const id = run.unit.replace(/^ovhost-firewall-rollback-/, '');
        assert.strictEqual(json(host, `${STATE}/decision-${id}.json`).decision, 'keep');
        assert.match(host.read(METRICS), /^openvibe_firewall_change_pending 1$/m);
        const t = await fireTimer(host, run);
        assert.strictEqual(t.code, 0, t.out);
        assert.match(t.out, /verified and kept/);
        assert.deepStrictEqual(loadedRows(host), ['22/tcp/any', '80/tcp/any', '49152:65535/udp/any'], 'the kept rules stay');
        assert.strictEqual(host.read(PENDING), null);
        const last = JSON.parse(host.read(`${STATE}/last.json`) || 'null');
        assert.ok(last && last.outcome === 'applied' && last.id === id, `last.json records the kept change: ${JSON.stringify(last)}`);
        assert.match(host.read(METRICS), /^openvibe_firewall_change_pending 0$/m, 'nothing is pending any more');
        assert.match(host.read(`${STATE}/history.jsonl`), new RegExp(`"outcome":"applied","id":"${id}"`));
    }),

    test('two-at-once: the timer firing while apply restores waits for it, and nobody records a failure for rules that came back', async () => {
        const host = setup({ probe: 1 });
        policy(host, GOOD);
        const shared = slowUfw(host);
        let timer = null;
        // apply's restore is turning ufw off again when the deadline passes and the timer starts.
        const exec = { ...shared, run: (cmd, args, opts) => { if (cmd === 'ufw' && args[0] === 'disable' && !timer) timer = cli(host, host.systemdRuns[0].argv.slice(1), { exec: shared }); return shared.run(cmd, args, opts); } };
        const r = await cli(host, ['firewall', 'apply', POLICY], { exec });
        assert.ok(timer, 'the timer ran during the restore');
        const t = await timer;
        assert.strictEqual(r.code, 3, r.out);
        assert.strictEqual(t.code, 0, t.out);
        assert.doesNotMatch(t.out, /MANUAL INTERVENTION/);
        assert.strictEqual(host.ufw.active, false);
        assert.strictEqual(host.read('/etc/ufw/user.rules'), OLD_INACTIVE);
        assert.doesNotMatch(host.read(`${STATE}/history.jsonl`), /restore failed/, 'no failure is recorded');
        assert.strictEqual(json(host, `${STATE}/last.json`).outcome, 'rolled back');
        assert.match(host.read(METRICS), /^openvibe_firewall_restore_failed 0$/m);
        assert.strictEqual(host.read(PENDING), null);
    }),
]);
