'use strict';
// `ovhost validate host` reports the inventory's firewall block (docs/host-firewall.md): the outside TCP probe and
// the out-of-band recovery path. It only reads; nothing is applied or run.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { scenario, test, runTests, lifecycleDoc } = require('./helpers');

const EXAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'host.example.json'), 'utf8'));
const PROBE = EXAMPLE.firewall.verify.argv[0];

function withHost(firewall) {
    const host = scenario();
    const raw = JSON.parse(host.read('/etc/openvibe/host.json'));
    raw.services.host = { repo: '/opt/openvibe.host', units: [], lifecycle: lifecycleDoc() };
    if (firewall !== undefined) raw.firewall = firewall;
    host.put('/etc/openvibe/host.json', JSON.stringify(raw), { mode: 0o640 });
    const repo = host.createRepo('/opt/openvibe.host');
    repo.checkout(repo.commit({ 'package.json': '{}' }));
    return host;
}

async function firewallFindings(host, id = 'host') {
    const r = await host.cli('validate', id, '--json');
    const res = JSON.parse(r.out);
    return { code: r.code, findings: res.findings.filter((f) => f.area === 'firewall') };
}

runTests([
    test('host.example.json declares management access, an outside probe and the provider console', () => {
        const fw = EXAMPLE.firewall;
        assert.deepStrictEqual(Object.keys(fw).sort(), ['confirmSeconds', 'management', 'recovery', 'verify']);
        assert.ok(fw.management.some((m) => m.port === 22 && m.proto === 'tcp'), 'SSH is management access');
        assert.ok(path.isAbsolute(PROBE));
        assert.ok(!fw.verify.argv.some((a) => /127\.|localhost|::1/.test(a)), 'the probe reaches the host from outside');
        assert.ok(fw.confirmSeconds >= fw.verify.timeoutSeconds + 30);
        assert.match(fw.recovery, /console/);
    }),

    test('a missing probe file is a warning, never an error, and the recovery path is named', async () => {
        const host = withHost(EXAMPLE.firewall);
        const { code, findings } = await firewallFindings(host);
        assert.strictEqual(code, 0, JSON.stringify(findings));
        assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes(`${PROBE} is missing`)), JSON.stringify(findings));
        assert.ok(findings.some((f) => f.level === 'ok' && /recovery path: .*console/.test(f.message)));
        // Read only: validate ran no probe and armed nothing.
        assert.ok(!host.calls.some((c) => c.cmd === PROBE || c.cmd === 'ufw' || c.cmd === 'systemd-run'));
    }),

    test('an installed executable probe is ok; a file that cannot run is a warning', async () => {
        const host = withHost(EXAMPLE.firewall);
        host.put(PROBE, '#!/bin/sh\n', { mode: 0o755, owner: 'root' });
        let { findings } = await firewallFindings(host);
        assert.ok(findings.some((f) => f.level === 'ok' && f.message === `outside TCP probe ${PROBE} present`), JSON.stringify(findings));
        assert.ok(!findings.some((f) => f.level === 'warn'), JSON.stringify(findings));
        host.put(PROBE, '#!/bin/sh\n', { mode: 0o644, owner: 'root' });
        ({ findings } = await firewallFindings(host));
        assert.ok(findings.some((f) => f.level === 'warn' && /is not an executable file/.test(f.message)), JSON.stringify(findings));
    }),

    test('a block without a probe or a recovery path warns about each', async () => {
        const host = withHost({ management: [{ port: 22, proto: 'tcp' }] });
        const { findings } = await firewallFindings(host);
        assert.ok(findings.some((f) => f.level === 'warn' && /declares no outside TCP probe/.test(f.message)), JSON.stringify(findings));
        assert.ok(findings.some((f) => f.level === 'warn' && /names no out-of-band way back/.test(f.message)), JSON.stringify(findings));
    }),

    test('no firewall block is only information, and other services report nothing', async () => {
        const host = withHost(undefined);
        const { findings } = await firewallFindings(host);
        assert.deepStrictEqual(findings.map((f) => f.level), ['info']);
        const live = withHost(EXAMPLE.firewall);
        assert.deepStrictEqual((await firewallFindings(live, 'live')).findings, []);
    }),
]);
