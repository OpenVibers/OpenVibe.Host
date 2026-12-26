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
// The most entries `access-gate` reads in ovhost's install (its checkout, node_modules included) before it gives up.
const INSTALL_MAX = 200000;
// Membership in any of these is root (or close to it) without sudoers: disk writes the raw block devices (any file,
// /etc/shadow too), kvm opens /dev/kvm, and adm reads every log in /var/log (auth logs and what services print).
const PRIVILEGED_GROUPS = ['root', 'sudo', 'wheel', 'admin', 'docker', 'lxd', 'disk', 'kvm', 'adm'];
// authorized_keys options that would undo `restrict`.
const LOOSENING = ['pty', 'port-forwarding', 'agent-forwarding', 'x11-forwarding', 'user-rc', 'permitopen', 'permitlisten', 'environment'];
// The only options a broker key may carry: the generator's `restrict,command="…"`, and ones that narrow it further.
// Anything else (cert-authority, which lets every key the CA signs in; tunnel=; principals=; no-touch-required; an
// option this check does not know) is refused rather than guessed at.
const NARROWING = ['restrict', 'command', 'from', 'expiry-time', 'verify-required', 'no-pty', 'no-port-forwarding', 'no-agent-forwarding', 'no-x11-forwarding', 'no-user-rc'];
// The public key types sshd reads in authorized_keys; any other word there is not a key, and the line logs no one in.
const KEY_TYPE = /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/;
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

const writableByOthers = (st) => (st.mode & 0o022) !== 0;

/**
 * A sudoers uid or gid (after its `#`) as sudo reads it (sudo_strtoid: blanks, an optional sign, decimal digits, from
 * INT_MIN to UINT_MAX, a negative one taken as unsigned, -1 refused): `#01001` and `#+1001` are uid 1001. Null if sudo
 * would not read it as an id.
 */
function sudoId(s) {
    const m = /^\s*([+-]?)(\d+)$/.exec(s);
    if (!m) return null;
    let v = BigInt(m[2]) * (m[1] === '-' ? -1n : 1n);
    if (v < -(2n ** 31n) || v > 2n ** 32n - 1n) return null;
    if (v < 0n) v += 2n ** 32n;
    return v === 2n ** 32n - 1n ? null : String(v);
}
/** A uid or gid field of /etc/passwd or /etc/group as a number (`00` is 0, as the C library reads it), or null. */
const fileId = (s) => (/^\d+$/.test(String(s)) ? String(BigInt(s)) : null);
/** A sudoers word as it is compared with the broker's names: in lower case, and a `#id`, `%#id` or `%:#id` as its number. */
function nameKey(t) {
    const id = /^(%:?)?#(.*)$/.exec(t);
    const n = id && sudoId(id[2]);
    return n == null ? t.toLowerCase() : `${id[1] || ''}#${n}`;
}
const lines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/**
 * An authorized_keys options string as sshd reads it (auth-options.c sshauthopt_parse, misc.c opt_dequote): options
 * separated by commas, each `name` or `name="value"`, where `\"` inside a value is a quote that does not end it. So
 * `from="*,x\"",pty,…` is from= and pty, not one option. The value is kept decoded, between quotes. Anything sshd
 * would refuse (a value without quotes, an unclosed one, a quote or text after one where a comma belongs) is
 * returned as `unreadable` rather than guessed at.
 */
function parseKeyOptions(s) {
    const options = [];
    let i = 0;
    const unreadable = (why) => ({ options, unreadable: why });
    while (i < s.length) {
        let name = '';
        while (i < s.length && !',="'.includes(s[i])) name += s[i++];
        if (s[i] === '"') return unreadable(`a quote outside a value after ${name.slice(0, 40) || 'a comma'}`);
        if (s[i] === '=') {
            i += 1;
            if (s[i] !== '"') return unreadable(`${name.slice(0, 40)}= without a quoted value`);
            let v = '';
            for (i += 1; i < s.length && s[i] !== '"'; i++) {
                if (s[i] === '\\' && s[i + 1] === '"') i += 1;
                v += s[i];
            }
            if (i >= s.length) return unreadable(`${name.slice(0, 40)}= without its closing quote`);
            i += 1;
            options.push(`${name}="${v}"`);
        } else options.push(name);
        if (i < s.length) {
            if (s[i] !== ',') return unreadable(`text after ${name.slice(0, 40)} where a comma belongs`);
            i += 1;
            if (i >= s.length) return unreadable('a comma at the end');
        }
    }
    return { options };
}

