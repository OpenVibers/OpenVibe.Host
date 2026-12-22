'use strict';
/**
 * `ovhost firewall check|apply|rollback` (docs/host-firewall.md). A ufw policy is applied only when it keeps
 * management access, only after a timed rollback is armed, and it stays only when the inventory's independent
 * check reaches the management port from outside. Anything less restores the previous rules.
 *
 * Policy file: { "incoming": "deny"|"allow", "outgoing": "allow"|"deny",
 *                "allow": [{ "port": 22 | "49152:65535", "proto": "tcp"|"udp", "from"?: "<address or CIDR>" }] }
 * Inventory "firewall" block (absent: apply refuses, so nothing changes until the operator declares it):
 *   management   [{ port, proto, from?: [CIDR...] }]  default [{ port: 22, proto: 'tcp' }]
 *   verify       { argv: ['/abs/path', ...], as?: user, timeoutSeconds?: 20 } run from this host, it must reach
 *                the management port from another machine: exit 0 reached, 1 refused, anything else unknown
 *   confirmSeconds  the armed rollback's delay (default 180)
 *   recovery     the provider's out-of-band console, named in a manual-intervention message
 */
// `ufw --force reset` replaces the before/after files too, so the snapshot keeps them all.
const UFW_FILES = ['/etc/ufw/user.rules', '/etc/ufw/user6.rules', '/etc/ufw/before.rules', '/etc/ufw/before6.rules', '/etc/ufw/after.rules', '/etc/ufw/after6.rules', '/etc/ufw/ufw.conf', '/etc/default/ufw'];
const PORT_RE = /^(\d{1,5})(?::(\d{1,5}))?$/;
const FROM_RE = /^[0-9A-Fa-f:.]+(\/\d{1,3})?$/;
const LOOPBACK_RE = /(^|[^0-9])127\.\d+\.\d+\.\d+|localhost|(^|[^0-9a-f:])::1($|[^0-9a-f:])/i;

class FirewallError extends Error {
    constructor(message, exitCode = 2) { super(message); this.exitCode = exitCode; }
}

function portRange(p, where) {
    const m = PORT_RE.exec(String(p));
    const lo = m && Number(m[1]);
    const hi = m && Number(m[2] || m[1]);
    if (!m || lo < 1 || hi > 65535 || lo > hi) throw new FirewallError(`${where}: port must be 1-65535 or "low:high"`);
    return [lo, hi];
}

function proto(p, where) {
    if (p !== 'tcp' && p !== 'udp') throw new FirewallError(`${where}: proto must be tcp or udp`);
    return p;
}

function parsePolicy(text) {
    let raw;
    try { raw = JSON.parse(text); } catch { throw new FirewallError('the policy is not JSON'); }
    if (!raw || typeof raw !== 'object') throw new FirewallError('the policy must be an object');
    const incoming = raw.incoming || 'deny';
    const outgoing = raw.outgoing || 'allow';
    for (const [k, v] of [['incoming', incoming], ['outgoing', outgoing]]) if (v !== 'deny' && v !== 'allow') throw new FirewallError(`${k} must be deny or allow`);
    if (!Array.isArray(raw.allow)) throw new FirewallError('allow must be a list of rules');
    const allow = raw.allow.map((r, i) => {
        const where = `allow[${i}]`;
        if (!r || typeof r !== 'object') throw new FirewallError(`${where} must be an object`);
        if (r.from != null && !FROM_RE.test(String(r.from))) throw new FirewallError(`${where}: from must be an address or CIDR`);
        return { range: portRange(r.port, where), port: String(r.port), proto: proto(r.proto, where), from: r.from == null ? null : String(r.from) };
    });
    return { incoming, outgoing, allow };
}

