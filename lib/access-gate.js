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

// The generated gate (openvibe-agents ds-access.js gateScript), line by line: after `#!/bin/bash`, these lines in this
// order, then only `re_<action>_<arg>='<regex>'` definitions and `if [[ … ]]; then log …; exec …; fi` matches, then
// `deny`. Comments (`#` in column 1) and empty lines are free. Anything else is not the generated gate.
const PREAMBLE = [
    'set -u', 'umask 022', 'cmd="${SSH_ORIGINAL_COMMAND:-}"',
    'log() { logger -t ovx-gate -p auth.info -- "$1" 2>/dev/null || true; }',
    'deny() { log "denied: ${cmd:0:200}"; echo "ovx-gate: not allowed" >&2; exit 126; }',
    "safe='^[A-Za-z0-9 ._:/=,@+-]*$'", '[[ ${#cmd} -le 512 && "$cmd" =~ $safe ]] || deny', 'read -r -a w <<< "$cmd"', 'n=${#w[@]}',
];
const EXEC_PLAIN = 'exec "${w[@]}"';
const EXEC_SUDO = 'exec sudo -n -- "${w[@]:1}"';
// Programs the gate may exec directly (no sudo): the registry's `echo ok` ping and `journalctl` reads. Anything else
// (a shell, an interpreter, an editor) is refused here until it is added on purpose.
const PLAIN_PROGRAMS = ['echo', 'journalctl'];
const LITERAL_WORD = /^[A-Za-z0-9._:/=,@+-]+$/;
// An argument regex that accepts any of these lets the caller pass a path or an arbitrary option.
const REGEX_PROBES = ['/bin/bash', '../../etc/shadow', '--inventory=/tmp/x', '-c', 'x;y'];

/** Why an argument regex is not one the generator would write (anchored ERE, no escapes or quotes), or null. */
function regexProblem(body) {
    if (!/^\^.*\$$/.test(body)) return 'is not anchored ^…$';
    if (/[\\'"`]|\(\?/.test(body)) return 'uses escapes, quotes or groups the generator never writes';
    let depth = 0;
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c === '[') {
            const j = body.indexOf(']', i + 2);
            if (j < 0) return 'has an unclosed bracket';
            if (body.slice(i + 1, j).includes('[')) return 'uses a [:class:] or nested bracket the generator never writes';
            i = j;
            continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        else if (c === '|' && depth === 0) return 'has an alternative outside parentheses: the anchors do not hold';
        if (depth < 0) return 'has unbalanced parentheses';
    }
    if (depth) return 'has unbalanced parentheses';
    let re;
    try { re = new RegExp(body); } catch { return 'is not a valid regex'; }
    const hit = REGEX_PROBES.find((w) => re.test(w));
    return hit ? `accepts ${hit}: the caller could pass a path or any option` : null;
}

/** The gate's allowed command shapes, e.g. `sudo ovhost deploy <svc>`. Every line is checked against the generator's grammar. */
function readGate(text, add) {
    const src = String(text || '');
    const all = src.split('\n');
    const allowed = [];
    const err = (m) => add('error', 'gate', `${GATE} ${m}`);
    if (all[0] !== '#!/bin/bash') err('does not start with #!/bin/bash: not the generated gate');
    const code = all.map((l, i) => ({ l, at: i + 1 })).filter(({ l, at }) => at > 1 && l !== '' && !l.startsWith('#'));
    let k = 0;
    while (k < PREAMBLE.length && code[k] && code[k].l === PREAMBLE[k]) k += 1;
    if (k < PREAMBLE.length) err(`${code[k] ? `line ${code[k].at}` : 'the end'} is not the generated preamble's \`${PREAMBLE[k]}\`: not the generated gate (it must read SSH_ORIGINAL_COMMAND, refuse unsafe characters and split it into words)`);
    const body = code.slice(k);
    if (body.length && body[body.length - 1].l === 'deny') body.pop();
    else err('does not end with deny: an unmatched command would not be refused');
    const defs = new Map();
    for (const { l, at } of body) {
        const def = /^(re_[A-Za-z0-9_]+)='([^']*)'$/.exec(l);
        if (def) {
            const problem = regexProblem(def[2]);
            if (problem) err(`line ${at}: ${def[1]} ${problem}`);
            defs.set(def[1], { body: def[2], ok: !problem });
            continue;
        }
        const shape = /^if \[\[ (.+) \]\]; then (.*); fi$/.exec(l);
        if (!shape) {
            err(/\bexec\b/.test(l) ? `line ${at} runs a command outside an allowlisted match` : `line ${at} is not part of the generated gate: ${l.slice(0, 120)}`);
            continue;
        }
        const then = /^log "ok: ([A-Za-z0-9_.-]+) \$cmd"; (.+)$/.exec(shape[2]);
        if (!then || (then[2] !== EXEC_PLAIN && then[2] !== EXEC_SUDO)) {
            err(`line ${at} runs \`${shape[2].slice(0, 120)}\`: a match may only log and run ${EXEC_PLAIN} or ${EXEC_SUDO}`);
            continue;
        }
        const action = then[1];
        const viaSudo = then[2] === EXEC_SUDO;
        let count = null;
        let bad = null;
        const words = [];
        for (const c of shape[1].split(' && ')) {
            const num = /^\$n -eq (\d+)$/.exec(c);
            const lit = /^"\$\{w\[(\d+)\]\}" == '([^']*)'$/.exec(c);
            const re = /^"\$\{w\[(\d+)\]\}" =~ \$(re_[A-Za-z0-9_]+)$/.exec(c);
            if (num && count === null) count = Number(num[1]);
            else if (lit && LITERAL_WORD.test(lit[2]) && words[Number(lit[1])] === undefined) words[Number(lit[1])] = lit[2];
            else if (re && words[Number(re[1])] === undefined) {
                if (!defs.has(re[2])) { bad = `uses $${re[2]} before it is defined`; break; }
                const prefix = `re_${action.replace(/\W/g, '_')}_`;
                words[Number(re[1])] = `<${re[2].startsWith(prefix) ? re[2].slice(prefix.length) : re[2].replace(/^re_/, '')}>`;
            } else { bad = `has a condition the generator does not write: ${c.slice(0, 120)}`; break; }
        }
        if (bad) { err(`line ${at} ${bad}`); continue; }
        if (count === null) { err(`line ${at} does not fix the number of words: extra arguments would pass`); continue; }
        if (words.length !== count || [...words.keys()].some((i) => words[i] === undefined)) { err(`line ${at} does not check each of its ${count} word(s) exactly once`); continue; }
        if (!words[0] || words[0].startsWith('<')) { err(`line ${at} lets the caller choose the program`); continue; }
        if (viaSudo) {
            if (words[0] !== 'sudo') { err(`line ${at} runs its words after the first as root, but the first is ${words[0]}, not sudo`); continue; }
            if (!words[1] || words[1].startsWith('<')) { err(`line ${at} lets the caller choose what runs as root`); continue; }
            if (`/usr/local/bin/${words[1]}` !== OVHOST) { err(`line ${at} runs ${words[1]} as root: only ovhost may`); continue; }
        } else if (!PLAIN_PROGRAMS.includes(words[0])) {
            err(`line ${at} runs ${words[0]}: without sudo the gate may run only ${PLAIN_PROGRAMS.join(', ')}`);
            continue;
        }
        allowed.push({ action, command: words.join(' ') });
    }
    if (!allowed.length) err('allows no command');
    return allowed;
}

