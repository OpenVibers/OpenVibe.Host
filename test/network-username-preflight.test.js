'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { git } = require('../lib/git');
const { run } = require('../lib/network-username-preflight');
const { scenario, push, test, runTests, SECRET, pkgJson, lifecycleDoc } = require('./helpers');
const { releaseLayoutHost } = require('./strategy-hosts');

const oldPackage = pkgJson('openvibe-network', ['express']);
const candidate = {
    'package.json': JSON.stringify({ ...JSON.parse(oldPackage), scripts: { 'username:preflight': 'node scripts/username-preflight.js' } }),
    'scripts/username-preflight.js': 'checkCandidate();',
    'migrations/0097_username_backfill.sql': '-- candidate checks',
};
function checkCommand(host, args, opts, sha) {
    const dir = args.find(a => a.startsWith('--working-directory=')).slice('--working-directory='.length);
    assert.equal(host.repos.get(dir)?.head, sha);
    for (const [file, content] of Object.entries(candidate)) assert.equal(host.read(path.join(dir, file)), content, file);
    for (const flag of ['--wait', '--pipe', '--collect', '--quiet', '--property=Type=exec',
        '--property=EnvironmentFile=/etc/openvibe/network.env', '--property=User=ubuntu',
        '--property=Environment=PATH=/usr/local/bin:/usr/bin:/bin NODE_ENV=production',
        '--property=NoNewPrivileges=yes', '--property=PrivateTmp=yes', '--property=ProtectSystem=strict',
        '--property=ProtectHome=true', '--property=RuntimeMaxSec=30s']) assert.ok(args.includes(flag), flag);
    assert.deepEqual(args.slice(-6), ['--', '/usr/bin/env', 'npm', 'run', '--silent', 'username:preflight']);
    assert.deepEqual(opts, { privileged: true, timeoutMs: 45000 });
    assert.ok(!args.join(' ').includes(SECRET));
    return dir;
}

