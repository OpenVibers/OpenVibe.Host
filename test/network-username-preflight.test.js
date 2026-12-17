'use strict';

const assert = require('node:assert/strict');
const { run } = require('../lib/network-username-preflight');
const { scenario, push, test, runTests, SECRET } = require('./helpers');

runTests([
    test('bad legacy data aborts deploy and leaves the previous Network process serving', async () => {
        const host = scenario({ network: true });
        const from = host.repo('network').head;
        const to = push(host, 'network', { 'scripts/username-preflight.js': 'check();' });
        const originalRun = host.exec.run;
        const watched = [];
        let fail = true;
        host.exec.run = async (cmd, args, opts) => {
            if (cmd === 'systemd-run') {
                watched.push('preflight');
                assert.equal(host.repo('network').head, to, 'check executes the candidate tree');
                assert.equal(host.units.get('openvibe-network.service').runningSha, from, 'old release still running during preflight');
                return fail ? { code: 1, stderr: '[Username preflight] conflicting legacy username holds: run username preflight' }
                    : { code: 0, stdout: '[Username preflight] 0097 checks passed' };
            }
            if (cmd === 'systemctl' && args[0] === 'restart') watched.push('restart');
            return originalRun(cmd, args, opts);
        };
        const blocked = await host.cli('deploy', 'network');
        assert.equal(blocked.code, 2, blocked.out);
        assert.match(blocked.out, /conflicting legacy username holds/);
        assert.ok(!blocked.out.includes(SECRET));
        assert.equal(host.repo('network').head, from);
        assert.equal(host.units.get('openvibe-network.service').runningSha, from);
        assert.deepEqual(watched, ['preflight']);

        fail = false;
        const result = await host.cli('deploy', 'network');
        assert.equal(result.code, 0, result.out);
        assert.equal(host.units.get('openvibe-network.service').runningSha, to);
        assert.deepEqual(watched, ['preflight', 'preflight', 'restart']);
    }),
    test('runs only the committed Network candidate, with service account and protected environment', async () => {
        const svc = { id: 'network', envFile: '/etc/openvibe/network.env', runAs: 'ubuntu', repo: '/opt/openvibe.network' };
        const calls = [];
        let checked;
        const ctx = {
            exec: { run: async (...call) => { calls.push(call); return { code: 0 }; } },
            log() {},
        };
        const git = { show: async (...args) => { checked = args; return 'tracked'; } };
        assert.deepEqual(await run(ctx, svc, git, 'deployed-sha'), { ran: true });
        assert.deepEqual(checked, ['deployed-sha', 'scripts/username-preflight.js']);
        assert.equal(calls[0][0], 'systemd-run');
        assert.ok(calls[0][1].includes('--property=EnvironmentFile=/etc/openvibe/network.env'));
        assert.ok(calls[0][1].includes('--property=User=ubuntu'));
        assert.ok(calls[0][1].includes('--working-directory=/opt/openvibe.network'));
        assert.deepEqual(calls[0][1].slice(-5), ['/usr/bin/env', 'npm', 'run', '--silent', 'username:preflight']);
        assert.deepEqual(calls[0][2], { privileged: true, timeoutMs: 45000 });
        assert.deepEqual(await run(ctx, { ...svc, id: 'live' }, git, 'sha'), { ran: false });
        assert.deepEqual(await run(ctx, svc, { show: async () => null }, 'older-sha'), { ran: false });
        assert.equal(calls.length, 1);
    }),
    test('fails closed without root DB secrets in CLI output', async () => {
        const svc = { id: 'network', envFile: '/etc/openvibe/network.env', runAs: 'ubuntu', repo: '/opt/openvibe.network' };
        const git = { show: async () => 'tracked' };
        const ctx = {
            exec: { run: async () => ({ code: 1, stderr: 'untrusted detail here\n[Username preflight] invalid legacy handle\n' }) },
            log() {},
        };
        assert.deepEqual(await run(ctx, svc, git, 'sha'), { ran: true, problem: '[Username preflight] invalid legacy handle' });
        assert.match((await run(ctx, { ...svc, runAs: 'root' }, git, 'sha')).problem, /non-root/);
        assert.match((await run(ctx, { ...svc, envFile: null }, git, 'sha')).problem, /EnvironmentFile/);
    }),
]);