function config(inv) {
    const raw = inv.firewall;
    const fw = raw && typeof raw === 'object' ? raw : {};
    const management = (Array.isArray(fw.management) && fw.management.length ? fw.management : [{ port: 22, proto: 'tcp' }]).map((m, i) => ({
        range: portRange(m.port, `firewall.management[${i}]`), port: String(m.port), proto: proto(m.proto || 'tcp', `firewall.management[${i}]`),
        from: Array.isArray(m.from) ? m.from.map(String) : null,
    }));
    let verify = null;
    if (fw.verify) {
        const argv = Array.isArray(fw.verify.argv) ? fw.verify.argv.map(String) : [];
        if (!argv.length || !argv[0].startsWith('/')) throw new FirewallError('firewall.verify.argv must start with an absolute path', 1);
        // A check that stays on this host proves nothing about the way in from outside.
        if (argv.some((a) => LOOPBACK_RE.test(a))) throw new FirewallError('firewall.verify must reach the host from another machine, not loopback', 1);
        verify = { argv, as: fw.verify.as || null, timeoutMs: 1000 * Math.min(Math.max(Number(fw.verify.timeoutSeconds) || 20, 1), 120) };
    }
    const confirmSeconds = Math.min(Math.max(Number(fw.confirmSeconds) || 180, 30), 1800);
    return { declared: !!raw, management, verify, confirmSeconds, recovery: fw.recovery ? String(fw.recovery) : "the provider's out-of-band console" };
}

/** Each management entry needs a rule of its protocol that covers its whole port range, from anywhere or a declared source. */
function checkManagement(policy, management) {
    if (policy.incoming === 'allow') return { ok: true, missing: [] };
    const missing = management.filter((m) => !policy.allow.some((r) => r.proto === m.proto && r.range[0] <= m.range[0] && r.range[1] >= m.range[1]
        && (r.from === null || (m.from !== null && m.from.includes(r.from)))));
    return { ok: missing.length === 0, missing: missing.map((m) => `${m.port}/${m.proto}${m.from ? ` from ${m.from.join(', ')}` : ''}`) };
}

function ufwCommands(policy) {
    return [
        ['--force', 'reset'],
        ['default', policy.incoming, 'incoming'],
        ['default', policy.outgoing, 'outgoing'],
        ...policy.allow.map((r) => ['allow', 'proto', r.proto, 'from', r.from || 'any', 'to', 'any', 'port', r.port]),
        ['--force', 'enable'],
    ];
}

const pendingFile = (inv) => `${inv.stateDir}/firewall/pending.json`;
const timerUnit = (id) => `ovhost-firewall-rollback-${id}`;

async function check(ctx, policyText) {
    const policy = parsePolicy(policyText);
    const fw = config(ctx.inv);
    const m = checkManagement(policy, fw.management);
    return { ok: m.ok, missing: m.missing, commands: ufwCommands(policy).map((a) => `ufw ${a.join(' ')}`) };
}

/** Put the snapshot's files back and the firewall in its old state. Keeps the pending file when that fails. */
async function rollback(ctx) {
    const { exec, inv } = ctx;
    const text = await exec.readFile(pendingFile(inv), { privileged: true });
    if (text == null) return { rolledBack: false, pending: false };
    const snap = JSON.parse(text);
    for (const [file, content] of Object.entries(snap.files)) if (content != null) await exec.writeFile(file, content, { privileged: true, mode: 0o640 });
    const r = await exec.run('ufw', snap.wasActive ? ['reload'] : ['disable'], { privileged: true });
    if (r.code !== 0) return { rolledBack: false, pending: true, id: snap.id, error: (r.stderr || '').trim().slice(0, 300) };
    await exec.run('systemctl', ['stop', `${timerUnit(snap.id)}.timer`], { privileged: true });
    await exec.removeFile(pendingFile(inv), { privileged: true });
    return { rolledBack: true, pending: false, id: snap.id, wasActive: snap.wasActive };
}

/**
 * Apply a policy. Result: { exitCode, outcome, ... }. 0 applied and verified · 1 precondition, nothing changed ·
 * 2 policy refused, nothing changed · 3 not verified, rolled back · 4 rollback failed (the armed timer retries).
 */