runTests([
    test('a serving checkout without the npm script checks exactly the requested SHA, not HEAD or origin/main', async () => {
        const host = scenario({ network: true });
        const repo = host.repo('network');
        const from = repo.head;
        const to = push(host, 'network', candidate);
        push(host, 'network', { 'scripts/username-preflight.js': 'newerCandidate();' });
        const svc = host.inv.services.network;
        const g = git(host.exec, svc);
        const originalRun = host.exec.run;
        let dir;
        host.exec.run = async (cmd, args, opts) => {
            if (cmd !== 'systemd-run') return originalRun(cmd, args, opts);
            assert.equal(repo.head, from);
            assert.equal(host.read(path.join(svc.repo, 'package.json')), oldPackage);
            assert.equal(host.read(path.join(svc.repo, 'scripts/username-preflight.js')), null);
            dir = checkCommand(host, args, opts, to);
            assert.equal(path.dirname(dir), svc.repo, 'uses verified parent node_modules outside the private /tmp');
            assert.ok(repo.worktrees.has(dir));
            return { code: 0 };
        };
        assert.deepEqual(await run(host.ctx(), svc, g, to), { ran: true });
        assert.ok(dir);
        assert.equal(repo.head, from);
        assert.equal(repo.worktrees.size, 0);
        assert.equal(await host.exec.stat(dir), null);
        assert.deepEqual(host.restarts(), []);
    }),
    test('bad legacy data aborts deploy, cleans the worktree and leaves the previous Network process serving', async () => {
        const host = scenario({ network: true });
        const repo = host.repo('network');
        const from = repo.head;
        const to = push(host, 'network', candidate);
        const originalRun = host.exec.run;
        const watched = [];
        let fail = true;
        host.exec.run = async (cmd, args, opts) => {
            if (cmd === 'systemd-run') {
                watched.push('preflight');
                assert.equal(repo.head, to, 'dependencies installed against candidate');
                assert.notEqual(checkCommand(host, args, opts, to), repo.path);
                assert.equal(host.units.get('openvibe-network.service').runningSha, from, 'old release still running during preflight');
                return fail ? { code: 1, stderr: SECRET + '\n[Username preflight] conflicting legacy username holds: run username preflight' }
                    : { code: 0, stdout: '[Username preflight] 0097 checks passed' };
            }
            if (cmd === 'systemctl' && args[0] === 'restart') watched.push('restart');
            return originalRun(cmd, args, opts);
        };
        const blocked = await host.cli('deploy', 'network');
        assert.equal(blocked.code, 2, blocked.out);
        assert.match(blocked.out, /conflicting legacy username holds/);
        assert.ok(!blocked.out.includes(SECRET));
        assert.equal(repo.head, from);
        assert.equal(repo.worktrees.size, 0);
        assert.equal(host.units.get('openvibe-network.service').runningSha, from);
        assert.deepEqual(watched, ['preflight']);

        fail = false;
        const result = await host.cli('deploy', 'network');
        assert.equal(result.code, 0, result.out);
        assert.equal(repo.worktrees.size, 0);
        assert.equal(host.units.get('openvibe-network.service').runningSha, to);
        assert.deepEqual(watched, ['preflight', 'preflight', 'restart']);
    }),
    test('a release-layout deployment checks the candidate before switching current', async () => {
        const host = await releaseLayoutHost({
            id: 'network', initialId: sha => sha.slice(0, 12),
            entry: {
                repo: '/opt/openvibe.network', owner: 'root', runAs: 'ubuntu',
                envFile: '/etc/openvibe/network.env', units: ['openvibe-network.service'],
                strategy: 'release-layout', release: { id: 'sha12' }, lifecycle: lifecycleDoc(),
            },
            files: { 'package.json': oldPackage, 'server/index.js': 'network();' },
        });
        const from = host.currentSha();
        const to = host.push(candidate);
        const dir = host.releaseDir(to.slice(0, 12));
        const originalRun = host.exec.run;
        let checks = 0;
        host.exec.run = async (cmd, args, opts) => {
            if (cmd !== 'systemd-run') return originalRun(cmd, args, opts);
            assert.equal(host.currentSha(), from);
            assert.equal(checkCommand(host, args, opts, to), dir);
            return { code: ++checks === 1 ? 1 : 0 };
        };
        const blocked = await host.cli('deploy', 'network');
        assert.equal(blocked.code, 2, blocked.out);
        assert.equal(host.currentSha(), from);
        assert.deepEqual(host.restarts(), []);
        assert.equal(await host.exec.stat(dir), null);

        const prepared = await host.cli('deploy', 'network', '--prepare-only');
        assert.equal(prepared.code, 0, prepared.out);
        assert.equal(checks, 1);
        const file = path.join(dir, 'scripts/username-preflight.js');
        host.put(file, 'notTheCandidate();');
        const stale = await host.cli('deploy', 'network');
        assert.equal(stale.code, 2, stale.out);
        assert.match(stale.out, /does not match/);
        assert.equal(host.currentSha(), from);
        assert.equal(checks, 1);
        host.put(file, candidate['scripts/username-preflight.js']);

        const result = await host.cli('deploy', 'network');
        assert.equal(result.code, 0, result.out);
        assert.equal(checks, 2);
        assert.equal(host.currentSha(), to);
        assert.deepEqual(host.restarts(), ['openvibe-network.service']);
    }),
    test('an interrupted transient unit still cleans up; cleanup failure never permits a restart', async () => {
        for (const interrupt of [true, false]) {
            const host = scenario({ network: true });
            const repo = host.repo('network');
            const from = repo.head;
            push(host, 'network', candidate);
            const originalRun = host.exec.run;
            host.exec.run = async (cmd, args, opts) => {
                if (cmd === 'systemd-run') {
                    if (interrupt) throw new Error('runner unavailable');
                    return { code: 0 };
                }
                if (!interrupt && cmd === 'git' && args.includes('worktree') && args.includes('remove')) return { code: 1 };
                return originalRun(cmd, args, opts);
            };
            const blocked = await host.cli('deploy', 'network');
            assert.equal(blocked.code, 2, blocked.out);
            assert.match(blocked.out, interrupt ? /runner unavailable/ : /could not remove Network username preflight worktree/);
            assert.equal(repo.head, from);
            assert.equal(repo.worktrees.size, interrupt ? 0 : 1);
            assert.deepEqual(host.restarts(), []);
        }
    }),
    test('skips unrelated services and old releases; fails closed on incomplete targets or unsafe identity', async () => {
        const host = scenario({ network: true });
        const repo = host.repo('network');
        const svc = host.inv.services.network;
        const g = git(host.exec, svc);
        const ctx = host.ctx();
        const partial = push(host, 'network', { 'package.json': candidate['package.json'] });
        const to = push(host, 'network', candidate);
        assert.deepEqual(await run(ctx, { ...svc, id: 'live' }, g, to), { ran: false });
        assert.deepEqual(await run(ctx, svc, g, repo.head), { ran: false });
        assert.match((await run(ctx, svc, g, partial)).problem, /incomplete/);
        assert.match((await run(ctx, { ...svc, runAs: 'root' }, g, to)).problem, /non-root/);
        assert.match((await run(ctx, { ...svc, envFile: null }, g, to)).problem, /EnvironmentFile/);
        assert.ok(!host.calls.some(c => c.cmd === 'systemd-run' || c.args.includes('worktree')));
    }),
]);
