'use strict';
/**
 * `ovhost firewall check|apply|rollback|status` (docs/host-firewall.md). A ufw policy is applied only when it keeps
 * management access, only after a timed rollback is armed, and it stays only when the live firewall is the applied
 * revision and the inventory's independent check reached the management port from outside before the deadline.
 * Anything less restores the previous rules.
 *
 * Policy file (no other keys): { "incoming": "deny"|"allow", "outgoing": "allow"|"deny",
 *                "allow": [{ "port": 22 | "49152:65535", "proto": "tcp"|"udp", "from"?: "<address or CIDR>" }] }
 * Inventory "firewall" block (absent: apply refuses, so nothing changes until the operator declares it):
 *   management   [{ port, proto, from?: [CIDR...] }]  default [{ port: 22, proto: 'tcp' }]
 *   verify       { argv: ['/abs/path', ...], as?: user, timeoutSeconds?: 20 (1-120) } run from this host, it must
 *                reach the management port from another machine: exit 0 reached, 1 refused, anything else unknown
 *   confirmSeconds  the armed rollback's deadline (30-1800, default 180; longer than the check's timeout + 30 s)
 *   recovery     the provider's out-of-band console, named in a manual-intervention message
 *
 * One change is one revision: id = time, policy hash and a random part. Its fate is one terminal decision, the
 * first of `keep` (apply, verified in time) or `restore` (apply unverified, the timer, the operator) to create
 * <stateDir>/firewall/decision-<id>.json. Whoever loses follows it. The armed timer names its id, so a late timer
 * never touches another revision. Every outcome goes to last.json, history.jsonl and openvibe_firewall.prom; a
 * restore that fails keeps the snapshot and the timer (it retries every minute) and pages
 * (OpenVibeFirewallRestoreFailed).
 */
const crypto = require('crypto');
const path = require('path');

// `ufw --force reset` replaces the before/after files too, so the snapshot keeps them all.
const UFW_FILES = ['/etc/ufw/user.rules', '/etc/ufw/user6.rules', '/etc/ufw/before.rules', '/etc/ufw/before6.rules', '/etc/ufw/after.rules', '/etc/ufw/after6.rules', '/etc/ufw/ufw.conf', '/etc/default/ufw'];
const PORT_RE = /^(\d{1,5})(?::(\d{1,5}))?$/;
const FROM_RE = /^[0-9A-Fa-f:.]+(\/\d{1,3})?$/;
const LOOPBACK_RE = /(^|[^0-9])127\.\d+\.\d+\.\d+|localhost|(^|[^0-9a-f:])::1($|[^0-9a-f:])|(^|[^0-9.])0\.0\.0\.0($|[^0-9.])|^\[?::\]?$/i;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const ID_RE = /^\d{8}T\d{6}-[0-9a-f]{8}-[0-9a-f]{8}$/;
// ufw's own commands and the two read-backs need time inside the deadline besides the check.
const DEADLINE_MARGIN_SECONDS = 30;
const RETRY_SECONDS = 60;
// One keep-or-restore at a time (kernel flock): the timer, the operator and apply wait for each other this long.
const LOCK_WAIT_SECONDS = 60;
const TEXTFILE_DIR = '/var/lib/prometheus/node-exporter';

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

function onlyKeys(obj, keys, where, exitCode = 2) {
    const extra = Object.keys(obj).filter((k) => !keys.includes(k));
    if (extra.length) throw new FirewallError(`${where}: unknown key${extra.length > 1 ? 's' : ''} ${extra.join(', ')} (a key ovhost would ignore is a rule nobody applies)`, exitCode);
}

const portText = (range) => (range[0] === range[1] ? String(range[0]) : `${range[0]}:${range[1]}`);
// ufw shows a single address without /32 or /128.
const sourceKey = (from) => (from == null ? 'any' : String(from).toLowerCase().replace(/\/(32|128)$/, ''));
const ruleKey = (r) => `${portText(r.range)}/${r.proto}/${sourceKey(r.from)}`;