async function apply(ctx, policyText, { selfPath, inventoryFile = null } = {}) {
    const { exec, inv, log = () => {} } = ctx;
    const policy = parsePolicy(policyText);
    const fw = config(inv);
    const m = checkManagement(policy, fw.management);
    if (!m.ok) throw new FirewallError(`the policy drops management access (${m.missing.join('; ')}): nothing applied`);
    if (!fw.declared || !fw.verify) throw new FirewallError('the inventory declares no firewall.verify check from another machine: nothing applied', 1);
    if (!(await exec.isRoot())) throw new FirewallError('ovhost firewall apply must run as root', 1);

    // Root-only directory: the snapshot holds the rules, which outsiders need not read.
    await exec.mkdir(`${inv.stateDir}/firewall`, { owner: 'root', mode: 0o700 });
    const id = new Date(await exec.now()).toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    const status = await exec.run('ufw', ['status'], { privileged: true });
    if (status.code !== 0) throw new FirewallError(`ufw status failed: ${(status.stderr || '').trim().slice(0, 200)}`, 1);
    const files = {};
    for (const f of UFW_FILES) files[f] = await exec.readFile(f, { privileged: true });
    const snap = JSON.stringify({ id, wasActive: /Status:\s*active/.test(status.stdout || ''), files });
    if (!(await exec.createExclusive(pendingFile(inv), snap))) throw new FirewallError('a firewall change is still pending: run ovhost firewall rollback first', 1);

    // The rollback is armed before any rule changes, so even a lost session gets the old rules back.
    const self = ['firewall', 'rollback', ...(inventoryFile ? ['--inventory', inventoryFile] : [])];
    const arm = await exec.run('systemd-run', ['--unit', timerUnit(id), '--description', 'ovhost: restore the previous firewall rules',
        `--on-active=${fw.confirmSeconds}s`, '-p', 'RuntimeMaxSec=120', '--', selfPath, ...self], { privileged: true });
    if (arm.code !== 0) {
        await exec.removeFile(pendingFile(inv), { privileged: true });
        throw new FirewallError(`could not arm the automatic rollback (${(arm.stderr || '').trim().slice(0, 200)}): nothing applied`, 1);
    }
    log(`rollback armed: ${timerUnit(id)}.timer restores the previous rules in ${fw.confirmSeconds} s unless verified`);

    let failure = null;
    for (const a of ufwCommands(policy)) {
        const r = await exec.run('ufw', a, { privileged: true });
        if (r.code !== 0) { failure = `ufw ${a.join(' ')} failed`; break; }
    }
    let verified = 'not run';
    if (!failure) {
        const v = await exec.run(fw.verify.argv[0], fw.verify.argv.slice(1), { as: fw.verify.as || undefined, timeoutMs: fw.verify.timeoutMs });
        // Only exit 1 says the port was refused; any other failure is the observer's own and proves nothing about the host.
        verified = v.code === 0 ? 'reached' : v.code === 1 ? 'refused' : 'unknown';
        if (verified === 'reached') {
            const stop = await exec.run('systemctl', ['stop', `${timerUnit(id)}.timer`], { privileged: true });
            if (stop.code === 0) {
                await exec.removeFile(pendingFile(inv), { privileged: true });
                return { exitCode: 0, outcome: 'applied', id, verified };
            }
            failure = 'the armed rollback could not be cancelled';
        } else failure = verified === 'refused' ? 'the independent check could not reach the management port' : 'the independent check gave no answer (the observer, not the host, may be at fault)';
    }
    const rb = await rollback(ctx);
    if (rb.rolledBack) return { exitCode: 3, outcome: 'rolled back', id, verified, reason: failure };
    return { exitCode: 4, outcome: 'manual intervention', id, verified, reason: failure, error: rb.error, timer: `${timerUnit(id)}.timer`, recovery: fw.recovery };
}

module.exports = { apply, rollback, check, parsePolicy, checkManagement, config, ufwCommands, FirewallError, UFW_FILES };
