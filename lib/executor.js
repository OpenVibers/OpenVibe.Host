'use strict';
/**
 * The system executor: the only module in ovhost that touches the machine. Tests replace it with
 * the fake host in test/fake-host.js.
 *
 * Interface (all async):
 *   run(cmd, args, { as, privileged, cwd, timeoutMs, input, maxFileBytes, watch }) -> { code, signal, stdout, stderr, stopped? }
 *       signal      the signal that ended the command, or null (code is then 124)
 *       maxFileBytes  no file it writes gets longer than this (prlimit --fsize): the command is ended there (SIGXFSZ)
 *       watch       { everyMs, check }: while the command runs, check() is called every everyMs; a reason it returns
 *                   (or throws) ends the command with SIGTERM, and the result carries it as `stopped`; so does a check that
 *                   has not answered for silentMs (30 s by default)
 *       as          run as this user (git/npm as the checkout owner);
 *                   root uses setpriv (no PAM session) with the user's HOME, the same user runs directly, anyone else
 *                   goes through `sudo -n -H -u`.
 *       privileged  run as root (systemctl, nginx -t, reading 0600 env files); `sudo -n` unless root.
 *   readFile(path, { privileged }) -> string | null
 *   writeFile(path, content, { privileged, mode }) ; appendFile(path, text) ; removeFile(path, { privileged })
 *   symlink(target, path, { privileged }) ; readlink(path) -> string | null
 *   stat(path) -> { mode, uid, gid, owner, isFile, isDir, isSymlink, size, nlink, mtime } | null
 *   readdir(path) -> [{ name, isDir }] | null
 *   mkdir(path, { owner, mode }) ; createExclusive(path, content) -> bool ; pidAlive(pid) -> bool
 *   readStream(path) -> Readable ; writeStream(path, { mode }) -> Writable (creates the file
 *       exclusively: it fails if the path exists). Off-host backups only, which run as root.
 *   http(url, { timeoutMs, headers }) -> { status, body } | { status: 0, error }
 *   request(url, { method, headers, body, timeoutMs }) -> { status, body } | { status: 0, error }
 *       any method, http:// or https:// (release notifications: Network's token endpoint and Events'
 *       publish API). Headers and body may carry a secret: nothing here logs them.
 *   psql(database, sql, { as }) -> rows. PostgreSQL is reached as the postgres OS user over peer
 *       auth (`local postgres peer`, roles/data/files/pg_hba.conf). PostgreSQL tools also go
 *       through run() with { as: 'postgres' }.
 *   statfs(path) -> { free, size }  bytes, for the free-space check before a restore
 *   listeners(port) -> [{ pid, process }]
 *   kill(pid, signal) -> bool   (signal one pid; used only for a restore drill's own instance)
 *   sleep(ms) ; now() -> ms ; isRoot() ; userName() ; hostname()
 *   acquireDeployLock(file, service, timeoutSeconds, onWait) -> { release() } (kernel flock)
 *   memAvailableBytes() -> number | null (Linux MemAvailable)
 */
const { spawn } = require('child_process');
const fs = require('fs');
const httpLib = require('http');
const httpsLib = require('https');
const os = require('os');
const path = require('path');


function passwdEntry(user) {
    try {
        for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
            const f = line.split(':');
            if (f[0] === user) return { name: f[0], uid: Number(f[2]), gid: Number(f[3]), home: f[5] };
        }
    } catch { /* no passwd file: callers fall back */ }
    return null;
}

function userById(uid) {
    try {
        for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
            const f = line.split(':');
            if (Number(f[2]) === uid) return f[0];
        }
    } catch { /* ignore */ }
    return String(uid);
}

// runuser lives in /usr/sbin, which a systemd unit's PATH may leave out: the nightly backup unit ran with
// PATH=/usr/local/bin:/usr/bin:/bin and every database failed with `spawn runuser ENOENT` (2026-09-24/25).
const RUNUSER = ['/usr/sbin/runuser', '/sbin/runuser', '/usr/bin/runuser', '/bin/runuser']
    .find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) || 'runuser';

// setpriv, not runuser, when root runs a command as another user: runuser opens a PAM session, and every git call
// of the 5-minute reconcile wrote a pam_unix "session opened" and "session closed" pair (718 lines a run on
// 2026-10-23, most of the journal). setpriv only changes uid, gid and groups. runuser stays for a user /etc/passwd
// does not list (setpriv needs the numbers).
const SETPRIV = ['/usr/bin/setpriv', '/bin/setpriv']
    .find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) || null;

