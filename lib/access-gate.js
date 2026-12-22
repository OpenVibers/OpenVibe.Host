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
// The options the caller may choose through an argument regex (the registry's `^--(wait-idle|restart)$`, and read-only
// switches). Anything else, --force or --inventory=<a file the broker wrote> among them, is the operator's to type.
const SAFE_OPTIONS = ['--wait-idle', '--restart', '--no-fetch', '--json', '--dry-run'];
// Every character a gate word can hold: the preamble refuses the rest, and read -a splits on the space.
const WORD_CHARS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:/=,@+-'];
const NFA_MAX = 5000;
const SEARCH_MAX = 20000;

/**
 * The body of an anchored argument regex (between ^ and $) as an NFA over WORD_CHARS. Only the ERE the generator
 * writes is read: characters, `.`, `[…]`, `( | )`, and one of ? * + {m} {m,} {m,n} after an atom; anything else
 * throws, so a regex this check cannot read is refused rather than guessed at.
 */
function compileEre(src) {
    let i = 0;
    const fail = (m) => { throw new Error(m); };
    const atom = () => {
        const c = src[i];
        if (c === '(') {
            i += 1;
            const n = alt();
            if (src[i] !== ')') fail('has unbalanced parentheses');
            i += 1;
            return n;
        }
        if (c === '[') {
            let s = i + 1;
            if (src[s] === '^') s += 1;
            if (src[s] === ']') fail('starts a bracket with ], which this check does not read');
            const j = src.indexOf(']', s);
            if (j < 0) fail('has an unclosed bracket');
            const inner = src.slice(i + 1, j);
            let re;
            try { re = new RegExp(`^[${inner}]$`); } catch { fail('has a bracket that is not valid'); }
            i = j + 1;
            return { set: WORD_CHARS.filter((ch) => re.test(ch)) };
        }
        if (c === '.') { i += 1; return { set: WORD_CHARS }; }
        if ('*+?{}]^$|)'.includes(c)) fail(`has ${c} where this check expects a character`);
        i += 1;
        return { set: WORD_CHARS.includes(c) ? [c] : [] };
    };
    const repeat = () => {
        let n = atom();
        const q = src[i];
        if (q === '?' || q === '*' || q === '+') {
            i += 1;
            n = { rep: n, min: q === '+' ? 1 : 0, max: q === '?' ? 1 : Infinity };
        } else if (q === '{') {
            const b = /^\{(\d{1,3})(,(\d{0,3}))?\}/.exec(src.slice(i));
            if (!b) fail('has a { that is not a bound');
            const min = Number(b[1]);
            const max = b[2] === undefined ? min : b[3] === '' ? Infinity : Number(b[3]);
            if (max < min || min > 255 || (max !== Infinity && max > 255)) fail('has a bound out of range');
            i += b[0].length;
            n = { rep: n, min, max };
        }
        if (i < src.length && '?*+{'.includes(src[i]) && n.rep) fail('stacks quantifiers');
        return n;
    };
    const concat = () => {
        const seq = [];
        while (i < src.length && src[i] !== '|' && src[i] !== ')') seq.push(repeat());
        if (!seq.length) fail('has an empty alternative');
        return { seq };
    };
    const alt = () => {
        const alts = [concat()];
        while (src[i] === '|') { i += 1; alts.push(concat()); }
        return alts.length > 1 ? { alt: alts } : alts[0];
    };
    const ast = alt();
    if (i < src.length) fail('has unbalanced parentheses');

    const states = [];
    const state = () => {
        if (states.length >= NFA_MAX) fail('is too large for this check to read');
        states.push({ eps: [], on: [] });
        return states.length - 1;
    };
    const frag = (n) => {
        if (n.set) { const s = state(); const e = state(); states[s].on.push([new Set(n.set), e]); return { s, e }; }
        if (n.alt) {
            const s = state(); const e = state();
            for (const a of n.alt) { const f = frag(a); states[s].eps.push(f.s); states[f.e].eps.push(e); }
            return { s, e };
        }
        const s = state();
        let end = s;
        const link = (f) => { states[end].eps.push(f.s); end = f.e; };
        if (n.seq) { n.seq.forEach((m) => link(frag(m))); return { s, e: end }; }
        for (let k = 0; k < n.min; k++) link(frag(n.rep));
        if (n.max === Infinity) {
            const f = frag(n.rep);
            const e = state();
            states[end].eps.push(f.s, e);
            states[f.e].eps.push(f.s, e);
            end = e;
        } else {
            const e = state();
            for (let k = n.min; k < n.max; k++) { states[end].eps.push(e); link(frag(n.rep)); }
            states[end].eps.push(e);
            end = e;
        }
        return { s, e: end };
    };
    const { s, e } = frag(ast);
    return { states, start: s, accept: e };
}

