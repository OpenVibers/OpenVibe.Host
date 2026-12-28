'use strict';
/**
 * ovhost backup <service>: every database the inventory declares for the service is in the PostgreSQL
 * cluster, and every content-addressed object directory it declares is archived, into
 * <backupDir>/<service>/<YYYYMMDD-HHMMSS>/<name>.<ext>, recorded in <stateDir>/backups/<service>.jsonl.
 * PostgreSQL is not dumped every night: pgBackRest holds the cluster's full + differential backups and
 * its WAL (roles/data/provision.sh), so a run first VERIFIES that layer (dbengine.verifyPgBackRest: a
 * stanza that is ok and whose newest backup is under 26 h old; dbengine.walFailedCount:
 * pg_stat_archiver.failed_count has not risen since the last run) and only then, on a slower cadence
 * (LOGICAL_DUMP_INTERVAL_DAYS, or --logical), takes a per-service pg_dump -Fc archive: the artifact the
 * off-site code uploads and a drill restores.
 *
 * A record always carries `verified` (type + stop + walOk when it passed, an error when it did not), and a
 * run with nothing to dump or archive is verification-only: ok: true, files: [], and no directory at all.
 * A failed verification (or a dump or archive that failed) is recorded (ok: false) and then throws a
 * BackupError carrying the record, so backup --all reports the service failed, never skipped.
 *
 * Permissions: every directory under backupDir is root:root 0700 and every copy root:root 0600. pg_dump
 * runs as the postgres OS user, so a service with a database gets a staging directory owned by postgres
 * under a root 0711 parent (an objects-only service's stays root's). Root takes that directory over
 * (lockDown, root:root 0700) BEFORE anything inside it is checked, then validates, chowns and chmods the
 * copies and renames the directory into place.
 *
 * ovhost backup --all (backupAll): every service that declares databases or object directories, one after
 * another. A failing service never stops the others. Afterwards each service's backups are pruned to the
 * last 7 daily and 4 weekly good ones (lib/retention.js), and a JSON summary of the run is written to
 * <stateDir>/backup-runs/<run>.json. With --offsite the run is then uploaded (lib/offsite.js).
 */
const path = require('path');
const { service } = require('../inventory');
const dbengine = require('../dbengine');
const lock = require('../lock');
const retention = require('../retention');

const DAY_MS = 86400000;
// A PostgreSQL database's own logical dump is on a slower cadence than pgBackRest's nightly
// differentials: it exists for the off-site copy and per-service drills, not for durability.
const LOGICAL_DUMP_INTERVAL_DAYS = 7;
// A dump shares its disk with the live databases and with recordings (OpenVibe.Media stops joining them under 10 GB free),
// so one only starts when DUMP_KEEP_FREE_BYTES would still be free after it, and is ended before it would take them.
const DUMP_KEEP_FREE_BYTES = 15 * 1024 ** 3;
// Others write to the same disk while a dump runs, so its own size limit is not enough: the free space is read every
// DUMP_WATCH_MS and the dump is ended once it falls under DUMP_KEEP_FREE_BYTES + DUMP_WATCH_HEADROOM. The headroom takes
// what is written between two reads; the dump's own limit leaves it too, so the dump alone never comes near it.
const DUMP_WATCH_MS = 1000;
const DUMP_WATCH_HEADROOM = 1024 ** 3;
// One dump runs on the host at a time, whichever command started it (backup --all, a pre-deploy backup, a manual one): two
// started together would each count the same free space, and the watch would then end both.
const DUMP_LOCK = '_dump';
const FREE_SPACE_SILENT_MS = 20 * 1000;   // under the watch's own 30 s, so that it gets an answer
const ARCHIVER_STATE = 'pgbackrest-archiver.json';
// Room a tar archive of an object directory needs beyond `du -sb` of its source: per-file tar headers
// and a little gzip overhead for already-compressed blobs.
const ARCHIVE_HEADROOM = 1024 * 1024;
// Host stages an upload at <store root>/tmp/<random>.part and renames it into place, so the store is
// never quiescent while it is tarred. These warnings are not failures: the scratch is excluded too.
const BENIGN_TAR_RE = /file changed as we read it|file removed before we read it|Cannot stat: No such file or directory/i;

/** GNU tar exits 1 when a file changed or vanished mid-read. That is not a failed archive when every
 *  warning is one of those; any other stderr line means the run failed. */
function tarWarningsOnly(stderr) {
    const lines = String(stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length > 0 && lines.every((l) => BENIGN_TAR_RE.test(l));
}

class BackupError extends Error {
    constructor(message, record) { super(message); this.record = record; }
}

function stamp(ms) {
    return new Date(ms).toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.\d+Z$/, '');
}