/** The argv root runs `cmd args` with as user `as` (pw: its passwd entry or null), with that user's HOME and the PATH. */
function asUserArgv(as, pw, cmd, args, { path = '/usr/local/bin:/usr/bin:/bin', setpriv = SETPRIV, runuser = RUNUSER } = {}) {
    const home = pw ? pw.home : `/home/${as}`;
    if (setpriv && pw) {
        return [setpriv, [`--reuid=${pw.uid}`, `--regid=${pw.gid}`, '--init-groups', '--', 'env', `HOME=${home}`, `USER=${as}`, `LOGNAME=${as}`, `PATH=${path}`, cmd, ...args]];
    }
    return [runuser, ['-u', as, '--', 'env', `HOME=${home}`, `PATH=${path}`, cmd, ...args]];
}

const WATCH_SILENT_MS = 30000;

function createSystemExecutor({ env = process.env } = {}) {
    const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;
    const me = () => { try { return os.userInfo().username; } catch { return env.USER || 'unknown'; } };

    function wrap(cmd, args, { as, privileged, maxFileBytes } = {}) {
        // The kernel ends the command (SIGXFSZ) at the write that would make one of its files longer than this.
        if (maxFileBytes) [cmd, args] = ['prlimit', [`--fsize=${Math.floor(maxFileBytes)}`, '--', cmd, ...args]];
        if (as && as !== me()) {
            if (isRoot()) return asUserArgv(as, passwdEntry(as), cmd, args, { path: env.PATH || '/usr/local/bin:/usr/bin:/bin' });
            return ['sudo', ['-n', '-H', '-u', as, '--', cmd, ...args]];
        }
        if (privileged && !isRoot()) return ['sudo', ['-n', '--', cmd, ...args]];
        return [cmd, args];
    }

    function run(cmd, args = [], opts = {}) {
        const [c, a] = wrap(cmd, args, opts);
        return new Promise((resolve) => {
            let stdout = '';
            let stderr = '';
            let child;
            try {
                // A process started as another user from root's cwd (/root) cannot read its own cwd, and
                // git refuses to start; give it / unless the caller chose a directory.
                child = spawn(c, a, { cwd: opts.cwd || (opts.as ? '/' : undefined), env: { ...env, ...(opts.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
            } catch (err) {
                resolve({ code: 127, stdout: '', stderr: err.message });
                return;
            }
            const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : null;
            let closed = false;
            let stopped = null;
            let checking = false;
            const stop = (why) => { if (closed || stopped) return; stopped = why; child.kill('SIGTERM'); };
            let asked = 0;
            const watcher = opts.watch ? setInterval(async () => {
                if (closed || stopped) return;
                const silentMs = opts.watch.silentMs || WATCH_SILENT_MS;
                if (checking) { if (Date.now() - asked >= silentMs) stop(`the watch did not answer for ${Math.round(silentMs / 1000)} s`); return; }
                checking = true;
                asked = Date.now();
                try { const why = await opts.watch.check(); if (why) stop(String(why)); } catch (err) { stop(`the watch failed: ${err.message}`); }
                checking = false;
            }, opts.watch.everyMs) : null;
            child.stdout.on('data', (d) => { stdout += d; });
            child.stderr.on('data', (d) => { stderr += d; });
            child.on('error', (err) => { stderr += err.message; });
            child.on('close', (code, signal) => {
                closed = true;
                if (timer) clearTimeout(timer);
                if (watcher) clearInterval(watcher);
                resolve({ code: code === null ? 124 : code, signal: signal || null, stdout, stderr, ...(stopped ? { stopped } : {}) });
            });
            if (opts.input) child.stdin.end(opts.input); else child.stdin.end();
        });
    }

    function acquireDeployLock(file, service, timeoutSeconds, onWait = () => {}) {
        return new Promise((resolve, reject) => {
            // The child owns the flock. Its stdin remains open for the whole deploy; if ovhost dies,
            // the pipe closes and the kernel releases the lock when the child exits.
            const child = spawn('flock', ['-x', '-w', String(timeoutSeconds), file, 'sh', '-c', 'printf "READY\\n"; cat >/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
            let ready = false;
            let closed = false;
            let stderr = '';
            const waiting = setTimeout(() => {
                if (!ready) {
                    let owner = null;
                    try { owner = fs.readFileSync(file, 'utf8').trim() || null; } catch { /* lock file may not exist yet */ }
                    onWait(owner);
                }
            }, 250);
            child.stderr.on('data', (chunk) => { stderr += chunk; });
            child.stdout.on('data', () => {
                if (ready) return;
                ready = true;
                clearTimeout(waiting);
                try { fs.writeFileSync(file, `${service}\n`); }
                catch (err) { child.stdin.end(); reject(err); return; }
                resolve({ release: () => new Promise((done) => {
                    // Leave the inode in place: unlinking a flock file can create two independent locks.
                    if (closed) { done(); return; }
                    child.once('close', done);
                    child.stdin.end();
                }) });
            });
            child.on('error', (err) => { clearTimeout(waiting); if (!ready) reject(err); });
            child.on('close', (code) => {
                closed = true;
                clearTimeout(waiting);
                if (!ready) reject(new Error(`timed out waiting for the host deploy lock after ${timeoutSeconds}s${stderr.trim() ? `: ${stderr.trim()}` : ''} (flock exit ${code})`));
            });
        });
    }

    async function readFile(p, { privileged } = {}) {
        try {
            return fs.readFileSync(p, 'utf8');
        } catch (err) {
            if (err.code === 'ENOENT') return null;
            if (err.code === 'EACCES' && privileged && !isRoot()) {
                const r = await run('cat', ['--', p], { privileged: true });
                return r.code === 0 ? r.stdout : null;
            }
            throw err;
        }
    }

    async function writeFile(p, content, { privileged, mode = 0o644 } = {}) {
        if (!privileged || isRoot()) {
            fs.writeFileSync(p, content, { mode });
            fs.chmodSync(p, mode);
            return;
        }
        const r = await run('install', ['-m', mode.toString(8), '/dev/stdin', p], { privileged: true, input: content });
        if (r.code !== 0) throw new Error(`could not write ${p}: ${r.stderr.trim()}`);
    }

    async function removeFile(p, { privileged } = {}) {
        if (!privileged || isRoot()) { fs.rmSync(p, { force: true }); return; }
        await run('rm', ['-f', '--', p], { privileged: true });
    }

    async function symlink(target, p, { privileged } = {}) {
        if (!privileged || isRoot()) { fs.symlinkSync(target, p); return; }
        const r = await run('ln', ['-s', target, p], { privileged: true });
        if (r.code !== 0) throw new Error(`could not link ${p}: ${r.stderr.trim()}`);
    }

    async function readlink(p) { try { return fs.readlinkSync(p); } catch { return null; } }

    async function stat(p) {
        try {
            const l = fs.lstatSync(p);
            const s = l.isSymbolicLink() ? fs.statSync(p) : l;
            return { mode: s.mode & 0o7777, uid: s.uid, gid: s.gid, owner: userById(s.uid), isFile: s.isFile(), isDir: s.isDirectory(), isSymlink: l.isSymbolicLink(), size: s.size, nlink: l.nlink, mtime: s.mtimeMs };
        } catch { return null; }
    }

    async function readdir(p) {
        try { return fs.readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, isDir: d.isDirectory() })); } catch { return null; }
    }

    async function mkdir(p, { owner, mode = 0o750 } = {}) {
        fs.mkdirSync(p, { recursive: true, mode });
        if (owner && isRoot()) {
            const pw = passwdEntry(owner);
            if (pw) fs.chownSync(p, pw.uid, pw.gid);
        }
    }

    async function appendFile(p, text) {
        fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o750 });
        fs.appendFileSync(p, text, { mode: 0o640 });
    }

    async function createExclusive(p, content) {
        fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o750 });
        try { fs.writeFileSync(p, content, { flag: 'wx', mode: 0o640 }); return true; } catch (err) { if (err.code === 'EEXIST') return false; throw err; }
    }

    function pidAlive(pid) {
        try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
    }

    // node:http rather than fetch: fetch silently drops a Host header, and the Tools gateway only
    // answers its health check for Host: openvibe.tools. Probes are loopback http:// only.
    function http(url, { timeoutMs = 5000, headers = {} } = {}) {
        return new Promise((resolve) => {
            let req;
            const timer = setTimeout(() => { if (req) req.destroy(); resolve({ status: 0, error: 'timeout' }); }, timeoutMs);
            try {
                req = httpLib.get(url, { headers }, (res) => {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', (c) => { if (body.length < 4 * 1024 * 1024) body += c; });
                    res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, body }); });
                    res.on('error', (err) => { clearTimeout(timer); resolve({ status: 0, error: err.code || err.message }); });
                });
                req.on('error', (err) => { clearTimeout(timer); resolve({ status: 0, error: err.code || err.message }); });
            } catch (err) {
                clearTimeout(timer);
                resolve({ status: 0, error: err.message });
            }
        });
    }

    function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 5000 } = {}) {
        return new Promise((resolve) => {
            let u;
            try { u = new URL(url); } catch { resolve({ status: 0, error: 'bad URL' }); return; }
            const mod = u.protocol === 'https:' ? httpsLib : u.protocol === 'http:' ? httpLib : null;
            if (!mod) { resolve({ status: 0, error: 'unsupported protocol' }); return; }
            let req = null;
            let settled = false;
            const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
            const timer = setTimeout(() => { if (req) req.destroy(); finish({ status: 0, error: 'timeout' }); }, timeoutMs);
            const payload = body == null ? null : Buffer.from(String(body));
            try {
                req = mod.request(u, { method, headers: { ...headers, ...(payload ? { 'Content-Length': payload.length } : {}) } }, (res) => {
                    let text = '';
                    res.setEncoding('utf8');
                    res.on('data', (c) => { if (text.length < 1024 * 1024) text += c; });
                    res.on('end', () => finish({ status: res.statusCode, body: text }));
                    res.on('error', (err) => finish({ status: 0, error: err.code || 'response error' }));
                });
                req.on('error', (err) => finish({ status: 0, error: err.code || 'request error' }));
                if (payload) req.write(payload);
                req.end();
            } catch (err) {
                finish({ status: 0, error: err.code || 'request error' });
            }
        });
    }

    /** `psql --csv`: a header row and one line per row, so a caller reads columns by name. */
    function parseCsv(text) {
        const rows = [];
        let row = [];
        let field = '';
        let quoted = false;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (quoted) {
                if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
                else field += c;
            } else if (c === '"') quoted = true;
            else if (c === ',') { row.push(field); field = ''; }
            else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
            else if (c !== '\r') field += c;
        }
        if (field !== '' || row.length) { row.push(field); rows.push(row); }
        if (!rows.length) return [];
        const header = rows[0];
        return rows.slice(1).filter((r) => r.length > 1 || r[0] !== '').map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] === undefined ? null : r[i]])));
    }

    async function listeners(port) {
        const r = await run('ss', ['-H', '-ltnp', `sport = :${port}`], { privileged: true });
        if (r.code !== 0) throw new Error(`ss failed: ${r.stderr.trim()}`);
        const out = [];
        for (const line of r.stdout.split('\n')) {
            if (!line.trim()) continue;
            const users = line.match(/users:\(\((.*)\)\)/);
            const procs = users ? [...users[1].matchAll(/"([^"]+)",pid=(\d+)/g)] : [];
            if (!procs.length) out.push({ pid: null, process: null });
            for (const m of procs) out.push({ pid: Number(m[2]), process: m[1] });
        }
        return out;
    }

    return {
        kind: 'system',
        readStream: (p) => fs.createReadStream(p),
        writeStream: (p, { mode = 0o600 } = {}) => fs.createWriteStream(p, { flags: 'wx', mode }),
        run,
        readFile,
        writeFile,
        removeFile,
        symlink,
        readlink,
        stat,
        readdir,
        mkdir,
        appendFile,
        createExclusive,
        pidAlive: async (pid) => pidAlive(pid),
        http,
        request,
        psql: async (database, sql, { as = 'postgres' } = {}) => {
            const r = await run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--csv', '-d', database, '-c', sql], { as, timeoutMs: 6 * 3600 * 1000 });
            if (r.code !== 0) throw new Error(`psql ${database} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
            return parseCsv(r.stdout);
        },
        statfs: async (p) => {
            const s = await fs.promises.statfs(p);   // never the blocking one: a disk that hangs would hold up the watch on it
            return { free: s.bavail * s.bsize, size: s.blocks * s.bsize };
        },
        listeners,
        kill: async (pid, signal = 'SIGTERM') => {
            if (!Number.isInteger(pid) || pid <= 1) throw new Error(`refusing to signal pid ${pid}`);
            try { process.kill(pid, signal); return true; } catch (err) { if (err.code === 'ESRCH') return false; throw err; }
        },
        acquireDeployLock,
        memAvailableBytes: async () => {
            const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
            return m ? Number(m[1]) * 1024 : null;
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: () => Date.now(),
        isRoot: async () => isRoot(),
        userName: async () => me(),
        hostname: async () => os.hostname(),
    };
}

module.exports = { createSystemExecutor, asUserArgv };
