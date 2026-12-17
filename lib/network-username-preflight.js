'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const CHECK = 'scripts/username-preflight.js';

async function run(ctx, svc, g, sha, preparedDir = null) {
    if (svc.id !== 'network') return { ran: false };
    // An old rollback target has neither file nor script. Never fall back to an
    // untracked file or an npm script inherited from the parent checkout.
    const pkg = await g.show(sha, 'package.json');
    if (!pkg) return { ran: true, problem: 'cannot read Network candidate package.json' };
    const entry = JSON.parse(pkg).scripts?.['username:preflight'];
    const check = await g.show(sha, CHECK);
    if (entry == null && check === null) return { ran: false };
    if (!entry || !check) return { ran: true, problem: 'incomplete Network username preflight in candidate' };
    if (!svc.envFile || !svc.runAs || svc.runAs === 'root' || svc.runAs === '0') {
        return { ran: true, problem: 'username preflight requires a service EnvironmentFile and non-root runAs' };
    }
    if (preparedDir) {
        // A reused release must still be the planned worktree, not merely a matching directory name.
        if (await g.head() !== sha || (await g.dirty()).length) {
            return { ran: true, problem: 'Network release does not match the username preflight candidate' };
        }
        return checkTree(ctx, svc, preparedDir);
    }

    // In place: pin a clean detached tree to the exact plan SHA. Keep it below
    // the dependency-checked checkout: Node resolves its parent node_modules,
    // and systemd's PrivateTmp hides the host's /tmp from the transient unit.
    const dir = path.join(svc.repo, '.ovhost-username-' + randomUUID());
    await g.worktreeAdd(dir, sha);
    try {
        return await checkTree(ctx, svc, dir);
    } finally {
        if (!await g.worktreeRemove(dir)) throw new Error('could not remove Network username preflight worktree: ' + dir);
    }
}

async function checkTree(ctx, svc, dir) {
    // Let PID 1 read the protected service env, exactly as it does on normal boot.
    // No values are echoed, parsed by a shell, or embedded in the command line.
    const result = await ctx.exec.run('systemd-run', [
        '--wait', '--pipe', '--collect', '--quiet',
        '--property=Type=exec',
        '--property=EnvironmentFile=' + svc.envFile,
        '--property=User=' + svc.runAs,
        '--property=Environment=PATH=/usr/local/bin:/usr/bin:/bin NODE_ENV=production',
        '--property=NoNewPrivileges=yes',
        '--property=PrivateTmp=yes',
        '--property=ProtectSystem=strict',
        '--property=ProtectHome=true',
        '--property=RuntimeMaxSec=30s',
        '--working-directory=' + dir,
        '--', '/usr/bin/env', 'npm', 'run', '--silent', 'username:preflight',
    ], { privileged: true, timeoutMs: 45_000 });
    if (result.code !== 0) {
        const message = String(result.stderr || '').split('\n').find(line => line.startsWith('[Username preflight] '));
        return { ran: true, problem: message || 'Network username preflight could not run; check the service account and systemd' };
    }
    ctx.log('preflight: Network username registry checks passed');
    return { ran: true };
}

module.exports = { run };