/** chown root:root + chmod, through the executor (root, or sudo -n). */
async function lockDown(exec, p, mode) {
    for (const [cmd, args] of [['chown', ['root:root', '--', p]], ['chmod', [mode.toString(8).padStart(4, '0'), '--', p]]]) {
        const r = await exec.run(cmd, args, { privileged: true });
        if (r.code !== 0) throw new Error(`${cmd} ${p} failed: ${r.stderr.trim()}`);
    }
}

/** A directory that is root:root 0700, whatever it was before (older backups were 0750, service-owned). */
async function privateDir(exec, p) {
    await exec.mkdir(p, { owner: 'root', mode: 0o700 });
    await lockDown(exec, p, 0o700);
}

/** The last pg_stat_archiver.failed_count this host recorded, or null on the first run. */
async function readArchiver(exec, inv) {
    const text = await exec.readFile(path.join(inv.stateDir, ARCHIVER_STATE));
    if (text == null) return null;
    try {
        const v = JSON.parse(text);
        return v && typeof v.failedCount === 'number' && Number.isFinite(v.failedCount) ? v.failedCount : null;
    } catch { return null; }
}

/** Remember this run's failed_count (mode 0640: nobody but root needs it) for the next run's compare. */
async function writeArchiver(exec, inv, failedCount) {
    await exec.mkdir(inv.stateDir, { mode: 0o750 });
    await exec.writeFile(path.join(inv.stateDir, ARCHIVER_STATE), `${JSON.stringify({ failedCount, at: new Date(exec.now()).toISOString() })}\n`, { mode: 0o640 });
}

/**
 * The every-run pgBackRest verification for a service with PostgreSQL databases. Nothing is copied
 * until this passes: a stale stanza, a bad status or a risen WAL archiver failure count all mean the
 * cluster's durability layer is not healthy, and that is what the record must say.
 * -> { type, stop, walOk, ok: true } or { ok: false, error }
 */
async function verifyPostgres(ctx) {
    const { exec, inv, log } = ctx;
    try {
        const v = await dbengine.verifyPgBackRest(exec, { now: exec.now() });
        const failed = await dbengine.walFailedCount(exec);
        const previous = await readArchiver(exec, inv);
        const walOk = previous === null || failed <= previous;
        // Record this run's value even when it rose: the next run compares against the latest, so a
        // single archiving blip fails one night rather than every night thereafter.
        await writeArchiver(exec, inv, failed);
        if (!walOk) {
            const error = `the WAL archiver failed_count rose from ${previous} to ${failed}`;
            log(`PostgreSQL verification FAILED: ${error}`);
            return { type: v.type, stop: v.stop, walOk, ok: false, error };
        }
        log(`pgBackRest ok: newest ${v.type} backup stopped ${v.stop}; WAL archiver failed_count ${failed}`);
        return { type: v.type, stop: v.stop, walOk, ok: true };
    } catch (err) {
        log(`PostgreSQL verification FAILED: ${err.message}`);
        return { ok: false, error: err.message };
    }
}

const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
// A byte count read back from a record or a measurement: a whole number above zero, else null (unknown).
const byteCount = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);

/**
 * Free bytes under the staging directory, or null when statfs fails, answers something that is not a byte count, or does not
 * answer in time: a disk that hangs is no room, and must hold up neither this backup nor the deploy waiting for it.
 */
async function freeBytes(exec, inv) {
    let free;
    let timer;
    try {
        const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), exec.statfsSilentMs || FREE_SPACE_SILENT_MS); });
        const read = await Promise.race([exec.statfs(inv.backupStagingDir), late]);
        free = read && read.free;
    } catch { return null; } finally { clearTimeout(timer); }
    return typeof free === 'number' && Number.isFinite(free) && free >= 0 ? free : null;
}

/**
 * Whether this dump fits: { waits } with the reason, or { maxBytes }, the most it may take. It is expected to need twice what the
 * last one took (a busy table can double in a week: ov_bot went from 19 to 37 GB, 2026-12-22), at most the database's own
 * size, and never less than a quarter more than an earlier try already reached (`atLeast`: a dump is not started again
 * under the limit it was ended at, whatever the database's size says). That is an estimate, so the dump also runs under a
 * hard limit and a watch on the free space (dumpWatch): whatever it turns out to need, and whatever else writes meanwhile,
 * DUMP_KEEP_FREE_BYTES stay free. A size or a free space nobody can read is not room: the dump waits.
 */