/** The shortest word the regex accepts that `track` calls bad (null if none); a search too large counts as found. */
function findWord(nfa, track) {
    const close = (set) => {
        const out = new Set(set);
        const stack = [...set];
        while (stack.length) for (const t of nfa.states[stack.pop()].eps) if (!out.has(t)) { out.add(t); stack.push(t); }
        return out;
    };
    const key = (set) => [...set].sort((a, b) => a - b).join(',');
    const seen = new Set();
    let queue = [{ set: close([nfa.start]), t: track.start, word: '' }];
    while (queue.length) {
        const next = [];
        for (const { set, t, word } of queue) {
            for (const ch of WORD_CHARS) {
                const t2 = track.step(t, ch);
                if (t2 === null) continue;
                const moved = [];
                for (const st of set) for (const [chars, to] of nfa.states[st].on) if (chars.has(ch)) moved.push(to);
                if (!moved.length) continue;
                const set2 = close(moved);
                const word2 = word + ch;
                if (set2.has(nfa.accept) && track.bad(t2)) return word2;
                const k = `${key(set2)}|${t2}`;
                if (seen.has(k)) continue;
                if (seen.size >= SEARCH_MAX || word2.length >= 512) return `${word2}…`;
                seen.add(k);
                next.push({ set: set2, t: t2, word: word2 });
            }
        }
        queue = next;
    }
    return null;
}

// A word that starts with `-` and is not one of SAFE_OPTIONS (tracked as the prefix of a safe option, or '!' once it is none).
const OPTION_TRACK = {
    start: '',
    step: (t, ch) => (t === '' ? (ch === '-' ? '-' : null) : t !== '!' && SAFE_OPTIONS.some((o) => o.startsWith(t + ch)) ? t + ch : '!'),
    bad: (t) => !SAFE_OPTIONS.includes(t),
};
// A word that holds a `/`: a path.
const PATH_TRACK = { start: 0, step: (t, ch) => (t || ch === '/' ? 1 : 0), bad: (t) => t === 1 };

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
    if (hit) return `accepts ${hit}: the caller could pass a path or any option`;
    // The probes above are examples; this reads every word the regex accepts (as bash's =~ does, over the characters
    // the gate lets through): no option but SAFE_OPTIONS, and no path.
    let nfa;
    try { nfa = compileEre(body.slice(1, -1)); } catch (e) { return e.message; }
    const opt = findWord(nfa, OPTION_TRACK);
    if (opt) return opt.endsWith('…') ? 'is too large for this check to search' : `accepts ${opt}: the caller could pass an option the broker may not choose (only ${SAFE_OPTIONS.join(', ')})`;
    const p = findWord(nfa, PATH_TRACK);
    if (p) return p.endsWith('…') ? 'is too large for this check to search' : `accepts ${p}: the caller could pass a path`;
    return null;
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

/**
 * Whether a sudoers line gives every user something: ALL anywhere in a user specification's user list
 * (`ALL ALL=…`, `alice, ALL ALL=…`, `%wheel,ALL ALL=…`), or in a User_Alias (which any user list may then name).
 * ALL in the host, runas or command lists names no user, so it is not read there.
 */
