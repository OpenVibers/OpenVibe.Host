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

    test('the probe must be executable by verify.as, the user it runs as, not only by root', async () => {
        const host = withHost(EXAMPLE.firewall); // verify.as: ubuntu
        host.put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n');
        host.put('/etc/group', 'root:x:0:\nubuntu:x:1000:\n');
        // root:root 0700: root may run it, ubuntu may not, so an apply could never verify itself.
        host.put(PROBE, '#!/bin/sh\n', { mode: 0o700, owner: 'root' });
        let { findings } = await firewallFindings(host);
        assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes(`${PROBE} is not executable by ubuntu`)), JSON.stringify(findings));
        assert.ok(!findings.some((f) => f.level === 'ok' && /probe .* present/.test(f.message)), JSON.stringify(findings));
        // root:root 0750 with ubuntu outside the group: still not.
        host.put(PROBE, '#!/bin/sh\n', { mode: 0o750, owner: 'root' });
        ({ findings } = await firewallFindings(host));
        assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes('is not executable by ubuntu')), JSON.stringify(findings));
        // ubuntu in the file's group: it may.
        host.put('/etc/group', 'root:x:0:ubuntu\nubuntu:x:1000:\n');
        ({ findings } = await firewallFindings(host));
        assert.ok(findings.some((f) => f.level === 'ok' && f.message === `outside TCP probe ${PROBE} present`), JSON.stringify(findings));
        // Owned by ubuntu with u+x: it may.
        host.put(PROBE, '#!/bin/sh\n', { mode: 0o700, owner: 'ubuntu' });
        ({ findings } = await firewallFindings(host));
        assert.ok(findings.some((f) => f.level === 'ok' && f.message === `outside TCP probe ${PROBE} present`), JSON.stringify(findings));
        // A verify.as user this host does not have cannot run anything.
        const typo = withHost({ ...EXAMPLE.firewall, verify: { ...EXAMPLE.firewall.verify, as: 'ubuntoo' } });
        typo.put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n');
        typo.put(PROBE, '#!/bin/sh\n', { mode: 0o755, owner: 'root' });
        ({ findings } = await firewallFindings(typo));
        assert.ok(findings.some((f) => f.level === 'warn' && /verify\.as user ubuntoo does not exist/.test(f.message)), JSON.stringify(findings));
    }),

    test('a probe that someone other than root (or verify.as) can rewrite is a warning, not "present"', async () => {
        // Whoever can rewrite the probe decides whether an applied policy is kept: `exit 0` keeps one that locked SSH out.
        for (const [mode, owner] of [[0o777, 'root'], [0o775, 'root'], [0o755, 'deploy']]) {
            const host = withHost(EXAMPLE.firewall);
            host.put(PROBE, '#!/bin/sh\n', { mode, owner });
            const { code, findings } = await firewallFindings(host);
            assert.strictEqual(code, 0);
            assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes(`${PROBE} can be changed by`)), `${mode.toString(8)} ${owner}: ${JSON.stringify(findings)}`);
            assert.ok(!findings.some((f) => f.level === 'ok' && /probe .* present/.test(f.message)), JSON.stringify(findings));
        }
        // Without verify.as it runs as root, so only root may own it.
        const asRoot = withHost({ ...EXAMPLE.firewall, verify: { argv: EXAMPLE.firewall.verify.argv } });
        asRoot.put(PROBE, '#!/bin/sh\n', { mode: 0o755, owner: 'ubuntu' });
        const { findings } = await firewallFindings(asRoot);
        assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes('can be changed by ubuntu')), JSON.stringify(findings));
    }),

    test('a script probe verify.as may execute but not read is a warning; an execute-only binary is not', async () => {
        // The kernel lets ubuntu exec a root:root 0711 script, then /bin/sh cannot open it: "Permission denied", exit 2,
        // which an apply reads as "no answer" and rolls the policy back, every time.
        const host = withHost(EXAMPLE.firewall); // verify.as: ubuntu
        host.put('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n');
        host.put('/etc/group', 'root:x:0:\nubuntu:x:1000:\n');
        host.put(PROBE, '#!/bin/sh\nexit 0\n', { mode: 0o711, owner: 'root' });
        let { code, findings } = await firewallFindings(host);
        assert.strictEqual(code, 0);
        assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes(`${PROBE} is a script ubuntu may not read`)), JSON.stringify(findings));
        assert.ok(!findings.some((f) => f.level === 'ok' && /probe .* present/.test(f.message)), JSON.stringify(findings));
        // Readable by ubuntu: it runs.
        host.put(PROBE, '#!/bin/sh\nexit 0\n', { mode: 0o755, owner: 'root' });
        ({ findings } = await firewallFindings(host));
        assert.ok(findings.some((f) => f.level === 'ok' && f.message === `outside TCP probe ${PROBE} present`), JSON.stringify(findings));
        // A compiled probe needs no read bit.
        host.put(PROBE, '\x7fELF\x02\x01\x01', { mode: 0o711, owner: 'root' });
        ({ findings } = await firewallFindings(host));
        assert.ok(findings.some((f) => f.level === 'ok' && f.message === `outside TCP probe ${PROBE} present`), JSON.stringify(findings));
    }),

    test('a probe in a directory someone else can write to is a warning: they can replace it', async () => {
        const fw = { ...EXAMPLE.firewall, verify: { ...EXAMPLE.firewall.verify, argv: ['/opt/probes/outside', '203.0.113.10', '22'] } };
        const cases = [
            [{ owner: 'deploy', mode: 0o755 }, 'deploy'],
            [{ owner: 'root', mode: 0o777 }, 'every user'],
            [{ owner: 'root', mode: 0o775 }, 'its group'],
        ];
        for (const [dir, by] of cases) {
            const host = withHost(fw);
            host.put('/opt/probes/outside', '#!/bin/sh\n', { mode: 0o755, owner: 'root' });
            await host.exec.mkdir('/opt/probes', dir);
            const { code, findings } = await firewallFindings(host);
            assert.strictEqual(code, 0);
            assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes('/opt/probes/outside can be replaced by')
                && f.message.includes(`/opt/probes (owner ${dir.owner}, mode ${dir.mode.toString(8)})`) && f.message.includes(by)), JSON.stringify(findings));
            assert.ok(!findings.some((f) => f.level === 'ok' && /probe .* present/.test(f.message)), JSON.stringify(findings));
        }
        // A sticky world-writable directory (like /tmp) lets nobody replace root's file; verify.as owning it is fine.
        for (const dir of [{ owner: 'root', mode: 0o1777 }, { owner: 'ubuntu', mode: 0o755 }]) {
            const host = withHost(fw);
            host.put('/opt/probes/outside', '#!/bin/sh\n', { mode: 0o755, owner: 'root' });
            await host.exec.mkdir('/opt/probes', dir);
            const { findings } = await firewallFindings(host);
            assert.ok(findings.some((f) => f.level === 'ok' && f.message === 'outside TCP probe /opt/probes/outside present'), `${JSON.stringify(dir)}: ${JSON.stringify(findings)}`);
        }
        // A symlinked probe: the directory of the file it points to counts too.
        const host = withHost(EXAMPLE.firewall);
        host.put('/srv/deploy/probe', '#!/bin/sh\n', { mode: 0o755, owner: 'root' });
        await host.exec.mkdir('/srv/deploy', { owner: 'deploy', mode: 0o755 });
        host.ensureDir('/usr/local/bin', 'root', 0o755);
        await host.exec.symlink('/srv/deploy/probe', PROBE);
        const { findings } = await firewallFindings(host);
        assert.ok(findings.some((f) => f.level === 'warn' && f.message.includes(`${PROBE} can be replaced by deploy`) && f.message.includes('/srv/deploy (owner deploy')), JSON.stringify(findings));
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