async function dumpRoom(exec, inv, db, { last, atLeast }) {
    const size = await dbengine.sizeBytes(exec, db);
    if (size === null) return { waits: 'the size of the database cannot be read; pgBackRest holds it' };
    const lastBytes = last ? byteCount(last.bytes) : null;
    const need = Math.max(Math.min(size, lastBytes ? lastBytes * 2 : size), atLeast ? Math.ceil(atLeast * 1.25) : 0);
    const free = await freeBytes(exec, inv);
    if (free === null) return { waits: 'the free disk space cannot be read; pgBackRest holds the database' };
    const maxBytes = free - DUMP_KEEP_FREE_BYTES - DUMP_WATCH_HEADROOM;
    return maxBytes > 0 && maxBytes >= need ? { maxBytes }
        : { waits: `the dump may need ${gb(need)} and ${gb(free)} is free, of which ${gb(DUMP_KEEP_FREE_BYTES)} stays free; pgBackRest holds the database` };
}

/** The watch a running dump is under: a reason to end it once the free space is under the floor or cannot be read. */
function dumpWatch(exec, inv) {
    return {
        everyMs: DUMP_WATCH_MS,
        check: async () => {
            const free = await freeBytes(exec, inv);
            if (free === null) return 'the free disk space could not be read while it ran';
            if (free < DUMP_KEEP_FREE_BYTES + DUMP_WATCH_HEADROOM) return `the free disk space fell to ${gb(free)} while it ran (something else is writing to the disk)`;
            return null;
        },
    };
}

/**
 * What this service's log says about one database's dumps, newest first until the last GOOD one: { last: { at, bytes, dir } or
 * null, atLeast: the most a later try reached before it was ended (its limit, or the free-space watch), or null,
 * waitingSince: when it was first postponed after that good one (ISO), or null }. Each database has its own cadence: a
 * sibling's dump says nothing about the one that had to wait.
 */
function dumpHistory(lines, db) {
    const file = dbengine.fileName(db);
    let atLeast = null;
    let waitingSince = null;
    for (let i = lines.length - 1; i >= 0; i--) {
        const r = lines[i];
        const f = (r.files || []).find((x) => x.file === file && !x.error);
        if (f && r.ok !== false) return { last: { at: r.at || null, bytes: f.bytes || 0, dir: r.dir || null }, atLeast, waitingSince };
        const wait = (r.files || []).find((x) => x.postponed && x.source === db.database);
        if (!wait) continue;
        for (const reached of [byteCount(wait.cutAt), byteCount(wait.endedAt)]) if (reached) atLeast = Math.max(atLeast || 0, reached);
        const since = [wait.waitingSince, r.at].map((t) => (typeof t === 'string' ? Date.parse(t) : NaN)).find(Number.isFinite);
        if (since !== undefined && (waitingSince === null || since < Date.parse(waitingSince))) waitingSince = new Date(since).toISOString();
    }
    return { last: null, atLeast, waitingSince };
}