/** The policy, every key checked; `revision` is the hash of its canonical form. */
function parsePolicy(text) {
    let raw;
    try { raw = JSON.parse(text); } catch { throw new FirewallError('the policy is not JSON'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FirewallError('the policy must be an object');
    onlyKeys(raw, ['incoming', 'outgoing', 'allow'], 'the policy');
    const incoming = raw.incoming == null ? 'deny' : raw.incoming;
    const outgoing = raw.outgoing == null ? 'allow' : raw.outgoing;
    for (const [k, v] of [['incoming', incoming], ['outgoing', outgoing]]) if (v !== 'deny' && v !== 'allow') throw new FirewallError(`${k} must be deny or allow`);
    if (!Array.isArray(raw.allow)) throw new FirewallError('allow must be a list of rules');
    const allow = raw.allow.map((r, i) => {
        const where = `allow[${i}]`;
        if (!r || typeof r !== 'object' || Array.isArray(r)) throw new FirewallError(`${where} must be an object`);
        onlyKeys(r, ['port', 'proto', 'from'], where);
        if (r.from != null && !FROM_RE.test(String(r.from))) throw new FirewallError(`${where}: from must be an address or CIDR`);
        const range = portRange(r.port, where);
        return { range, port: portText(range), proto: proto(r.proto, where), from: r.from == null ? null : String(r.from) };
    });
    const canonical = JSON.stringify({ incoming, outgoing, allow: [...new Set(allow.map(ruleKey))].sort() });
    return { incoming, outgoing, allow, revision: crypto.createHash('sha256').update(canonical).digest('hex') };
}

/** The inventory's firewall block, refused whole (exit 1) when any part is wrong. */
function config(inv) {
    const raw = inv.firewall;
    const fw = raw && typeof raw === 'object' ? raw : {};
    if (raw) onlyKeys(fw, ['management', 'verify', 'confirmSeconds', 'recovery'], 'firewall', 1);
    if (fw.management != null && !Array.isArray(fw.management)) throw new FirewallError('firewall.management must be a list', 1);
    const management = (fw.management && fw.management.length ? fw.management : [{ port: 22, proto: 'tcp' }]).map((m, i) => {
        const where = `firewall.management[${i}]`;
        if (!m || typeof m !== 'object' || Array.isArray(m)) throw new FirewallError(`${where} must be an object`, 1);
        onlyKeys(m, ['port', 'proto', 'from'], where, 1);
        if (m.from != null && (!Array.isArray(m.from) || !m.from.length || m.from.some((f) => !FROM_RE.test(String(f))))) throw new FirewallError(`${where}.from must be a list of addresses or CIDRs`, 1);
        try {
            const range = portRange(m.port, where);
            return { range, port: portText(range), proto: proto(m.proto || 'tcp', where), from: m.from ? m.from.map(String) : null };
        } catch (err) { throw new FirewallError(err.message, 1); }
    });
    let verify = null;
    if (fw.verify != null) {
        if (typeof fw.verify !== 'object' || Array.isArray(fw.verify)) throw new FirewallError('firewall.verify must be an object', 1);
        onlyKeys(fw.verify, ['argv', 'as', 'timeoutSeconds'], 'firewall.verify', 1);
        const argv = Array.isArray(fw.verify.argv) ? fw.verify.argv.map(String) : [];
        if (!argv.length || !path.isAbsolute(argv[0])) throw new FirewallError('firewall.verify.argv must start with an absolute path', 1);
        // A check that stays on this host proves nothing about the way in from outside.
        if (argv.some((a) => LOOPBACK_RE.test(a))) throw new FirewallError('firewall.verify must reach the host from another machine, not loopback', 1);
        if (fw.verify.as != null && !USER_RE.test(String(fw.verify.as))) throw new FirewallError('firewall.verify.as must be a user name', 1);
        const t = fw.verify.timeoutSeconds == null ? 20 : Number(fw.verify.timeoutSeconds);
        if (!Number.isInteger(t) || t < 1 || t > 120) throw new FirewallError('firewall.verify.timeoutSeconds must be a whole number from 1 to 120', 1);
        verify = { argv, as: fw.verify.as == null ? null : String(fw.verify.as), timeoutSeconds: t, timeoutMs: 1000 * t };
    }
    const confirmSeconds = fw.confirmSeconds == null ? 180 : Number(fw.confirmSeconds);
    if (!Number.isInteger(confirmSeconds) || confirmSeconds < 30 || confirmSeconds > 1800) throw new FirewallError('firewall.confirmSeconds must be a whole number from 30 to 1800', 1);
    // The check must be able to finish, and the change be decided, before the timer restores the old rules.
    if (verify && confirmSeconds < verify.timeoutSeconds + DEADLINE_MARGIN_SECONDS) throw new FirewallError(`firewall.confirmSeconds (${confirmSeconds}) must be at least firewall.verify.timeoutSeconds + ${DEADLINE_MARGIN_SECONDS} (${verify.timeoutSeconds + DEADLINE_MARGIN_SECONDS})`, 1);
    return { declared: !!raw, management, verify, confirmSeconds, recovery: fw.recovery ? String(fw.recovery) : "the provider's out-of-band console" };
}

/** Each management entry needs a rule of its protocol that covers its whole port range, from anywhere or a declared source. */
function checkManagement(policy, management) {
    if (policy.incoming === 'allow') return { ok: true, missing: [] };
    const missing = management.filter((m) => !policy.allow.some((r) => r.proto === m.proto && r.range[0] <= m.range[0] && r.range[1] >= m.range[1]
        && (r.from === null || (m.from !== null && m.from.map(sourceKey).includes(sourceKey(r.from))))));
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

/**
 * `ufw status verbose` read back: { active, incoming, outgoing, allow, unrecognised, text }. Only rows of the form
 * ovhost writes (`<port>/<proto> ALLOW IN <source>`, IPv6 twins folded in) count; anything else is unrecognised, so a
 * live firewall with rules the policy does not hold is never taken for it.
 */
function parseStatus(text) {
    const lines = String(text || '').split('\n').map((l) => l.trimEnd());
    const active = lines.some((l) => /^Status:\s*active$/.test(l.trim()));
    const d = lines.map((l) => /^Default:\s*(\w+) \(incoming\),\s*(\w+) \(outgoing\)/.exec(l.trim())).find(Boolean);
    const allow = [];
    let unrecognised = 0;
    let table = false;
    for (const l of lines) {
        if (/^--\s/.test(l.trim())) { table = true; continue; }
        if (!table || !l.trim()) continue;
        const m = /^(\d{1,5}(?::\d{1,5})?)\/(tcp|udp)(?: \(v6\))?\s+ALLOW IN\s+(\S+)(?: \(v6\))?$/.exec(l.trim());
        if (!m) { unrecognised += 1; continue; }
        let range;
        try { range = portRange(m[1], 'ufw status'); } catch { unrecognised += 1; continue; }
        allow.push({ range, port: portText(range), proto: m[2], from: m[3] === 'Anywhere' ? null : m[3] });
    }
    return { active, incoming: d ? d[1] : null, outgoing: d ? d[2] : null, allow, unrecognised, text: lines.join('\n').trim() };
}

async function readLive(exec) {
    const r = await exec.run('ufw', ['status', 'verbose'], { privileged: true });
    if (r.code !== 0 || !/^Status:/m.test(r.stdout || '')) return null;
    return parseStatus(r.stdout);
}

/** Is the live firewall exactly this policy revision, and does it keep management access? */
function liveIsRevision(live, policy, management) {
    if (!live) return 'ufw status could not be read back';
    if (!live.active) return 'ufw is not active';
    if (live.incoming !== policy.incoming || live.outgoing !== policy.outgoing) return `the live defaults are ${live.incoming || '?'} incoming, ${live.outgoing || '?'} outgoing`;
    if (live.unrecognised) return `the live firewall holds ${live.unrecognised} rule(s) the policy does not`;
    const want = [...new Set(policy.allow.map(ruleKey))].sort().join(' ');
    const have = [...new Set(live.allow.map(ruleKey))].sort().join(' ');
    if (want !== have) return 'the live rules are not the policy\'s';
    const m = checkManagement({ incoming: live.incoming, allow: live.allow }, management);
    if (!m.ok) return `the live firewall drops management access (${m.missing.join('; ')})`;
    return null;
}

const dirOf = (inv) => `${inv.stateDir}/firewall`;
const pendingFile = (inv) => `${dirOf(inv)}/pending.json`;
const decisionFile = (inv, id) => `${dirOf(inv)}/decision-${id}.json`;
const lastFile = (inv) => `${dirOf(inv)}/last.json`;
const historyFile = (inv) => `${dirOf(inv)}/history.jsonl`;
const lockFile = (inv) => `${dirOf(inv)}/decide.lock`;
const timerUnit = (id) => `ovhost-firewall-rollback-${id}`;
const iso = (ms) => new Date(ms).toISOString();

async function readJson(exec, file) {
    const text = await exec.readFile(file, { privileged: true });
    if (text == null) return null;
    try { return JSON.parse(text); } catch { return { unreadable: true }; }
}

/** The one terminal decision for a revision: the first claim wins; everyone else gets the winner's. */
async function decide(ctx, id, decision, by, reason) {
    const { exec, inv } = ctx;
    const record = { id, decision, by, reason: reason || null, at: iso(await exec.now()) };
    if (await exec.createExclusive(decisionFile(inv, id), `${JSON.stringify(record)}\n`)) return { won: true, ...record };
    const prior = await readJson(exec, decisionFile(inv, id));
    // An unreadable decision is never taken for `keep`: the rules come back.
    return { won: false, ...(prior && prior.decision ? prior : { id, decision: 'restore', by: 'unknown' }) };
}

async function writeMetrics(ctx, { pending, restoreFailed }) {
    const { exec, inv } = ctx;
    const dir = inv.textfileDir || TEXTFILE_DIR;
    try {
        if (!(await exec.readdir(dir))) return;
        const lines = [
            '# HELP openvibe_firewall_change_pending 1 while an ovhost firewall change waits for its keep or restore.',
            '# TYPE openvibe_firewall_change_pending gauge',
            `openvibe_firewall_change_pending ${pending ? 1 : 0}`,
            '# HELP openvibe_firewall_restore_failed 1 when restoring the previous firewall rules failed (manual intervention).',
            '# TYPE openvibe_firewall_restore_failed gauge',
            `openvibe_firewall_restore_failed ${restoreFailed ? 1 : 0}`,
            '# HELP openvibe_firewall_last_outcome_timestamp_seconds When ovhost firewall last recorded an outcome.',
            '# TYPE openvibe_firewall_last_outcome_timestamp_seconds gauge',
            `openvibe_firewall_last_outcome_timestamp_seconds ${Math.floor((await exec.now()) / 1000)}`,
        ];
        await exec.writeFile(path.join(dir, 'openvibe_firewall.prom'), `${lines.join('\n')}\n`, { privileged: true, mode: 0o644 });
    } catch { /* the state files are the record; metrics never change an outcome */ }
}

/** Every outcome, durably: last.json (what `firewall status` shows), history.jsonl and the metrics. */
async function record(ctx, outcome) {
    const { exec, inv } = ctx;
    const entry = { ...outcome, at: iso(await exec.now()) };
    await exec.writeFile(lastFile(inv), `${JSON.stringify(entry)}\n`, { privileged: true, mode: 0o600 });
    await exec.appendFile(historyFile(inv), `${JSON.stringify(entry)}\n`);
    await writeMetrics(ctx, { pending: outcome.outcome === 'restore failed', restoreFailed: outcome.outcome === 'restore failed' });
    return entry;
}

/** The recovery path to name, even when the inventory block has gone wrong since the change was armed. */
function recoveryOf(inv) {
    try { return config(inv).recovery; } catch { return "the provider's out-of-band console"; }
}

/** The keep-or-restore lock (kernel flock: freed when its holder dies), waited for up to LOCK_WAIT_SECONDS. */
function takeLock(ctx) {
    const { exec, inv, log = () => {} } = ctx;
    return exec.acquireDeployLock(lockFile(inv), 'firewall', LOCK_WAIT_SECONDS, () => log(`waiting up to ${LOCK_WAIT_SECONDS} s for another ovhost firewall keep or restore`));
}

async function stopTimer(exec, id) {
    const r = await exec.run('systemctl', ['stop', `${timerUnit(id)}.timer`], { privileged: true });
    return r.code === 0;
}

/**
 * Put the snapshot back: each file with its mode (a file that did not exist is removed), ufw in its old state
 * (`reload` skips an inactive ufw, so an active one comes back with `enable`), then read back: the live firewall
 * must be what `ufw status verbose` said before the change. Answers null or the error.
 */
async function restore(exec, snap) {
    const putFiles = async (onlyDiffering) => {
        for (const [file, saved] of Object.entries(snap.files)) {
            const now = await exec.readFile(file, { privileged: true });
            if (saved == null) { if (now != null) await exec.removeFile(file, { privileged: true }); continue; }
            if (onlyDiffering && now === saved.content && ((await exec.stat(file)) || {}).mode === saved.mode) continue;
            await exec.writeFile(file, saved.content, { privileged: true, mode: saved.mode });
        }
    };
    try {
        await putFiles(false);
        const live = await readLive(exec);
        if (!live) return 'ufw status could not be read';
        const cmd = snap.wasActive ? (live.active ? ['reload'] : ['--force', 'enable']) : (live.active ? ['disable'] : null);
        if (cmd) {
            const r = await exec.run('ufw', cmd, { privileged: true });
            if (r.code !== 0) return `ufw ${cmd.join(' ')} failed: ${(r.stderr || '').trim().slice(0, 300)}`;
        }
        // enable/disable rewrite ufw.conf: the saved one goes back as it was, mode included.
        await putFiles(true);
        const after = await readLive(exec);
        if (!after) return 'ufw status could not be read back';
        if (after.text !== parseStatus(snap.before).text) return 'the firewall read back is not the one saved before the change';
        return null;
    } catch (err) {
        return String(err && err.message ? err.message : err).slice(0, 300);
    }
}

/**
 * Restore the pending change, deciding `restore` for it unless `keep` was decided first. `id` (the armed timer
 * passes its own) limits it to that revision: any other pending revision is left alone.
 * Answers { rolledBack, pending, id?, kept?, stale?, error?, timer?, recovery? }.
 */
async function rollback(ctx, { id = null, by = 'operator', reason = null } = {}) {
    const { exec, inv } = ctx;
    if (id != null && !ID_RE.test(String(id))) throw new FirewallError('--id is not a firewall change id', 1);
    if (!(await exec.isRoot())) throw new FirewallError('ovhost firewall rollback must run as root', 1);
    // No firewall directory: nothing was ever armed with this inventory.
    if (!(await exec.stat(dirOf(inv)))) return rollbackLocked(ctx, { id, by, reason });
    // Two restores of one snapshot at once (apply and its timer, or the operator) step on each other's ufw
    // commands and read-backs, and the loser records a failure (and pages) for rules that came back.
    let held;
    try { held = await takeLock(ctx); } catch (err) {
        const error = `another ovhost firewall keep or restore still holds ${lockFile(inv)}: ${String(err && err.message ? err.message : err).slice(0, 200)}`;
        return { rolledBack: false, pending: true, busy: true, id, error, timer: id ? `${timerUnit(id)}.timer` : null, recovery: recoveryOf(inv) };
    }
    try { return await rollbackLocked(ctx, { id, by, reason }); } finally { await held.release(); }
}

async function rollbackLocked(ctx, { id, by, reason }) {
    const { exec, inv } = ctx;
    const snap = await readJson(exec, pendingFile(inv));
    if (!snap) {
        if (id) await stopTimer(exec, id);
        return { rolledBack: false, pending: false, id };
    }
    if (snap.unreadable || !snap.id || !snap.files) {
        const error = `${pendingFile(inv)} is unreadable: restore by hand`;
        await record(ctx, { outcome: 'restore failed', id: snap.id || null, by, reason, error, recovery: recoveryOf(inv) });
        return { rolledBack: false, pending: true, error, recovery: recoveryOf(inv) };
    }
    if (id && snap.id !== id) {
        // A late timer of another revision: this one has its own timer and its own decision.
        await stopTimer(exec, id);
        return { rolledBack: false, pending: true, stale: true, id, pendingId: snap.id };
    }
    const d = await decide(ctx, snap.id, 'restore', by, reason);
    if (d.decision === 'keep') {
        // apply records a kept change before it drops the snapshot, under this lock: a snapshot still here means
        // apply was lost after deciding, so its outcome (and the pending gauge) is recorded now.
        const last = await readJson(exec, lastFile(inv));
        if (!last || last.id !== snap.id || last.outcome !== 'applied') await record(ctx, { outcome: 'applied', id: snap.id, revision: snap.revision, by: d.by, verified: 'reached', recordedBy: by, reason: d.reason || null });
        await stopTimer(exec, snap.id);
        await exec.removeFile(pendingFile(inv), { privileged: true });
        return { rolledBack: false, pending: false, kept: true, id: snap.id, revision: snap.revision };
    }
    const error = await restore(exec, snap);
    const fwRecovery = recoveryOf(inv);
    if (error) {
        // The snapshot and the timer stay: it retries every RETRY_SECONDS until a restore succeeds.
        await record(ctx, { outcome: 'restore failed', id: snap.id, revision: snap.revision, by, reason: d.reason || reason, error, timer: `${timerUnit(snap.id)}.timer`, recovery: fwRecovery });
        return { rolledBack: false, pending: true, id: snap.id, revision: snap.revision, by, error, timer: `${timerUnit(snap.id)}.timer`, recovery: fwRecovery };
    }
    // Recorded before the snapshot goes: if recording fails, the timer still finds it and restores again.
    await record(ctx, { outcome: 'rolled back', id: snap.id, revision: snap.revision, by, reason: d.reason || reason });
    await stopTimer(exec, snap.id);
    await exec.removeFile(pendingFile(inv), { privileged: true });
    return { rolledBack: true, pending: false, id: snap.id, revision: snap.revision, by, decidedBy: d.by, reason: d.reason || reason, wasActive: snap.wasActive };
}

async function check(ctx, policyText) {
    const policy = parsePolicy(policyText);
    const fw = config(ctx.inv);
    const m = checkManagement(policy, fw.management);
    return { ok: m.ok, missing: m.missing, revision: policy.revision, commands: ufwCommands(policy).map((a) => `ufw ${a.join(' ')}`) };
}

/** What is pending, how it was decided, and the last outcome (a failed restore stays here until one succeeds). */
async function status(ctx) {
    const { exec, inv } = ctx;
    const snap = await readJson(exec, pendingFile(inv));
    const last = await readJson(exec, lastFile(inv));
    const pending = snap ? { id: snap.id || null, revision: snap.revision || null, deadline: snap.deadline ? iso(snap.deadline) : null, decision: snap.id ? await readJson(exec, decisionFile(inv, snap.id)) : null } : null;
    return { pending, last, restoreFailed: !!(snap && last && last.outcome === 'restore failed' && last.id === snap.id) };
}

/**
 * Apply a policy. Result: { exitCode, outcome, ... }. 0 applied and verified · 1 precondition, nothing changed ·
 * 2 policy refused, nothing changed · 3 not verified, rolled back · 4 rollback failed (the armed timer retries).
 * Everything that can refuse is checked before the first effect.
 */
async function apply(ctx, policyText, { selfPath, inventoryFile = null } = {}) {
    const { exec, inv, log = () => {} } = ctx;
    const policy = parsePolicy(policyText);
    const fw = config(inv);
    const m = checkManagement(policy, fw.management);
    if (!m.ok) throw new FirewallError(`the policy drops management access (${m.missing.join('; ')}): nothing applied`);
    if (!fw.declared || !fw.verify) throw new FirewallError('the inventory declares no firewall.verify check from another machine: nothing applied', 1);
    if (!(await exec.isRoot())) throw new FirewallError('ovhost firewall apply must run as root', 1);
    // The timer runs selfPath later, from no working directory: it must be there, by an absolute path.
    if (!selfPath || !path.isAbsolute(selfPath) || !((await exec.stat(selfPath)) || {}).isFile) throw new FirewallError(`the rollback would run ${selfPath || '(nothing)'}, which is not an absolute path to ovhost: nothing applied`, 1);
    if (inventoryFile != null && !path.isAbsolute(inventoryFile)) throw new FirewallError('--inventory must be an absolute path for the armed rollback: nothing applied', 1);
    if (!((await exec.stat(fw.verify.argv[0])) || {}).isFile) throw new FirewallError(`firewall.verify: ${fw.verify.argv[0]} does not exist: nothing applied`, 1);
    const before = await exec.run('ufw', ['status', 'verbose'], { privileged: true });
    if (before.code !== 0 || !/^Status:/m.test(before.stdout || '')) throw new FirewallError(`ufw status failed: ${(before.stderr || '').trim().slice(0, 200)}: nothing applied`, 1);
    if (await exec.readFile(pendingFile(inv), { privileged: true }) != null) throw new FirewallError('a firewall change is still pending: run ovhost firewall status, then ovhost firewall rollback', 1);
    const files = {};
    for (const f of UFW_FILES) {
        const content = await exec.readFile(f, { privileged: true });
        const st = content == null ? null : await exec.stat(f);
        files[f] = content == null ? null : { content, mode: st ? st.mode & 0o7777 : 0o644 };
    }
    const start = await exec.now();
    const id = `${iso(start).replace(/[-:]/g, '').replace(/\..*/, '')}-${policy.revision.slice(0, 8)}-${crypto.randomBytes(4).toString('hex')}`;
    const deadline = start + fw.confirmSeconds * 1000;
    const wasActive = parseStatus(before.stdout).active;

    // Effects from here. Root-only directory: the snapshot holds the rules, which outsiders need not read.
    await exec.mkdir(dirOf(inv), { owner: 'root', mode: 0o700 });
    const snap = { id, revision: policy.revision, policy: { incoming: policy.incoming, outgoing: policy.outgoing, allow: policy.allow.map(({ port, proto: p, from }) => ({ port, proto: p, from })) }, wasActive, before: before.stdout, files, armedAt: start, deadline };
    if (!(await exec.createExclusive(pendingFile(inv), JSON.stringify(snap)))) throw new FirewallError('a firewall change is still pending: run ovhost firewall status, then ovhost firewall rollback', 1);

    // The rollback is armed before any rule changes, so even a lost session gets the old rules back. It names this
    // revision, and repeats until it has restored them or found the change kept.
    const self = ['firewall', 'rollback', '--id', id, ...(inventoryFile ? ['--inventory', inventoryFile] : [])];
    const arm = await exec.run('systemd-run', ['--unit', timerUnit(id), '--description', 'ovhost: restore the previous firewall rules',
        `--on-active=${fw.confirmSeconds}s`, `--on-unit-active=${RETRY_SECONDS}s`, '-p', 'RuntimeMaxSec=120', '--', selfPath, ...self], { privileged: true });
    if (arm.code !== 0) {
        await exec.removeFile(pendingFile(inv), { privileged: true });
        throw new FirewallError(`could not arm the automatic rollback (${(arm.stderr || '').trim().slice(0, 200)}): nothing applied`, 1);
    }
    await writeMetrics(ctx, { pending: true, restoreFailed: false });
    log(`rollback armed: ${timerUnit(id)}.timer restores the previous rules in ${fw.confirmSeconds} s unless revision ${policy.revision.slice(0, 12)} is verified`);

    let failure = null;
    for (const a of ufwCommands(policy)) {
        const r = await exec.run('ufw', a, { privileged: true });
        if (r.code !== 0) { failure = `ufw ${a.join(' ')} failed`; break; }
    }
    let verified = 'not run';
    let live = null;
    if (!failure) {
        // The check proves something only about the firewall it ran against: that must be this revision, before and after.
        live = await readLive(exec);
        const wrong = liveIsRevision(live, policy, fw.management);
        if (wrong) failure = `the live firewall is not revision ${policy.revision.slice(0, 12)} (${wrong})`;
    }
    if (!failure) {
        const v = await exec.run(fw.verify.argv[0], fw.verify.argv.slice(1), { as: fw.verify.as || undefined, timeoutMs: fw.verify.timeoutMs });
        // Only exit 1 says the port was refused; any other failure is the observer's own and proves nothing about the host.
        verified = v.code === 0 ? 'reached' : v.code === 1 ? 'refused' : 'unknown';
        if (verified === 'refused') failure = 'the independent check could not reach the management port';
        else if (verified === 'unknown') failure = 'the independent check gave no answer (the observer, not the host, may be at fault)';
    }
    if (!failure) {
        const after = await readLive(exec);
        if (!after || after.text !== live.text) { verified = 'unproven'; failure = 'the firewall changed while the independent check ran'; }
    }
    if (!failure && (await exec.now()) >= deadline) { verified = 'unproven'; failure = `verified only after the ${fw.confirmSeconds} s deadline`; }

    if (!failure) {
        // Decide, record and drop the snapshot under the lock the timer and the operator take too, so none of them
        // sees a half-finished keep (and one that finds a kept snapshot knows apply was lost).
        let held = null;
        try { held = await takeLock(ctx); } catch (err) {
            failure = `could not take ${lockFile(inv)} to keep the change: ${String(err && err.message ? err.message : err).slice(0, 200)}`;
        }
        if (held) {
            try {
                // The wait for the lock counts against the deadline too.
                if ((await exec.now()) >= deadline) { verified = 'unproven'; failure = `verified only after the ${fw.confirmSeconds} s deadline`; }
                else {
                    const d = await decide(ctx, id, 'keep', 'apply', `revision ${policy.revision} reached from outside`);
                    if (d.decision === 'keep') {
                        // Kept is final: a timer that still fires finds the decision and only stops itself.
                        await record(ctx, { outcome: 'applied', id, revision: policy.revision, by: 'apply', verified });
                        const stopped = await stopTimer(exec, id);
                        await exec.removeFile(pendingFile(inv), { privileged: true });
                        return { exitCode: 0, outcome: 'applied', id, revision: policy.revision, verified, timerStopped: stopped };
                    }
                    failure = `the armed rollback decided first (${d.by}, ${d.at || 'at an unknown time'})`;
                }
            } finally { await held.release(); }
        }
    }
    const rb = await rollback(ctx, { by: 'apply', reason: failure });
    if (rb.rolledBack || (!rb.pending && !rb.kept)) return { exitCode: 3, outcome: 'rolled back', id, revision: policy.revision, verified, reason: failure };
    return { exitCode: 4, outcome: 'manual intervention', id, revision: policy.revision, verified, reason: failure, error: rb.error, timer: `${timerUnit(id)}.timer`, recovery: fw.recovery };
}

module.exports = { apply, rollback, status, check, parsePolicy, parseStatus, checkManagement, config, ufwCommands, FirewallError, UFW_FILES };