function everyone(l) {
    const first = l.split(/\s/)[0];
    if (/^Defaults/.test(first) || /^(Runas|Host|Cmnd|Cmd)_Alias$/.test(first)) return false;
    if (first === 'User_Alias') return l.slice(first.length).split(/[\s,=:!]+/).includes('ALL');
    // The user list ends at the first blank that is not beside a comma.
    const users = l.replace(/\s*,\s*/g, ',').split(/\s/)[0];
    return users.split(',').some((u) => u.replace(/^!+/, '').replace(/^"(.*)"$/, '$1') === 'ALL');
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
        const hit = tokens.find((t) => who.names.has(t) || t.startsWith('+')) || (everyone(l) ? 'ALL' : null);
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
        // Whoever can write the home can rename .ssh away and put their own keys there.
        const hst = await exec.stat(home);
        if (hst && (hst.owner !== user && hst.uid !== 0)) add('error', 'keys', `${home} belongs to ${hst.owner}`);
        if (hst && writableByOthers(hst)) add('error', 'keys', `${home} is writable by others (mode ${hst.mode.toString(8)}): they could replace ${sshDir}`);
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
    // sudo reads /etc/sudoers and what it @includes or @includedirs (followed as sudo does, relative to the including
    // file); only a grant there counts. /etc/sudoers.d is read for errors in any case, after that chain. Every file
    // read must be root's: a file others can write is root for them.
    let grants = 0;
    const dirFiles = async (dir) => ((await exec.readdir(dir)) || []).filter((d) => !d.isDir && !d.name.startsWith('.') && !d.name.endsWith('~')).map((d) => path.join(dir, d.name)).sort();
    const read = new Set();
    const readFile = async (f, reached) => {
        const text = await exec.readFile(f, { privileged: true });
        if (text == null) return [];
        const before = findings.length;
        const r = readSudoers(f, text, who, add);
        if (r.grants || findings.length > before) seen.sudo = true;
        if (reached) grants += r.grants;
        else if (r.grants) add('warn', 'sudoers', `${f} lets ${user} run ${OVHOST}, but /etc/sudoers does not include it: sudo never reads it`);
        const st = await exec.stat(f);
        if (st && (st.uid !== 0 || writableByOthers(st))) add('error', 'sudoers', `${f} must be root's and writable by root only (owner ${st.owner}, mode ${st.mode.toString(8)})`);
        const found = [];
        for (const inc of r.includes) {
            if (inc.path.includes('%')) { add('error', 'sudoers', `${f} includes ${inc.path.slice(0, 120)}: a path with % escapes is not followed by this check`); continue; }
            const target = path.resolve(path.dirname(f), inc.path);
            if (inc.dir) found.push(...(await dirFiles(target)));
            else found.push(target);
        }
        return found;
    };
    if (await exec.readFile(SUDOERS, { privileged: true }) == null) add('error', 'sudoers', `${SUDOERS} is missing or unreadable: sudo reads no other file without it`);
    // The chain from /etc/sudoers; an include is read where it stands, before the rest of the queue. A file already
    // read (an include cycle) is skipped.
    const queue = [SUDOERS];
    while (queue.length) {
        const f = queue.shift();
        if (read.has(f)) continue;
        read.add(f);
        queue.unshift(...(await readFile(f, true)));
    }
    // Then /etc/sudoers.d (and what its files include) where the chain did not reach it.
    const rest = await dirFiles(SUDOERS_DIR);
    while (rest.length) {
        const f = rest.shift();
        if (read.has(f)) continue;
        read.add(f);
        rest.unshift(...(await readFile(f, false)));
    }
    const sudoErrors = findings.some((f) => f.area === 'sudoers' && f.level === 'error');
    if (grants && !sudoErrors) add('ok', 'sudoers', `${user} may sudo ${OVHOST} and nothing else`);
    else if (!grants && !sudoErrors) add('error', 'sudoers', `no sudoers entry lets ${user} run ${OVHOST}: the gate's ovhost actions would fail`);

    const errors = findings.filter((f) => f.level === 'error').length;
    const state = !Object.values(seen).some(Boolean) ? 'absent' : errors ? 'loose' : 'installed';
    return { user, state, ok: state === 'installed', errors, keys, allowed, findings };
}

module.exports = { check, splitKeyLine, readGate, GATE, OVHOST };
