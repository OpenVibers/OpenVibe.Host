'use strict';
/**
 * `ovhost access-gate`: a read-only check of the agent access broker's host side (openvibe-agents
 * docs/access.md). The broker's key may only run the allowlisted commands of /usr/local/bin/ovx-gate,
 * and its user may only sudo /usr/local/bin/ovhost. This reads /etc/passwd, /etc/group, the gate,
 * the user's authorized_keys and the sudoers files, and says whether that is so. It changes nothing
 * and never prints a key.
 *
 * state: installed (every check passed) · absent (nothing installed: the broker still uses the
 * owner's ssh login) · loose (something is installed but not restricted as it must be).
 */
const path = require('path');

const GATE = '/usr/local/bin/ovx-gate';
const OVHOST = '/usr/local/bin/ovhost';
const SUDOERS = '/etc/sudoers';
const SUDOERS_DIR = '/etc/sudoers.d';
// Membership in any of these is root (or close to it) without sudoers.
const PRIVILEGED_GROUPS = ['root', 'sudo', 'wheel', 'admin', 'docker', 'lxd'];
// authorized_keys options that would undo `restrict`.
const LOOSENING = ['pty', 'port-forwarding', 'agent-forwarding', 'x11-forwarding', 'user-rc', 'permitopen', 'permitlisten', 'environment'];
const KEY_TYPE = /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-\S+|sk-\S+)$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

const writableByOthers = (st) => (st.mode & 0o022) !== 0;
const lines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/** Split an authorized_keys line into its options (or null) and the key type, honouring quotes. */
function splitKeyLine(line) {
    let i = 0;
    let quoted = false;
    for (; i < line.length; i++) {
        const c = line[i];
        if (c === '"' && line[i - 1] !== '\\') quoted = !quoted;
        else if (!quoted && (c === ' ' || c === '\t')) break;
    }
    const first = line.slice(0, i);
    if (KEY_TYPE.test(first)) return { options: null, type: first };
    const options = [];
    let cur = '';
    quoted = false;
    for (const c of first) {
        if (c === '"') quoted = !quoted;
        if (c === ',' && !quoted) { options.push(cur); cur = ''; } else cur += c;
    }
    options.push(cur);
    return { options, type: line.slice(i).trim().split(/\s+/)[0] || '' };
}

/** The gate's allowed command shapes: `sudo ovhost deploy <arg>`, one per `if [[ … ]]; then … exec …; fi` line. */
function readGate(text, add) {
    const src = String(text || '');
    const all = src.split('\n');
    const allowed = [];
    if (all[0] !== '#!/bin/bash') add('error', 'gate', `${GATE} does not start with #!/bin/bash: not the generated gate`);
    if (!src.includes('cmd="${SSH_ORIGINAL_COMMAND:-}"')) add('error', 'gate', `${GATE} does not read SSH_ORIGINAL_COMMAND: not the generated gate`);
    const body = all.map((l) => l.trim()).filter(Boolean);
    if (body[body.length - 1] !== 'deny') add('error', 'gate', `${GATE} does not end with deny: an unmatched command would not be refused`);
    let action = null;
    all.forEach((raw, n) => {
        const l = raw.trim();
        if (/^#\s*[\w.-]+$/.test(l) && n > 0) { action = l.replace(/^#\s*/, ''); return; }
        if (/\beval\b|\bsource\b|^\.\s/.test(l)) { add('error', 'gate', `${GATE} line ${n + 1} evaluates text: refused`); return; }
        if (!/\bexec\b/.test(l)) return;
        const m = /^if \[\[ (.+) \]\]; then .*exec .*; fi$/.exec(l);
        if (!m) { add('error', 'gate', `${GATE} line ${n + 1} runs a command outside an allowlisted match`); return; }
        const conds = m[1].split(' && ');
        const words = [];
        for (const c of conds) {
            const lit = /^"\$\{w\[(\d+)\]\}" == '([^']*)'$/.exec(c);
            const re = /^"\$\{w\[(\d+)\]\}" =~ \$(re_\w+)$/.exec(c);
            // The generator names each regex re_<action>_<arg>.
            const prefix = `re_${String(action).replace(/\W/g, '_')}_`;
            if (lit) words[Number(lit[1])] = lit[2];
            else if (re) words[Number(re[1])] = `<${re[2].startsWith(prefix) ? re[2].slice(prefix.length) : re[2].replace(/^re_/, '')}>`;
        }
        if (!conds.some((c) => /^\$n -eq \d+$/.test(c))) { add('error', 'gate', `${GATE} line ${n + 1} does not fix the number of words: extra arguments would pass`); return; }
        if (!words[0] || words[0].startsWith('<')) { add('error', 'gate', `${GATE} line ${n + 1} lets the caller choose the program`); return; }
        if (words[0] === 'sudo' && (!words[1] || words[1].startsWith('<'))) { add('error', 'gate', `${GATE} line ${n + 1} lets the caller choose what runs as root`); return; }
        allowed.push({ action: action || '?', command: words.filter((w) => w !== undefined).join(' ') });
    });
    if (!allowed.length) add('error', 'gate', `${GATE} allows no command`);
    return allowed;
}

/** sudoers lines naming `user` must be exactly `<user> ALL=(root) NOPASSWD: /usr/local/bin/ovhost`. */
function readSudoers(file, text, user, add) {
    let grants = 0;
    const exact = new RegExp(`^${user}\\s+ALL\\s*=\\s*\\(root\\)\\s+NOPASSWD:\\s*${OVHOST.replace(/\//g, '\\/')}$`);
    const names = new RegExp(`(^|[^A-Za-z0-9_-])${user}([^A-Za-z0-9_-]|$)`);
    lines(text).forEach((l) => {
        if (!names.test(l)) return;
        if (exact.test(l)) grants += 1;
        else add('error', 'sudoers', `${file} gives ${user} more than ${OVHOST}: ${l.slice(0, 120)}`);
    });
    return grants;
}

