'use strict';
/** ovhost data provision runs the data role from this installation. */
const path = require('path');
const { service: inventoryService } = require('../inventory');
const { OpError, EXIT } = require('../release-ops');
const { installDirFor } = require('./self-update');

const URL_RE = /\b(?:postgres(?:ql)?|rediss?|valkey):\/\/[^\s"'`]+/gi;
const PASSWORD_RE = /\b([A-Za-z0-9_]*PASSWORD[A-Za-z0-9_]*=)\S+/gi;

function redact(text) {
    return String(text == null ? '' : text)
        .replace(URL_RE, '<redacted-url>')
        .replace(PASSWORD_RE, '$1<redacted>');
}

/** <install>/roles/data: from ovhost's own path, or from this file when none is given. */
function dataDirFor(selfPath) {
    const dir = selfPath ? installDirFor(selfPath).dir : path.join(__dirname, '..', '..');
    return path.join(dir, 'roles', 'data');
}

function printable(script, args, env) {
    const assigns = Object.entries(env || {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
    return redact(`${assigns ? `${assigns} ` : ''}${script}${args.map((a) => ` ${JSON.stringify(a)}`).join('')}`);
}

async function locate(exec, selfPath, script, action, id) {
    const p = path.join(dataDirFor(selfPath), script);
    const st = await exec.stat(p);
    if (!st || !st.isFile) {
        throw new OpError(`${p} is not in the ovhost install — cannot ${action} ${id}; run this from the installed ovhost (sudo ovhost self-update updates it)`, EXIT.USAGE);
    }
    return p;
}

async function run(ctx, svc, { action, script, args, env = {}, dryRun = false }) {
    const result = { service: svc.id, action, script, args, env, dryRun };
    if (dryRun) return { ...result, command: printable(script, args, env), code: null, ok: true, stdout: '', stderr: '' };
    // The data role requires root.
    if (!(await ctx.exec.isRoot())) throw new OpError(`data ${action} must run as root (sudo ovhost data ${action} ${svc.id})`, EXIT.USAGE);
    const r = await ctx.exec.run(script, args, { privileged: true, env });
    return { ...result, code: r.code, ok: r.code === 0, stdout: redact(r.stdout), stderr: redact(r.stderr) };
}

/**
 * What add-service.sh will write for this service, checked against the inventory before it runs. The script creates
 * database ov_<id> owned by role ov_<id> ("-" becomes "_") and writes DATABASE_URL, DATABASE_DIRECT_URL, VALKEY_URL and
 * VALKEY_PREFIX into the env file it is given. The destination is the service's own envFile, passed explicitly; the
 * database it creates must be the one the inventory says the service runs against (so backups and drills cover it).
 * Anything else is refused before a write: a service with no envFile, an env file another service reads, a service
 * that declares no database or one under another name or owner (provisioning it would point DATABASE_URL at a new,
 * empty database).
 *
 * targetProblem() says what is wrong (or null); service add asks it before its own first write, target() refuses.
 */
function targetProblem(inv, svc) {
    const database = `ov_${svc.id.replace(/-/g, '_')}`;
    const problem = (kind, why) => ({ kind, why, database });
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(svc.id)) return problem('id', `"${svc.id}" is not a service id add-service.sh takes (a-z, 0-9, "-", at most 31)`);
    if (!svc.envFile) return problem('env-file', `services.${svc.id} names no envFile, so there is no env file to write the database URLs to`);
    const sharing = Object.entries(inv.services).filter(([k, s]) => k !== svc.id && s.envFile === svc.envFile).map(([k]) => k);
    if (sharing.length) return problem('env-file', `${svc.envFile} is also the env file of ${sharing.join(', ')}, which would then run against ${database}`);
    const pg = (svc.databases || []).filter((d) => d.engine === 'postgresql');
    if (!pg.length) return problem('no-database', `services.${svc.id}.databases declares no database, so add-service.sh would create ${database} with no backup or drill; add { "name": "${svc.id}", "engine": "postgresql", "database": "${database}" } first`);
    const other = pg.filter((d) => d.database !== database || (d.role != null && d.role !== database));
    if (other.length) {
        const named = other.map((d) => `${d.database}${d.role != null && d.role !== database ? ` (role ${d.role})` : ''}`).join(', ');
        return problem('other-database', `${svc.id} runs against ${named}, but add-service.sh creates ${database} (owner ${database}) and would point DATABASE_URL in ${svc.envFile} at it`);
    }
    return null;
}

function target(inv, svc) {
    const p = targetProblem(inv, svc);
    if (p) throw new OpError(`data provision ${svc.id}: ${p.why}; nothing was done`, EXIT.USAGE);
    const database = `ov_${svc.id.replace(/-/g, '_')}`;
    return { database, owner: database, envFile: svc.envFile };
}

async function provision(ctx, id, { selfPath, dryRun = false } = {}) {
    const svc = inventoryService(ctx.inv, id);
    const t = target(ctx.inv, svc);
    const script = await locate(ctx.exec, selfPath, 'add-service.sh', 'provision', svc.id);
    const r = await run(ctx, svc, { action: 'provision', script, args: [svc.id, '--env-file', t.envFile], dryRun });
    return { ...r, database: t.database, envFile: t.envFile };
}

module.exports = { provision, target, targetProblem, redact, dataDirFor };