/** sudoers lines as sudo reads them: continuations joined, comments dropped (`#123` is a uid, `#include` a directive). */
function sudoersLines(text) {
    const out = [];
    let cur = '';
    for (const raw of String(text || '').split('\n')) {
        if (/\\\s*$/.test(raw)) { cur += `${raw.replace(/\\\s*$/, '')} `; continue; }
        const l = (cur + raw).trim();
        cur = '';
        if (!l || (l.startsWith('#') && !/^#(\d|include(dir)?\s)/.test(l))) continue;
        out.push(l);
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

/** sudoers lines naming the user (by name, #uid, any of its groups as %name/%#gid/%:name, a netgroup, or ALL) must be exactly `<user> ALL=(root) NOPASSWD: /usr/local/bin/ovhost`. */
function readSudoers(file, text, who, add) {
    let grants = 0;
    const exact = new RegExp(`^${who.user}\\s+ALL\\s*=\\s*\\(root\\)\\s+NOPASSWD:\\s*${OVHOST.replace(/\//g, '\\/')}$`);
    const includes = [];
    for (const l of sudoersLines(text)) {
        const inc = /^[@#](include|includedir)\s+(.+)$/.exec(l);
        if (inc) { includes.push({ dir: inc[1] === 'includedir', path: inc[2].trim().replace(/^"(.*)"$/, '$1') }); continue; }
        const tokens = l.split(/[\s,=()!]+/).flatMap((t) => [t, ...t.split(':')]).filter(Boolean);
        const hit = tokens.find((t) => who.names.has(t) || t.startsWith('+')) || (/^ALL\b/.test(l) ? 'ALL' : null);
        if (!hit) continue;
        if (exact.test(l)) grants += 1;
        else add('error', 'sudoers', `${file} gives ${who.user}${hit === who.user ? '' : ` (as ${hit})`} more than ${OVHOST}: ${l.slice(0, 120)}`);
    }
    return { grants, includes };
}

async function check(exec, { user = 'ovbroker' } = {}) {
    if (!USER_RE.test(user)) throw new Error(`not a user name: ${user}`);
    const findings = [];
    const add = (level, area, message) => findings.push({ level, area, message });
    const seen = { user: false, gate: false, keys: false, sudo: false };

    // ── the user and its groups ──
    const pw = lines(await exec.readFile('/etc/passwd')).map((l) => l.split(':')).find((f) => f[0] === user);
    const home = pw ? pw[5] : `/home/${user}`;
    // What sudoers can name this user by: the name, #uid and (below) each of its groups.
    const who = { user, names: new Set([user]) };
    if (!pw) add('error', 'user', `no user ${user}`);
    else {
        seen.user = true;
        who.names.add(`#${pw[2]}`);
        if (pw[2] === '0') add('error', 'user', `${user} has uid 0 (root)`);
        const groups = lines(await exec.readFile('/etc/group')).map((l) => l.split(':'));
        const mine = groups.filter((g) => g[2] === pw[3] || String(g[3] || '').split(',').includes(user));
        for (const g of mine) who.names.add(`%${g[0]}`).add(`%:${g[0]}`).add(`%#${g[2]}`);
        const bad = mine.filter((g) => PRIVILEGED_GROUPS.includes(g[0])).map((g) => g[0]);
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
            // sshd reads option names in any case; a second command= must not ride along with the gate's.
            const commands = options.filter((o) => /^command=/i.test(o));
            if (commands.length > 1) add('error', 'keys', `${where} has ${commands.length} command= options: only the one forcing ${GATE} may be there`);
            else if (commands.length !== 1 || commands[0].slice('command='.length) !== `"${GATE}"`) add('error', 'keys', `${where} is not forced to ${GATE}`);
            const loose = lower.filter((o) => LOOSENING.includes(o.split('=')[0]));
            if (loose.length) add('error', 'keys', `${where} re-opens ${loose.map((o) => o.split('=')[0]).join(', ')}`);
        });
        if (!keys) add('error', 'keys', `${akFile} holds no key`);
        else if (findings.length === before) add('ok', 'keys', `${keys} key(s), each forced to ${GATE} with restrict${keys > 1 ? ' (more than one: a key rotation is not finished)' : ''}`);
    }

    // ── sudoers ──
    // /etc/sudoers, everything it @includes or @includedirs (followed as sudo does, relative to the including file),
    // and /etc/sudoers.d in any case. Every file read must be root's: a file others can write is root for them.
    let grants = 0;
    const dirFiles = async (dir) => ((await exec.readdir(dir)) || []).filter((d) => !d.isDir && !d.name.startsWith('.') && !d.name.endsWith('~')).map((d) => path.join(dir, d.name)).sort();
    const read = new Set();
    const queue = [SUDOERS];
    let followed = false;
    while (queue.length) {
        const f = queue.shift();
        if (read.has(f)) continue;
        read.add(f);
        const text = await exec.readFile(f, { privileged: true });
        if (text != null) {
            const before = findings.length;
            const r = readSudoers(f, text, who, add);
            if (r.grants || findings.length > before) seen.sudo = true;
            grants += r.grants;
            const st = await exec.stat(f);
            if (st && (st.uid !== 0 || writableByOthers(st))) add('error', 'sudoers', `${f} must be root's and writable by root only (owner ${st.owner}, mode ${st.mode.toString(8)})`);
            const found = [];
            for (const inc of r.includes) {
                if (inc.path.includes('%')) { add('error', 'sudoers', `${f} includes ${inc.path.slice(0, 120)}: a path with % escapes is not followed by this check`); continue; }
                const target = path.resolve(path.dirname(f), inc.path);
                if (inc.dir) found.push(...(await dirFiles(target)));
                else found.push(target);
            }
            // An include is read where it stands, before the rest of the queue.
            queue.unshift(...found);
        }
        if (!queue.length && !followed) { followed = true; queue.push(...(await dirFiles(SUDOERS_DIR))); }
    }
    const sudoErrors = findings.some((f) => f.area === 'sudoers' && f.level === 'error');
    if (grants && !sudoErrors) add('ok', 'sudoers', `${user} may sudo ${OVHOST} and nothing else`);
    else if (!grants && !sudoErrors) add('error', 'sudoers', `no sudoers entry lets ${user} run ${OVHOST}: the gate's ovhost actions would fail`);

    const errors = findings.filter((f) => f.level === 'error').length;
    const state = !Object.values(seen).some(Boolean) ? 'absent' : errors ? 'loose' : 'installed';
    return { user, state, ok: state === 'installed', errors, keys, allowed, findings };
}

module.exports = { check, splitKeyLine, readGate, GATE, OVHOST };
