'use strict';

const CHECK = 'scripts/username-preflight.js';

async function run(ctx, svc, g, sha) {
    // Do not execute untracked files, old releases, or any other service's code.
    if (svc.id !== 'network' || await g.show(sha, CHECK) === null) return { ran: false };
    if (!svc.envFile || !svc.runAs || svc.runAs === 'root' || svc.runAs === '0') {
        return { ran: true, problem: 'username preflight requires a service EnvironmentFile and non-root runAs' };
    }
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
        '--working-directory=' + svc.repo,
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