/** Every record of this service's backup log, oldest first; a torn line is left out. */
async function logLines(exec, inv, id) {
    const text = await exec.readFile(path.join(inv.stateDir, 'backups', `${id}.jsonl`));
    return String(text || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

async function backup(ctx, id, { reason = 'manual', logical = false } = {}) {
    const { exec, inv, log } = ctx;
    const svc = service(inv, id);
    if (!svc.databases.length && !svc.objects.length) throw new Error(`${id} declares no databases or object directories`);
    const postgres = svc.databases.filter((d) => d.engine === 'postgresql');
    const hasPostgres = postgres.length > 0;
    const engine = hasPostgres ? 'postgresql' : null;

    // (a) Verify the cluster's own backup layer BEFORE copying anything. A failed verification is
    // itself a record (ok: false): backupAll then marks the service failed, never skipped.
    let verified = null;
    if (hasPostgres) {
        verified = await verifyPostgres(ctx);
        if (!verified.ok) {
            const record = { service: id, at: new Date(exec.now()).toISOString(), reason, engine, ok: false, files: [], verified };
            await exec.appendFile(path.join(inv.stateDir, 'backups', `${id}.jsonl`), `${JSON.stringify(record)}\n`);
            throw new BackupError(`PostgreSQL verification failed: ${verified.error}`, record);
        }
    }

    // (b) A logical dump of a database only when its last good one is older than LOGICAL_DUMP_INTERVAL_DAYS, or the
    // caller passed --logical: pgBackRest already holds a nightly differential, so this exists for the
    // off-site copy and per-service drills.
    const dump = new Map();   // the databases due, each with its history
    const lines = hasPostgres ? await logLines(exec, inv, id) : [];
    for (const db of postgres) {
        const history = dumpHistory(lines, db);
        const at = history.last === null ? NaN : Date.parse(history.last.at);
        if (logical || !Number.isFinite(at) || exec.now() - at > LOGICAL_DUMP_INTERVAL_DAYS * DAY_MS) dump.set(db, history);
    }
    // A verification-only run (no dump due and no objects) leaves
    // nothing on disk.
    if (!dump.size && !svc.objects.length) {
        const record = { service: id, at: new Date(exec.now()).toISOString(), reason, engine, ok: true, files: [], verified };
        await exec.appendFile(path.join(inv.stateDir, 'backups', `${id}.jsonl`), `${JSON.stringify(record)}\n`);
        return record;
    }

    const st = stamp(exec.now());
    const dir = path.join(inv.backupDir, id, st);
    if (await exec.stat(dir)) throw new Error(`${dir} already exists; a backup never overwrites another`);
    // Backups hold user data: every directory under backupDir is root:root 0700 and every copy is
    // root:root 0600. The postgres OS user writes dumps into staging; root takes over before the move.
    await privateDir(exec, inv.backupDir);
    await privateDir(exec, path.join(inv.backupDir, id));
    await exec.mkdir(inv.backupStagingDir, { owner: 'root', mode: 0o711 });
    await lockDown(exec, inv.backupStagingDir, 0o711);
    const stage = path.join(inv.backupStagingDir, `${id}-${st}`);
    if (await exec.stat(stage)) await exec.run('rm', ['-rf', '--', stage], { privileged: true });
    // pg_dump runs as the postgres OS user, so a service with any PostgreSQL database needs a staging
    // directory postgres can write into. The lockDown(stage, 0o700)
    // below takes the whole directory back to root:root BEFORE anything inside it is checked, so
    // neither the service user nor postgres can reach it while root validates and moves it.
    await exec.mkdir(stage, { owner: hasPostgres ? dbengine.PG_USER : 'root', mode: 0o700 });
    const files = [];
    try {
        for (const db of svc.databases) {
            const file = dbengine.fileName(db);
            if (!dump.has(db)) { log(`${db.database} is covered by pgBackRest today; no logical dump due`); continue; }
            // How long it has waited is its own: from its first postponement since its last good dump.
            const waitingSince = dump.get(db).waitingSince || new Date(exec.now()).toISOString();
            const postpone = (why, more = {}) => { files.push({ name: db.name, source: db.database, skipped: why, postponed: true, waitingSince, ...more }); log(`POSTPONED ${db.database}: ${why}`); };
            // The room is measured, and the dump runs, under the host's dump lock; one that finds it held waits like one with no
            // room. A lock that cannot be taken at all is a failure, never a dump without it.
            let held;
            try { held = await lock.acquire(exec, inv, DUMP_LOCK); } catch (err) {
                if (err instanceof lock.LockedError) { postpone('another database dump is running on this host, and both would count the same free space; pgBackRest holds the database'); continue; }
                files.push({ name: db.name, source: db.database, dest: path.join(dir, file), error: `the dump lock could not be taken: ${err.message}` });
                log(`FAILED ${db.database}: the dump lock could not be taken: ${err.message}`);
                continue;
            }
            const t0 = exec.now();
            try {
                const room = await dumpRoom(exec, inv, db, dump.get(db));
                if (room.waits) { postpone(room.waits); continue; }
                try {
                    // dbengine.dump runs pg_dump -w -Fc -f <stage>/<name>.dump as postgres and logs it.
                    await dbengine.dump(exec, db, path.join(stage, file), { log, maxBytes: room.maxBytes, watch: dumpWatch(exec, inv) });
                } catch (err) {
                    // Whatever it left behind goes now: the next database's room is measured on what is really free.
                    await exec.run('rm', ['-f', '--', path.join(stage, file)], { privileged: true });
                    if (err.cutAt) { postpone(`the dump was ended at ${gb(err.cutAt)} so that ${gb(DUMP_KEEP_FREE_BYTES)} stays free; pgBackRest holds the database`, { cutAt: err.cutAt }); continue; }
                    if (err.stopped) { postpone(`${err.stopped}; it was ended so that ${gb(DUMP_KEEP_FREE_BYTES)} stays free; pgBackRest holds the database`, err.endedAt ? { endedAt: err.endedAt } : {}); continue; }
                    files.push({ name: db.name, source: db.database, dest: path.join(dir, file), error: err.message });
                    log(`FAILED ${db.database}: ${err.message}`);
                    continue;
                }
            } finally {
                // A lock left behind by a failed removal names this process, so the next run, once it has exited, takes it over.
                try { await held.release(); } catch (err) { log(`the dump lock ${held.file} could not be removed: ${err.message}`); }
            }
            files.push({ name: db.name, source: db.database, dest: path.join(dir, file), file, check: 'pg_dump -Fc', seconds: Math.round((exec.now() - t0) / 1000) });
        }
        // Take the staging directory back FIRST: while postgres owns it, that user could
        // plant a symlink at the path root is about to write the object archive through, and root's
        // `tar -czf` would follow it. Once root:root 0700, postgres cannot reach it, and everything written
        // below is checked before the move.
        await lockDown(exec, stage, 0o700);
        // Content-addressed object directories: one tar archive each, created by root AFTER the stage
        // is root-locked. The drill extracts this archive into its own scratch directory and checks
        // every blob's sha256; nothing here needs to open a blob individually.
        for (const obj of svc.objects) {
            const file = `${obj.name}.tar.gz`;
            const archive = path.join(stage, file);
            if (!(await exec.stat(obj.path))) { files.push({ name: obj.name, source: obj.path, skipped: 'not found' }); log(`skip ${obj.path}: not found`); continue; }
            const t0 = exec.now();
            // `du -sb` of the source: the uncompressed size the drill must find room for, and the
            // figure the staging space check below is made against.
            const du = await exec.run('du', ['-sb', '--', obj.path], { privileged: true });
            const sourceBytes = du.code === 0 ? Number(String(du.stdout).trim().split(/\s+/)[0]) : null;
            if (Number.isFinite(sourceBytes)) {
                const free = await freeBytes(exec, inv);
                const needed = sourceBytes + ARCHIVE_HEADROOM;
                if (free === null) {
                    files.push({ name: obj.name, source: obj.path, dest: path.join(dir, file), error: `the free space under ${inv.backupStagingDir} cannot be read` });
                    log(`FAILED ${obj.path}: the free space under ${inv.backupStagingDir} cannot be read`);
                    continue;
                }
                if (free < needed) {
                    files.push({ name: obj.name, source: obj.path, dest: path.join(dir, file), error: `not enough free space under ${inv.backupStagingDir}: ${free} bytes free, need ${needed} for ${obj.name}` });
                    log(`FAILED ${obj.path}: not enough free space under ${inv.backupStagingDir} (${free} < ${needed})`);
                    continue;
                }
            }
            // Clear whatever might sit at the archive's path — a link planted while postgres
            // owned the stage would survive lockDown — before root's tar opens it for writing.
            await exec.run('rm', ['-rf', '--', archive], { privileged: true });
            log(`backing up object directory ${obj.path} to ${path.join(dir, file)}`);
            // Host's transient upload scratch lives at <root>/tmp/*.part; exclude it, and tolerate a
            // tar exit of 1 whose only warnings are a file that changed or vanished mid-read.
            const r = await exec.run('tar', ['-czf', archive, '-C', obj.path, '--exclude=./tmp', '--exclude=./tmp/*', '.'], { privileged: true });
            if (r.code !== 0 && !(r.code === 1 && tarWarningsOnly(r.stderr))) {
                files.push({ name: obj.name, source: obj.path, dest: path.join(dir, file), error: `tar: ${(r.stderr || '').trim().slice(0, 200)}` });
                log(`FAILED ${obj.path}: ${(r.stderr || '').trim().slice(0, 200)}`);
                continue;
            }
            files.push({ name: obj.name, source: obj.path, dest: path.join(dir, file), file, kind: 'objects', sourceBytes, check: 'object archive', seconds: Math.round((exec.now() - t0) / 1000) });
        }
        for (const f of files.filter((x) => x.file && !x.error)) {
            const p = path.join(stage, f.file);
            const fst = await exec.stat(p);
            // A link would let the move below hand root's ownership to some other file.
            if (!fst || !fst.isFile || fst.isSymlink || fst.nlink !== 1) { f.error = 'the copy is not a plain file'; continue; }
            await lockDown(exec, p, 0o600);
            f.bytes = fst.size;
        }
        // Anything else in staging is not part of the backup.
        const wanted = new Set(files.filter((x) => x.file && !x.error).map((x) => x.file));
        for (const e of (await exec.readdir(stage)) || []) {
            if (!wanted.has(e.name)) await exec.run('rm', ['-rf', '--', path.join(stage, e.name)], { privileged: true });
        }
        if (wanted.size) {
            const mv = await exec.run('mv', ['-T', '--', stage, dir], { privileged: true });
            if (mv.code !== 0) throw new Error(`moving ${stage} to ${dir} failed: ${mv.stderr.trim()}`);
            await lockDown(exec, dir, 0o700);
        }
    } finally {
        if (await exec.stat(stage)) await exec.run('rm', ['-rf', '--', stage], { privileged: true });
    }
    const failed = files.filter((f) => f.error);
    const copied = files.filter((f) => f.dest && !f.error);
    // `file` is kept on each entry: the weekly cadence reads it back to find the last good dump.
    const record = { service: id, at: new Date(exec.now()).toISOString(), reason, engine, ok: !failed.length && (copied.length > 0 || files.some((f) => f.postponed)), dir: copied.length ? dir : null, files };
    if (verified) record.verified = verified;
    await exec.appendFile(path.join(inv.stateDir, 'backups', `${id}.jsonl`), `${JSON.stringify(record)}\n`);
    if (failed.length) throw new BackupError(failed.map((f) => `${f.name}: ${f.error}`).join('; '), record);
    return record;
}

const records = async (exec, inv, id) => (await logLines(exec, inv, id)).filter((r) => r.dir);

/**
 * The directory (its stamp) under `base` that holds the newest copy of this database's dump that is really there: in a
 * record that is not a failure, in a directory that still exists, and a plain file of the size the record gave it. A record
 * whose file is gone, or is a link, empty or of another size, holds nothing to restore: an older copy is the one kept.
 */
async function newestDumpOnDisk(exec, base, recs, dirs, db) {
    const file = dbengine.fileName(db);
    for (let i = recs.length - 1; i >= 0; i--) {
        const r = recs[i];
        if (r.ok === false || path.dirname(path.normalize(r.dir)) !== base) continue;
        const name = path.basename(r.dir);
        const f = dirs.includes(name) && (r.files || []).find((x) => x.file === file && !x.error);
        if (!f) continue;
        const st = await exec.stat(path.join(base, name, file));
        if (!st || !st.isFile || st.isSymlink || !(st.size > 0)) continue;
        if (byteCount(f.bytes) !== null && st.size !== f.bytes) continue;
        return name;
    }
    return null;
}

/** The newest good directory a drill can restore by itself: every database's dump and every object archive, or null. */
async function newestCompleteOnDisk(exec, base, recs, good, svc) {
    const dbs = (svc && svc.databases) || [];
    if (!dbs.length) return null;
    for (const name of good.slice().sort().reverse()) {
        const own = recs.filter((r) => path.basename(r.dir) === name);
        let whole = true;
        for (const db of dbs) if (whole && await newestDumpOnDisk(exec, base, own, [name], db) !== name) whole = false;
        for (const o of svc.objects || []) {
            const st = whole && await exec.stat(path.join(base, name, `${o.name}.tar.gz`));
            if (!st || !st.isFile || !(st.size > 0)) whole = false;
        }
        if (whole) return name;
    }
    return null;
}

/**
 * Prune <backupDir>/<id>/<stamp> directories. Only directories named by a stamp and recorded in the
 * service's backup log are candidates; anything else in the directory is left alone. A directory is
 * good when any record for it has ok !== false (records before ok existed count as good).
 *   good      kept by the retention policy, else removed
 *   not good  (a failed backup) removed once a newer good backup exists
 * Nothing is removed while the service has no good backup at all, and the newest copy of each of its databases' dumps that
 * is really on disk always stays (newestDumpOnDisk): runs that copied only objects, or another database, never push it out.
 * So does the newest directory that holds them all with the object archives: a drill restores one directory, not a mix.
 */
async function prune(ctx, id, { daily = 7, weekly = 4 } = {}) {
    const { exec, inv, log } = ctx;
    const base = path.join(inv.backupDir, id);
    const entries = (await exec.readdir(base)) || [];
    const recs = await records(exec, inv, id);
    const recorded = new Map();
    for (const r of recs) {
        if (path.dirname(path.normalize(r.dir)) !== base) continue;
        const name = path.basename(r.dir);
        recorded.set(name, (recorded.get(name) || false) || r.ok !== false);
    }
    const dirs = entries.filter((e) => e.isDir && retention.STAMP_RE.test(e.name)).map((e) => e.name);
    const good = dirs.filter((d) => recorded.get(d) === true);
    const unrecorded = dirs.filter((d) => !recorded.has(d));
    if (!good.length) return { kept: dirs, removed: [], unrecorded };
    const keepSet = new Set(retention.keep(good, { daily, weekly }));
    for (const db of (inv.services[id] || { databases: [] }).databases) {
        const name = await newestDumpOnDisk(exec, base, recs, dirs, db);
        if (name) keepSet.add(name);
    }
    const complete = await newestCompleteOnDisk(exec, base, recs, good, inv.services[id]);
    if (complete) keepSet.add(complete);
    const newestGood = good.slice().sort().pop();
    const remove = dirs.filter((d) => recorded.has(d) && (recorded.get(d) ? !keepSet.has(d) : d < newestGood));
    for (const d of remove) {
        const full = path.join(base, d);
        // Belt and braces: exactly <backupDir>/<id>/<stamp>, nothing else.
        if (path.dirname(full) !== base || !retention.STAMP_RE.test(path.basename(full))) continue;
        const r = await exec.run('rm', ['-rf', '--', full], { privileged: true });
        if (r.code !== 0) throw new Error(`could not remove ${full}: ${r.stderr.trim()}`);
        log(`pruned ${full}`);
    }
    return { kept: dirs.filter((d) => !remove.includes(d)), removed: remove, unrecorded };
}

async function backupAll(ctx, { daily = 7, weekly = 4, prune: doPrune = true, offsite = null, logical = false } = {}) {
    const { exec, inv, log } = ctx;
    const held = await lock.acquire(exec, inv, '_backup-all');
    const started = exec.now();
    const run = stamp(started);
    const summary = { run, host: inv.host || null, startedAt: new Date(started).toISOString(), finishedAt: null, ok: true, retention: { daily, weekly }, services: [], offsite: null };
    const file = path.join(inv.stateDir, 'backup-runs', `${run}.json`);
    try {
        for (const svc of Object.values(inv.services)) {
            if (!svc.databases.length && !svc.objects.length) continue;
            const entry = { service: svc.id, status: 'ok', dir: null, files: [], error: null, pruned: [] };
            summary.services.push(entry);
            try {
                const rec = await backup(ctx, svc.id, { reason: `scheduled ${run}`, logical });
                entry.dir = rec.dir || null;
                entry.files = rec.files;
                if (rec.verified) entry.verified = rec.verified;
                // A PostgreSQL service with nothing to dump this run was still verified, not backed
                // up: it has its own status so the summary distinguishes the two.
                if (rec.engine === 'postgresql' && !rec.dir) entry.status = 'verified';
            } catch (err) {
                entry.status = 'failed';
                entry.error = err.message;
                if (err.record) {
                    entry.dir = err.record.dir || null;
                    entry.files = err.record.files;
                    if (err.record.verified) entry.verified = err.record.verified;
                }
                log(`✗ ${svc.id}: ${err.message}`);
            }
            if (doPrune) {
                try { entry.pruned = (await prune(ctx, svc.id, { daily, weekly })).removed; } catch (err) {
                    entry.status = 'failed';
                    entry.error = [entry.error, `prune: ${err.message}`].filter(Boolean).join('; ');
                }
            }
        }
        summary.ok = !summary.services.some((s) => s.status === 'failed');
        if (offsite) {
            try {
                summary.offsite = await offsite(summary);
            } catch (err) {
                summary.offsite = { ok: false, error: err.message };
            }
            if (!summary.offsite.ok) summary.ok = false;
        }
    } finally {
        summary.finishedAt = new Date(exec.now()).toISOString();
        await exec.mkdir(path.join(inv.stateDir, 'backup-runs'), { mode: 0o750 });
        await exec.writeFile(file, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o640 });
        await held.release();
        // The metrics never fail a backup (WS-S task 3).
        try { await writeMetrics(ctx, summary); } catch (err) { log(`backup metrics not written: ${err.message}`); }
    }
    summary.file = file;
    return summary;
}

const TEXTFILE_DIR = '/var/lib/prometheus/node-exporter';

/**
 * The last backup --all run for Prometheus, through node_exporter's textfile collector (WS-S task 3;
 * alerts OpenVibeBackupFailed and OpenVibeBackupMissed in deploy/prometheus/openvibe-rules.yml):
 *
 *   openvibe_backup_last_run_timestamp_seconds       when the last run finished
 *   openvibe_backup_last_run_ok                      1 when every service (and the off-site copy) succeeded
 *   openvibe_backup_last_success_timestamp_seconds   the last run that succeeded (read back from backup-runs)
 *   openvibe_backup_services{status}                 services ok, failed and verified in the last run
 *   openvibe_backup_pg_verified{service}             1 when that service's PostgreSQL verification passed
 *   openvibe_pgbackrest_last_backup_age_seconds      age of the newest pgBackRest backup, at write time
 *   openvibe_backup_dump_waiting_since_timestamp_seconds{service,database}
 *                                                    for each logical dump the last run postponed, when it first had to wait
 *   openvibe_backup_offsite_ok                       1/0 for the last run's off-site copy, when it made one
 *
 * Written only where the collector's directory exists (inventory `textfileDir`, default the Debian
 * package's). A small file written in place: a scrape that caught it half-written would only miss once.
 */
async function writeMetrics(ctx, summary) {
    const { exec, inv } = ctx;
    const dir = inv.textfileDir || TEXTFILE_DIR;
    if (!(await exec.readdir(dir))) return false;
    const at = (iso) => Math.floor(Date.parse(iso) / 1000);
    let lastOk = summary.ok ? summary.finishedAt : null;
    if (!lastOk) {
        const runs = ((await exec.readdir(path.join(inv.stateDir, 'backup-runs'))) || []).map((e) => e.name).filter((n) => n.endsWith('.json')).sort().reverse();
        for (const name of runs) {
            let r = null;
            try { r = JSON.parse((await exec.readFile(path.join(inv.stateDir, 'backup-runs', name))) || 'null'); } catch { r = null; }
            if (r && r.ok && r.finishedAt) { lastOk = r.finishedAt; break; }
        }
    }
    const count = (st) => summary.services.filter((x) => x.status === st).length;
    const verified = summary.services.filter((x) => x.verified);
    const lines = [
        '# HELP openvibe_backup_last_run_timestamp_seconds When the last ovhost backup --all run finished.',
        '# TYPE openvibe_backup_last_run_timestamp_seconds gauge',
        `openvibe_backup_last_run_timestamp_seconds ${at(summary.finishedAt)}`,
        '# HELP openvibe_backup_last_run_ok 1 when every service and the off-site copy succeeded in the last run.',
        '# TYPE openvibe_backup_last_run_ok gauge',
        `openvibe_backup_last_run_ok ${summary.ok ? 1 : 0}`,
        '# HELP openvibe_backup_services Services by outcome in the last run.',
        '# TYPE openvibe_backup_services gauge',
        ...['ok', 'failed', 'verified'].map((st) => `openvibe_backup_services{status="${st}"} ${count(st)}`),
    ];
    if (verified.length) {
        lines.push(
            '# HELP openvibe_backup_pg_verified 1 when a service\'s PostgreSQL backup verification passed in the last run.',
            '# TYPE openvibe_backup_pg_verified gauge',
            ...verified.map((s) => `openvibe_backup_pg_verified{service="${s.service}"} ${s.verified.ok ? 1 : 0}`),
        );
        // The newest verified stop's age at this run (a snapshot: it does not advance between runs; a run
        // that stops happening is caught by OpenVibeBackupStale).
        const stops = verified.filter((s) => s.verified.stop).map((s) => Date.parse(s.verified.stop)).filter(Number.isFinite);
        if (stops.length) {
            const age = Math.max(0, Math.floor((exec.now() - Math.max(...stops)) / 1000));
            lines.push('# HELP openvibe_pgbackrest_last_backup_age_seconds Age of the newest pgBackRest backup at the last run.', '# TYPE openvibe_pgbackrest_last_backup_age_seconds gauge', `openvibe_pgbackrest_last_backup_age_seconds ${age}`);
        }
    }
    if (lastOk) lines.push('# HELP openvibe_backup_last_success_timestamp_seconds When the last fully successful run finished.', '# TYPE openvibe_backup_last_success_timestamp_seconds gauge', `openvibe_backup_last_success_timestamp_seconds ${at(lastOk)}`);
    // One series per waiting database, so that each one's own wait is measured (time() - the value), not how long any has.
    const label = (v) => String(v).replace(/[\\"\n]/g, (c) => (c === '\n' ? '\\n' : `\\${c}`));
    const waiting = summary.services.flatMap((s) => (s.files || []).filter((f) => f.postponed).map((f) => ({ service: s.service, f })))
        .map(({ service: sv, f }) => ({ sv, db: f.source, since: Date.parse(f.waitingSince) }));
    lines.push('# HELP openvibe_backup_dump_waiting_since_timestamp_seconds When each logical dump the last run postponed first had to wait for free disk space.', '# TYPE openvibe_backup_dump_waiting_since_timestamp_seconds gauge');
    for (const w of waiting) lines.push(`openvibe_backup_dump_waiting_since_timestamp_seconds{service="${label(w.sv)}",database="${label(w.db)}"} ${Math.floor((Number.isFinite(w.since) ? w.since : Date.parse(summary.startedAt)) / 1000)}`);
    if (summary.offsite) lines.push('# HELP openvibe_backup_offsite_ok 1 when the last run\'s off-site copy succeeded.', '# TYPE openvibe_backup_offsite_ok gauge', `openvibe_backup_offsite_ok ${summary.offsite.ok ? 1 : 0}`);
    await exec.writeFile(path.join(dir, 'openvibe_backup.prom'), `${lines.join('\n')}\n`, { mode: 0o644 });
    return true;
}

/** The summary of a backup --all run (the latest when run is null). */
async function readRun(exec, inv, run = null) {
    const dir = path.join(inv.stateDir, 'backup-runs');
    let name = run;
    if (!name) {
        const list = ((await exec.readdir(dir)) || []).map((e) => e.name).filter((n) => /^\d{8}-\d{6}\.json$/.test(n)).sort();
        if (!list.length) return null;
        name = list[list.length - 1].replace(/\.json$/, '');
    }
    if (!retention.STAMP_RE.test(name)) throw new Error(`--run must be a run id such as 20260923-033000 (got ${JSON.stringify(name)})`);
    const text = await exec.readFile(path.join(dir, `${name}.json`));
    if (text == null) return null;
    const summary = JSON.parse(text);
    summary.file = path.join(dir, `${name}.json`);
    return summary;
}

async function writeRun(exec, summary) {
    const { file, ...rest } = summary;
    await exec.writeFile(file, `${JSON.stringify(rest, null, 2)}\n`, { mode: 0o640 });
}

module.exports = { backup, backupAll, prune, records, readRun, writeRun, writeMetrics, stamp, lockDown, BackupError };