/** Split an authorized_keys line into its options (or null) and the key type, honouring quotes as sshd does. */
function splitKeyLine(line) {
    let i = 0;
    let quoted = false;
    // sshkey_advance_past_options: a quote after a backslash neither opens nor closes.
    for (; i < line.length; i++) {
        const c = line[i];
        if (c === '"' && line[i - 1] !== '\\') quoted = !quoted;
        else if (!quoted && (c === ' ' || c === '\t')) break;
    }
    const first = line.slice(0, i);
    if (KEY_TYPE.test(first)) return { options: null, type: first, blob: line.slice(i).trim().split(/\s+/)[0] || '' };
    const { options, unreadable } = parseKeyOptions(first);
    const [type = '', blob = ''] = line.slice(i).trim().split(/\s+/);
    return { options, unreadable, type, blob };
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
// The options a gate line may write as a literal word after each of PLAIN_PROGRAMS: the registry's
// `journalctl -u {unit} -n {tail} --no-pager`. Any other (--file=<a file>, --directory, --rotate, --vacuum-*, an
// editor-opening --edit) or a path is refused: the gate would pass it on every call.
const PLAIN_OPTIONS = { echo: [], journalctl: ['-u', '-n', '--no-pager'] };
const LITERAL_WORD = /^[A-Za-z0-9._:/=,@+-]+$/;
// An argument regex that accepts any of these lets the caller pass a path or an arbitrary option.
const REGEX_PROBES = ['/bin/bash', '../../etc/shadow', '--inventory=/tmp/x', '-c', 'x;y'];
// The options the caller may choose through an argument regex (the registry's `^--(wait-idle|restart)$`, and read-only
// switches). Anything else, --force or --inventory=<a file the broker wrote> among them, is the operator's to type.
const SAFE_OPTIONS = ['--wait-idle', '--restart', '--no-fetch', '--json', '--dry-run'];
// Options a gate line may write as a literal word after `sudo ovhost`: SAFE_OPTIONS and the read-only ones the
// registry's own actions write (`releases {svc} --limit {tail}`, `env-names {svc} --set --json`). A literal --force,
// --inventory=<file> or path is refused as its regex form is: the broker would pass it on every call.
const LITERAL_OPTIONS = [...SAFE_OPTIONS, '--limit', '--set'];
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
            const lit = words.slice(2).find((w) => !w.startsWith('<') && (w.includes('/') || (w.startsWith('-') && !LITERAL_OPTIONS.includes(w))));
            if (lit) { err(`line ${at} passes ${lit} to ovhost as root: ${lit.includes('/') ? 'a path' : `an option the broker may not use (only ${LITERAL_OPTIONS.join(', ')})`}`); continue; }
        } else if (!PLAIN_PROGRAMS.includes(words[0])) {
            err(`line ${at} runs ${words[0]}: without sudo the gate may run only ${PLAIN_PROGRAMS.join(', ')}`);
            continue;
        } else {
            const opts = PLAIN_OPTIONS[words[0]];
            const lit = words.slice(1).find((w) => !w.startsWith('<') && (w.includes('/') || (w.startsWith('-') && !opts.includes(w))));
            if (lit) { err(`line ${at} passes ${lit} to ${words[0]}: ${lit.includes('/') ? 'a path' : `an option the broker may not use (${opts.length ? `only ${opts.join(', ')}` : 'none'})`}`); continue; }
        }
        allowed.push({ action, command: words.join(' ') });
    }
    if (!allowed.length) err('allows no command');
    return allowed;
}