async function check(exec, { user = 'ovbroker' } = {}) {
    if (!USER_RE.test(user)) throw new Error(`not a user name: ${user}`);
    const findings = [];
    const add = (level, area, message) => findings.push({ level, area, message });
    const seen = { user: false, gate: false, keys: false, sudo: false };

    // ── the user and its groups ──
    const pw = lines(await exec.readFile('/etc/passwd')).map((l) => l.split(':')).find((f) => f[0] === user);
    const home = pw ? pw[5] : `/home/${user}`;
    if (!pw) add('error', 'user', `no user ${user}`);
    else {
        seen.user = true;
        if (pw[2] === '0') add('error', 'user', `${user} has uid 0 (root)`);
        const groups = lines(await exec.readFile('/etc/group')).map((l) => l.split(':'));
        const bad = groups.filter((g) => PRIVILEGED_GROUPS.includes(g[0]) && (g[2] === pw[3] || String(g[3] || '').split(',').includes(user))).map((g) => g[0]);
        if (bad.length) add('error', 'user', `${user} is in ${bad.join(', ')}: that is root without the gate`);
        else add('ok', 'user', `${user} exists (home ${home}) and is in no admin group`);
    }

    // ── the gate ──
    let allowed = [];
    const gst = await exec.stat(GATE);
    if (!gst) add('error', 'gate', `${GATE} is not installed`);
    else {
        seen.gate = true;
        if (gst.isSymlink || !gst.isFile) add('error', 'gate', `${GATE} is not a regular file`);
        else if (gst.uid !== 0 || writableByOthers(gst)) add('error', 'gate', `${GATE} must be root's and writable by root only (owner ${gst.owner}, mode ${gst.mode.toString(8)})`);
        allowed = readGate(await exec.readFile(GATE), add);
        if (!findings.some((f) => f.area === 'gate' && f.level === 'error')) add('ok', 'gate', `${GATE} allows ${new Set(allowed.map((a) => a.action)).size} action(s) and refuses everything else`);
    }

    // ── authorized_keys ──
    let keys = 0;
    const sshDir = path.join(home, '.ssh');
    const akFile = path.join(sshDir, 'authorized_keys');
    const dst = await exec.stat(sshDir);
    const ast = await exec.stat(akFile);
    if (!ast) add('error', 'keys', `${akFile} is not installed`);
    else {
        seen.keys = true;
        if (dst && (dst.owner !== user && dst.uid !== 0)) add('error', 'keys', `${sshDir} belongs to ${dst.owner}`);
        if (dst && writableByOthers(dst)) add('error', 'keys', `${sshDir} is writable by others (mode ${dst.mode.toString(8)})`);
        if (ast.isSymlink) add('error', 'keys', `${akFile} is a symlink`);
        if ((ast.owner !== user && ast.uid !== 0) || writableByOthers(ast)) add('error', 'keys', `${akFile} must be ${user}'s and writable by it only (owner ${ast.owner}, mode ${ast.mode.toString(8)})`);
        const before = findings.length;
        lines(await exec.readFile(akFile, { privileged: true })).forEach((l, i) => {
            keys += 1;
            const { options } = splitKeyLine(l);
            const where = `${akFile} key ${i + 1}`;
            if (!options) { add('error', 'keys', `${where} has no options: it opens a full shell`); return; }
            const lower = options.map((o) => o.toLowerCase());
            if (!lower.includes('restrict')) add('error', 'keys', `${where} lacks restrict (pty, forwarding and user rc stay open)`);
            if (!options.includes(`command="${GATE}"`)) add('error', 'keys', `${where} is not forced to ${GATE}`);
            const loose = lower.filter((o) => LOOSENING.includes(o.split('=')[0]));
            if (loose.length) add('error', 'keys', `${where} re-opens ${loose.map((o) => o.split('=')[0]).join(', ')}`);
        });
        if (!keys) add('error', 'keys', `${akFile} holds no key`);
        else if (findings.length === before) add('ok', 'keys', `${keys} key(s), each forced to ${GATE} with restrict${keys > 1 ? ' (more than one: a key rotation is not finished)' : ''}`);
    }

    // ── sudoers ──
    let grants = 0;
    const sudoFiles = [SUDOERS, ...((await exec.readdir(SUDOERS_DIR)) || []).filter((d) => !d.isDir && !d.name.startsWith('.') && !d.name.endsWith('~')).map((d) => path.join(SUDOERS_DIR, d.name)).sort()];
    for (const f of sudoFiles) {
        const text = await exec.readFile(f, { privileged: true });
        if (text == null) continue;
        const before = findings.length;
        const g = readSudoers(f, text, user, add);
        if (g || findings.length > before) {
            seen.sudo = true;
            const st = await exec.stat(f);
            if (st && (st.uid !== 0 || writableByOthers(st))) add('error', 'sudoers', `${f} must be root's and writable by root only (owner ${st.owner}, mode ${st.mode.toString(8)})`);
        }
        grants += g;
    }
    if (grants) add('ok', 'sudoers', `${user} may sudo ${OVHOST} and nothing else`);
    else if (!findings.some((f) => f.area === 'sudoers')) add('error', 'sudoers', `no sudoers entry lets ${user} run ${OVHOST}: the gate's ovhost actions would fail`);

    const errors = findings.filter((f) => f.level === 'error').length;
    const state = !Object.values(seen).some(Boolean) ? 'absent' : errors ? 'loose' : 'installed';
    return { user, state, ok: state === 'installed', errors, keys, allowed, findings };
}

module.exports = { check, splitKeyLine, readGate, GATE, OVHOST };