const INCLUDE = /^[@#](include|includedir)\s+/;

/**
 * A line without its comment, as sudo's lexer reads it: `#` starts a comment anywhere (after a command too), unless it
 * is escaped, inside double quotes, or a uid (`#1001`, `%#1001`, `(#0)`). A comment swallows a trailing backslash.
 */
function stripComment(raw) {
    let quoted = false;
    for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (c === '\\') i += 1;
        else if (c === '"') quoted = !quoted;
        else if (c === '#' && !quoted && !/^#-?\d/.test(raw.slice(i))) return raw.slice(0, i);
    }
    return raw;
}

/** sudoers lines as sudo reads them: comments dropped (whole or after the line), then continuations joined. */
function sudoersLines(text) {
    const out = [];
    let cur = '';
    for (const raw of String(text || '').split('\n')) {
        // An include directive keeps its `#`: its path and any comment after it are read by parseInclude.
        if (!cur && INCLUDE.test(raw.trim())) { out.push(raw.trim()); continue; }
        const l = stripComment(raw);
        if (/\\\s*$/.test(l)) { cur += `${l.replace(/\\\s*$/, '')} `; continue; }
        const joined = (cur + l).trim();
        cur = '';
        if (joined) out.push(joined);
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

/**
 * An @include/@includedir (or #include) line: the path is one word (`\ ` escapes a blank) or a double-quoted string,
 * and what follows it may only be a comment, which sudo drops. A path holding `#` or followed by more words is not
 * guessed at: it is an error.
 */
function parseInclude(l) {
    const m = INCLUDE.exec(l);
    if (!m) return null;
    const dir = m[1] === 'includedir';
    const s = l.slice(m[0].length);
    let p = '';
    let i = 0;
    if (s[0] === '"') {
        for (i = 1; i < s.length && s[i] !== '"'; i++) {
            if (s[i] === '\\' && i + 1 < s.length) i += 1;
            p += s[i];
        }
        if (s[i] !== '"') return { dir, error: 'its quoted path is not closed' };
        i += 1;
    } else {
        while (i < s.length && !/\s/.test(s[i])) {
            if (s[i] === '\\' && i + 1 < s.length) i += 1;
            else if (s[i] === '#') return { dir, error: 'its path holds a #' };
            p += s[i];
            i += 1;
        }
    }
    const rest = s.slice(i).trim();
    if (rest && !rest.startsWith('#')) return { dir, error: `its path is followed by ${rest.slice(0, 40)}` };
    return { dir, path: p };
}

/**
 * The escape at l[i] (a backslash) as sudo's lexer decodes it (toke_util.c fill_txt): `\xNN` (two hex digits) is that
 * character (`\x6fvbroker` is ovbroker, `\x41LL` is ALL), and a backslash before anything else takes it as it is.
 * Returns the character and the index of the escape's last character.
 */
function unescapeAt(l, i) {
    if (l[i + 1] === 'x' && /^[0-9A-Fa-f]{2}$/.test(l.slice(i + 2, i + 4))) return { ch: String.fromCharCode(parseInt(l.slice(i + 2, i + 4), 16)), end: i + 3 };
    return { ch: l[i + 1], end: i + 1 };
}

/**
 * The words of a sudoers line as sudo's lexer reads them: a double-quoted string is part of a word without its quotes
 * (sudoers(5) lets a user, uid, group or netgroup name be quoted), `\xNN` is the character with that hex code, a
 * backslash before anything else takes the next character as it is (`ov\broker` is ovbroker), and a blank or one of
 * , = ( ) ! ends a word. Each word carries the separators before it.
 */
function sudoersWords(l) {
    const words = [];
    let cur = null;
    let sep = '';
    for (let i = 0; i < l.length; i++) {
        const c = l[i];
        if (c === '\\' && i + 1 < l.length) { const e = unescapeAt(l, i); i = e.end; cur = (cur || '') + e.ch; continue; }
        if (c === '"') {
            cur = cur || '';
            for (i += 1; i < l.length && l[i] !== '"'; i++) {
                if (l[i] === '\\' && i + 1 < l.length) { const e = unescapeAt(l, i); i = e.end; cur += e.ch; continue; }
                cur += l[i];
            }
            continue;
        }
        if (/[\s,=()!]/.test(c)) {
            if (cur !== null) { words.push({ word: cur, sep }); cur = null; sep = ''; }
            sep += c;
            continue;
        }
        cur = (cur || '') + c;
    }
    if (cur !== null) words.push({ word: cur, sep });
    return words;
}

/**
 * Whether a sudoers line gives every user something: ALL anywhere in a user specification's user list
 * (`ALL ALL=…`, `alice, ALL ALL=…`, `%wheel,ALL ALL=…`, `"ALL" ALL=…`), or in a User_Alias (which any user list may
 * then name). ALL in the host, runas or command lists names no user, so it is not read there. The keywords are read
 * bare, as sudo reads them: a quoted `"Cmnd_Alias"` is a user name, and its line a user specification.
 */
function everyone(l) {
    if (/^Defaults([:@>!\s]|$)/.test(l) || /^(Runas|Host|Cmnd|Cmd)_Alias\s/.test(l)) return false;
    const words = sudoersWords(l);
    if (/^User_Alias\s/.test(l)) return words.slice(1).some((w) => w.word.split(':').includes('ALL'));
    // The user list ends at the first word not joined to the one before it by a comma.
    const users = words.length ? [words[0].word] : [];
    for (let k = 1; k < words.length && words[k].sep.includes(','); k++) users.push(words[k].word);
    return users.includes('ALL');
}

// The only variables a Defaults env_keep or env_check may let into the environment of what sudo runs (ovhost, as
// root): sudo's own and the distributions' locale and display defaults. Any other (LD_PRELOAD, NODE_OPTIONS, PATH,
// OPENSSL_CONF, …) can change the code ovhost runs as root, and is refused rather than guessed at.
const ENV_SAFE = ['COLORS', 'COLORTERM', 'DISPLAY', 'HISTSIZE', 'HOSTNAME', 'KDEDIR', 'LANG', 'LANGUAGE', 'LINGUAS', 'LS_COLORS', 'MAIL', 'PS1', 'PS2', 'QTDIR', 'TERM', 'USERNAME', 'XAUTHORITY', 'XAUTHORIZATION', 'XDG_CURRENT_DESKTOP', '_XKB_CHARSET'];
const envSafe = (name) => ENV_SAFE.includes(name) || name === 'LC_*' || /^LC_[A-Z]+$/.test(name);

/** A sudoers value as sudo reads it: quotes dropped, escapes decoded (`LD\x5fPRELOAD` is LD_PRELOAD). */
function sudoersValue(v) {
    let out = '';
    for (let i = 0; i < v.length; i++) {
        if (v[i] === '\\' && i + 1 < v.length) { const e = unescapeAt(v, i); i = e.end; out += e.ch; } else if (v[i] !== '"') out += v[i];
    }
    return out;
}

/**
 * A Defaults line: its binding (`` global, `:` users, `@` hosts, `!` commands, `>` runas users), the binding's list,
 * and its settings, each `[!]name [op value]` (op =, += or -=), or null for a setting this check cannot read.
 */
function parseDefaults(l) {
    const m = /^Defaults([:@>!]?)/.exec(l);
    if (!m || !/^([:@>!]|\s|$)/.test(l.slice('Defaults'.length))) return null;
    let i = m[0].length;
    let list = '';
    if (m[1]) {
        // The list runs to the first blank that does not join two of its items with a comma.
        let quoted = false;
        for (; i < l.length; i++) {
            const c = l[i];
            if (c === '\\' && i + 1 < l.length) { list += c + l[i + 1]; i += 1; continue; }
            if (c === '"') quoted = !quoted;
            if (!quoted && /\s/.test(c) && !/,\s*$/.test(list) && !/^\s*,/.test(l.slice(i))) break;
            list += c;
        }
    }
    const parts = [];
    let cur = '';
    let quoted = false;
    for (; i < l.length; i++) {
        const c = l[i];
        if (c === '\\' && i + 1 < l.length) { cur += c + l[i + 1]; i += 1; continue; }
        if (c === '"') quoted = !quoted;
        if (c === ',' && !quoted) { parts.push(cur); cur = ''; continue; }
        cur += c;
    }
    parts.push(cur);
    const settings = parts.map((p) => p.trim()).filter(Boolean).map((p) => {
        const s = /^(!*)\s*([A-Za-z_]+)\s*(?:([+-]?=)\s*([\s\S]*))?$/.exec(p);
        if (!s) return { unread: p };
        return { negated: s[1].length % 2 === 1, name: s[2], op: s[3] || null, values: s[3] ? sudoersValue(s[4]).split(/\s+/).filter(Boolean) : [] };
    });
    return { binding: m[1], list: sudoersWords(list).map((w) => w.word), settings };
}

/**
 * What a Defaults line does to the root ovhost the broker runs, as problems: a variable kept in its environment that
 * is not ENV_SAFE (env_keep/env_check, set or added to), the caller's environment passed on (setenv, !env_reset), an
 * environment read from a file (env_file, restricted_env_file), or a group plugin (which decides %:group, and %group
 * beyond /etc/group: this check reads /etc/group only). A line bound to users (`Defaults:alice`) applies to the broker
 * only through ALL there; one naming the broker is refused as any line naming it is. One bound to hosts, commands or
 * runas users is read as applying: /usr/local/bin/ovhost, run as root on this host, may be what it names.
 */
function defaultsProblems(d) {
    const out = [];
    const applies = d.binding !== ':' || d.list.includes('ALL');
    for (const s of d.settings) {
        if (s.unread) { out.push(`has a Defaults setting this check cannot read (${s.unread.slice(0, 60)})`); continue; }
        if (s.name === 'group_plugin' && !s.negated) out.push('sets a group_plugin: it decides group membership beyond /etc/group (%:group too), so this check cannot tell which groups the broker is in');
        if (!applies) continue;
        if ((s.name === 'env_keep' || s.name === 'env_check') && !s.negated && s.op !== '-=') {
            const bad = s.values.filter((v) => !envSafe(v.split('=')[0]));
            if (bad.length) out.push(`lets ${bad.slice(0, 5).join(', ')} into the environment of what sudo runs (${OVHOST} as root): it can change the code ovhost runs; only locale and display variables may be kept`);
        }
        if (s.name === 'setenv' && !s.negated) out.push(`sets setenv: the caller's environment would reach ${OVHOST} as root`);
        if (s.name === 'env_reset' && s.negated) out.push(`turns env_reset off: the caller's environment would reach ${OVHOST} as root`);
        if ((s.name === 'env_file' || s.name === 'restricted_env_file') && !s.negated && s.op) out.push(`sets ${s.name}: variables from a file would reach ${OVHOST} as root`);
        if (s.name === 'secure_path' && !s.negated && s.op) {
            const rel = securePath(s).filter((p) => !path.isAbsolute(p));
            if (rel.length) out.push(`sets a secure_path with ${rel.map((p) => p || 'an empty entry').slice(0, 5).join(', ')}: not an absolute directory, so what sudo runs as root (${OVHOST}'s \`env node\`, the systemctl and git it calls) is found wherever it is run from`);
        }
    }
    return out;
}

/** The directories of a secure_path setting, in its order (an empty entry is the current directory). */
const securePath = (s) => s.values.join(' ').split(':');

/**
 * The absolute directories a Defaults line puts in the PATH of what sudo runs (ovhost, as root): secure_path. ovhost
 * starts through `#!/usr/bin/env node` and calls systemctl, git and the rest by name, all found through that PATH, so
 * whoever can write one of these directories (or a directory above it) runs their own program as root. They are
 * checked as the gate's and ovhost's directories are; the binding is read as defaultsProblems reads it.
 */
function securePaths(d) {
    if (d.binding === ':' && !d.list.includes('ALL')) return [];
    return d.settings.filter((s) => s.name === 'secure_path' && !s.negated && s.op).flatMap(securePath).filter((p) => path.isAbsolute(p));
}

/** sudoers lines naming the user (by name, #uid, any of its groups as %name/%#gid/%:name, a netgroup, or ALL) must be exactly `<user> ALL=(root) NOPASSWD: /usr/local/bin/ovhost`. */
function readSudoers(file, text, who, add) {
    let grants = 0;
    const exact = new RegExp(`^${who.user}\\s+ALL\\s*=\\s*\\(root\\)\\s+NOPASSWD:\\s*${OVHOST.replace(/\//g, '\\/')}$`);
    const includes = [];
    const paths = [];
    for (const l of sudoersLines(text)) {
        const inc = parseInclude(l);
        if (inc && inc.error) { add('error', 'sudoers', `${file} has ${l.slice(0, 120)}: ${inc.error}, which this check does not follow`); continue; }
        if (inc) { includes.push(inc); continue; }
        // Quotes and backslashes are read as sudo reads them: `"ovbroker"`, `"#1001"` and `ov\broker` name the user too.
        const tokens = sudoersWords(l).flatMap(({ word }) => [word, ...word.split(':')]).filter(Boolean);
        // `+name` is a netgroup (which may hold the user); a lone + is the `+=` of a Defaults list, read below. Names
        // are compared in any case: sudo's case_insensitive_user and case_insensitive_group are on by default
        // (sudoers(5)), so `OVBROKER` and `%OVBROKER` name the broker too; a `Defaults !case_insensitive_*` that turns
        // them off is not relied on.
        const hit = tokens.find((t) => who.names.has(nameKey(t)) || /^\+./.test(t)) || (everyone(l) ? 'ALL' : null);
        if (!hit) {
            // A Defaults line that names no broker can still change what the broker's ovhost runs with.
            const d = parseDefaults(l);
            if (d) for (const p of defaultsProblems(d)) add('error', 'sudoers', `${file} ${p}: ${l.slice(0, 120)}`);
            if (d) paths.push(...securePaths(d));
            continue;
        }
        if (exact.test(l)) grants += 1;
        else add('error', 'sudoers', `${file} gives ${who.user}${hit === who.user ? '' : ` (as ${hit})`} more than ${OVHOST}: ${l.slice(0, 120)}`);
    }
    return { grants, includes, paths };
}

/**
 * The program the sudoers grant runs as root: /usr/local/bin/ovhost, the link to <install>/bin/ovhost (README
 * "Installing on the host"), which loads the rest of its install (../lib, node_modules). Every link on the way, the
 * file, every directory above them and every entry in the install must be root's and writable by root only: whoever
 * can change any of them changes the code sudo runs as root. A link that leaves the install has its directories
 * checked too; a directory reached through a link is not followed, and is an error.
 */
async function checkOvhost(exec, add, checkDirs) {
    let errors = 0;
    const err = (m) => { errors += 1; add('error', 'ovhost', m); };
    const dirs = async (dir, what) => { const n = await checkDirs(dir, 'ovhost', what); errors += n; };
    let real = OVHOST;
    for (let hops = 0, to; (to = await exec.readlink(real)) != null; hops++) {
        if (hops >= 10) { err(`${OVHOST} is a chain of more than 10 links: this check does not follow it`); return; }
        await dirs(path.dirname(real), OVHOST);
        real = path.resolve(path.dirname(real), to);
    }
    await dirs(path.dirname(real), OVHOST);
    const st = await exec.stat(real);
    if (!st) { err(real === OVHOST ? `${OVHOST} is not installed: the gate's ovhost actions would fail` : `${OVHOST} links to ${real}, which is missing`); return; }
    if (!st.isFile) { err(`${real} is not a regular file`); return; }
    if (st.uid !== 0 || writableByOthers(st)) err(`${real} must be root's and writable by root only (owner ${st.owner}, mode ${st.mode.toString(8)}): sudo runs it as root`);
    if (path.basename(real) !== 'ovhost' || path.basename(path.dirname(real)) !== 'bin') { err(`${OVHOST} is ${real}, not <install>/bin/ovhost: this check cannot tell what code it loads`); return; }
    const install = path.dirname(path.dirname(real));
    const bad = [];
    const stack = [install];
    let n = 0;
    while (stack.length) {
        const dir = stack.pop();
        const entries = await exec.readdir(dir);
        if (entries == null) { err(`${dir} cannot be read: this check cannot tell what code ${OVHOST} loads`); return; }
        for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
            if (++n > INSTALL_MAX) { err(`${install} holds more than ${INSTALL_MAX} entries: too many for this check to read`); return; }
            const p = path.join(dir, e.name);
            const est = await exec.stat(p);
            // A link (dangling too: whoever can write where it points can create its target) that leaves the install
            // has the directories it points into checked.
            const link = await exec.readlink(p);
            const to = link == null ? null : path.resolve(dir, link);
            if (to && to !== install && !to.startsWith(`${install}/`)) await dirs(path.dirname(to), `${p}, which ${OVHOST} may load`);
            if (!est) continue;
            if (est.uid !== 0 || writableByOthers(est)) bad.push(`${p} (owner ${est.owner}, mode ${est.mode.toString(8)})`);
            if (to && est.isDir) err(`${p} links a directory: this check does not follow it, so it cannot tell what code ${OVHOST} loads from it`);
            else if (!to && e.isDir) stack.push(p);
        }
    }
    bad.sort();
    if (bad.length) err(`${bad.length} entr${bad.length === 1 ? 'y' : 'ies'} in ${install} must be root's and writable by root only: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''}: ${OVHOST} loads its code from there as root`);
    else if (!errors) add('ok', 'ovhost', `${OVHOST} (${real}) and its install are root's and writable by root only`);
}

async function check(exec, { user = 'ovbroker' } = {}) {
    if (!USER_RE.test(user)) throw new Error(`not a user name: ${user}`);
    const findings = [];
    const add = (level, area, message) => findings.push({ level, area, message });
    const seen = { user: false, gate: false, keys: false, sudo: false };
    // Every directory from a file up to /: whoever can write one can rename what is in it and put their own there.
    const dirsChecked = new Set();
    // It returns how many such directories are on the way; one already reported (for another file) is not reported again.
    const badDirs = new Set();
    const checkDirs = async (dir, area, what) => {
        if (!path.isAbsolute(dir)) { add('error', area, `${dir || 'an empty path'} is not an absolute path: this check cannot tell who can replace ${what}`); return 1; }
        let found = 0;
        for (let d = path.normalize(dir); ; d = path.dirname(d)) {
            if (!dirsChecked.has(d)) {
                dirsChecked.add(d);
                const st = await exec.stat(d);
                if (st && (st.uid !== 0 || writableByOthers(st))) { badDirs.add(d); add('error', area, `${d} must be root's and writable by root only (owner ${st.owner}, mode ${st.mode.toString(8)}): whoever can write it can replace ${what}`); }
            }
            if (badDirs.has(d)) found += 1;
            if (d === path.dirname(d)) break;
        }
        return found;
    };

    // ── the user and its groups ──
    const passwd = lines(await exec.readFile('/etc/passwd')).map((l) => l.split(':'));
    const pw = passwd.find((f) => f[0] === user);
    const home = pw ? pw[5] : `/home/${user}`;
    // What sudoers can name this user by: the name, #uid and (below) each of its groups, in lower case (readSudoers
    // compares in any case, as sudo does by default).
    const who = { user, names: new Set([user]) };
    if (!pw) add('error', 'user', `no user ${user}`);
    else {
        seen.user = true;
        // Ids are compared as numbers, as the C library and sudo read them: a uid of `00` is root, `#01001` is uid 1001.
        const uid = fileId(pw[2]);
        const gid = fileId(pw[3]);
        if (uid === null || gid === null) add('error', 'user', `${user} has a uid or gid this check cannot read (${String(pw[2]).slice(0, 20)}:${String(pw[3]).slice(0, 20)})`);
        if (uid !== null) who.names.add(`#${uid}`);
        if (uid === '0') add('error', 'user', `${user} has uid 0 (root)`);
        // sudo names the caller by getpwuid, the first passwd line with its uid: an account sharing the broker's uid
        // makes its sudoers lines (and its logins) the broker's. One whose uid this check cannot read may be that uid.
        const twins = passwd.filter((f) => f !== pw && uid !== null && fileId(f[2]) === uid).map((f) => String(f[0]).slice(0, 32) || 'no name');
        if (twins.length) add('error', 'user', `${user} shares uid ${uid} with ${twins.slice(0, 5).join(', ')}: sudo reads the broker by the first passwd line with that uid, so their sudoers lines are the broker's, and whoever logs in as them is the broker`);
        const unreadUids = passwd.filter((f) => f !== pw && fileId(f[2]) === null);
        if (unreadUids.length) add('error', 'user', `/etc/passwd has ${unreadUids.length} account(s) whose uid this check cannot read (${unreadUids.slice(0, 5).map((f) => `${String(f[0]).slice(0, 32) || 'no name'}:${String(f[2] == null ? '' : f[2]).slice(0, 20)}`).join(', ')}): any of them may share ${user}'s uid`);
        // The primary group is the passwd gid whether or not /etc/group has a line for it: sudo matches `%#gid` (and
        // `%:#gid`) against the gid itself, so a line naming that gid gives the broker what it says.
        if (gid !== null) who.names.add(`%#${gid}`).add(`%:#${gid}`);
        if (gid === '0') add('error', 'user', `${user} has primary gid 0 (root's group)`);
        const groups = lines(await exec.readFile('/etc/group')).map((l) => l.split(':'));
        // A group whose gid this check cannot read as a number might be the broker's (its primary group, written `+1001`,
        // or one it is a member of), which sudoers can name by %#gid: refused rather than skipped.
        const unread = groups.filter((g) => fileId(g[2]) === null);
        if (unread.length) add('error', 'user', `/etc/group has ${unread.length} group(s) whose gid this check cannot read (${unread.slice(0, 5).map((g) => `${String(g[0]).slice(0, 32) || 'no name'}:${String(g[2] == null ? '' : g[2]).slice(0, 20)}`).join(', ')}): any of them may be ${user}'s, which sudoers can name by %#gid`);
        // A member list is read as the C library reads it: the blanks around a name are not part of it, so in
        // `sudo:x:27:ubuntu, ovbroker` the broker is in sudo.
        const mine = groups.filter((g) => (gid !== null && fileId(g[2]) === gid) || String(g[3] || '').split(',').map((m) => m.trim()).includes(user));
        for (const g of mine) {
            who.names.add(`%${g[0]}`.toLowerCase()).add(`%:${g[0]}`.toLowerCase());
            const n = fileId(g[2]);
            if (n !== null) who.names.add(`%#${n}`).add(`%:#${n}`);
        }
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
        await checkDirs(path.dirname(GATE), 'gate', `${GATE} and ${OVHOST}`);
        allowed = readGate(await exec.readFile(GATE), add);
        if (!findings.some((f) => f.area === 'gate' && f.level === 'error')) add('ok', 'gate', `${GATE} allows ${new Set(allowed.map((a) => a.action)).size} action(s) and refuses everything else`);
    }

    // ── what sudo runs: /usr/local/bin/ovhost ──
    await checkOvhost(exec, add, checkDirs);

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
        // And whoever can write a directory above the home can rename the home itself away and put their own there.
        await checkDirs(path.dirname(home), 'keys', `${home} and the keys in it`);
        if (dst && (dst.owner !== user && dst.uid !== 0)) add('error', 'keys', `${sshDir} belongs to ${dst.owner}`);
        if (dst && writableByOthers(dst)) add('error', 'keys', `${sshDir} is writable by others (mode ${dst.mode.toString(8)})`);
        if (ast.isSymlink) add('error', 'keys', `${akFile} is a symlink`);
        if ((ast.owner !== user && ast.uid !== 0) || writableByOthers(ast)) add('error', 'keys', `${akFile} must be ${user}'s and writable by it only (owner ${ast.owner}, mode ${ast.mode.toString(8)})`);
        const before = findings.length;
        lines(await exec.readFile(akFile, { privileged: true })).forEach((l, i) => {
            keys += 1;
            const { options, unreadable, type, blob } = splitKeyLine(l);
            const where = `${akFile} key ${i + 1}`;
            if (!options) { add('error', 'keys', `${where} has no options: it opens a full shell`); return; }
            if (unreadable) { add('error', 'keys', `${where} has options this check cannot read as sshd does (${unreadable}): it cannot tell what they let in`); return; }
            const lower = options.map((o) => o.toLowerCase());
            if (!lower.includes('restrict')) add('error', 'keys', `${where} lacks restrict (pty, forwarding and user rc stay open)`);
            // sshd reads option names in any case; a second command= must not ride along with the gate's.
            const commands = options.filter((o) => /^command=/i.test(o));
            if (commands.length > 1) add('error', 'keys', `${where} has ${commands.length} command= options: only the one forcing ${GATE} may be there`);
            else if (commands.length !== 1 || commands[0].slice('command='.length) !== `"${GATE}"`) add('error', 'keys', `${where} is not forced to ${GATE}`);
            const loose = lower.filter((o) => LOOSENING.includes(o.split('=')[0]));
            if (loose.length) add('error', 'keys', `${where} re-opens ${loose.map((o) => o.split('=')[0]).join(', ')}`);
            const other = lower.map((o) => o.split('=')[0]).filter((o) => !NARROWING.includes(o) && !LOOSENING.includes(o));
            if (other.length) add('error', 'keys', `${where} has ${[...new Set(other)].join(', ')}: a broker key carries only restrict, command= and options that narrow it`);
            if (!KEY_TYPE.test(type) || !KEY_BLOB.test(blob)) add('error', 'keys', `${where} is not a key sshd reads (type ${type.slice(0, 40) || 'missing'}${KEY_TYPE.test(type) ? ', no key after it' : ''}): this check cannot tell what it lets in`);
        });
        if (!keys) add('error', 'keys', `${akFile} holds no key`);
        else if (findings.length === before) add('ok', 'keys', `${keys} key(s), each forced to ${GATE} with restrict${keys > 1 ? ' (more than one: a key rotation is not finished)' : ''}`);
    }

    // ── sudoers ──
    // sudo reads /etc/sudoers and what it @includes or @includedirs (followed as sudo does, relative to the including
    // file); only a grant there counts. /etc/sudoers.d is read for errors in any case, after that chain. Every file
    // read must be root's: a file others can write is root for them.
    let grants = 0;
    // sudo's @includedir skips a name that ends in ~ or holds a . anywhere (ovbroker.conf too); the check of
    // /etc/sudoers.d for errors reads every file but dotfiles and backups.
    const skippedByName = new Set();
    const dirFiles = async (dir, { asSudo = false } = {}) => ((await exec.readdir(dir)) || []).filter((d) => {
        if (d.isDir) return false;
        if (asSudo && (d.name.includes('.') || d.name.endsWith('~'))) { skippedByName.add(path.join(dir, d.name)); return false; }
        return !d.name.startsWith('.') && !d.name.endsWith('~');
    }).map((d) => path.join(dir, d.name)).sort();
    const read = new Set();
    const readFile = async (f, reached) => {
        const text = await exec.readFile(f, { privileged: true });
        if (text == null) return [];
        const before = findings.length;
        const r = readSudoers(f, text, who, add);
        if (r.grants || findings.length > before) seen.sudo = true;
        if (reached) grants += r.grants;
        else if (r.grants && skippedByName.has(f)) add('warn', 'sudoers', `${f} lets ${user} run ${OVHOST}, but sudo skips it: @includedir reads no file whose name holds a . or ends in ~`);
        else if (r.grants) add('warn', 'sudoers', `${f} lets ${user} run ${OVHOST}, but /etc/sudoers does not include it: sudo never reads it`);
        const st = await exec.stat(f);
        if (st && (st.uid !== 0 || writableByOthers(st))) add('error', 'sudoers', `${f} must be root's and writable by root only (owner ${st.owner}, mode ${st.mode.toString(8)})`);
        if (reached) await checkDirs(path.dirname(f), 'sudoers', f);
        for (const dir of r.paths) await checkDirs(dir, 'sudoers', `the programs sudo finds through ${f}'s secure_path as root (${OVHOST}'s \`env node\`, the systemctl and git it calls)`);
        const found = [];
        for (const inc of r.includes) {
            if (inc.path.includes('%')) { add('error', 'sudoers', `${f} includes ${inc.path.slice(0, 120)}: a path with % escapes is not followed by this check`); continue; }
            const target = path.resolve(path.dirname(f), inc.path);
            // A directory sudo reads is root for whoever can add a file to it, even while it is empty.
            if (inc.dir && reached) await checkDirs(target, 'sudoers', `the files sudo reads from ${target}`);
            if (inc.dir) found.push(...(await dirFiles(target, { asSudo: reached })));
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
