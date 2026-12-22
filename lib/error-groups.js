'use strict';
/**
 * `ovhost errors`: the services' recurring errors, grouped by shape, and the loops that fail the same way every hour.
 *
 * The 2026-11-02 audit found Bench's outbox retrying every event for days because a grant and an Events source were
 * missing; nothing said so, because each failed line was new to every check. This reads the journal of each service's
 * units, workers and auxiliary units (journalctl -o json, argv only, read-only), keeps the error lines (priority err or
 * worse, or an error word or HTTP 4xx/5xx in the text), and folds what changes from line to line (ids, emails,
 * addresses, numbers, times, query strings, secrets after a key name) into one shape. A shape is counted per service:
 * a thousand lines of one case are one group, not a thousand.
 *
 * A shape seen in every one of the last `stuckHours` hours is a stuck loop, named once per service and shape, with a
 * likely cause (a grant or permission, a source or missing target, or other). With `metrics`, it writes
 * openvibe_error_groups.prom: openvibe_error_loops{service} (stuck shapes per service) for the
 * OpenVibeErrorLoop rule, which opens one ticket per service however many lines or shapes repeat.
 *
 * Bounded: at most MAX_LINES journal lines per service, MAX_KEYS shapes tracked (the rest count as `others`), shapes
 * clipped to 200 characters. Only folded shapes leave the command, never a raw line.
 */
const path = require('path');

const TEXTFILE_DIR = '/var/lib/prometheus/node-exporter';
const HOUR = 3600 * 1000;
const MAX_LINES = 50000;
const MAX_KEYS = 5000;
const SHAPE_MAX = 200;
const ERROR_WORDS = /\b(error|errors|err|fail|failed|failing|failure|denied|forbidden|refused|missing|unauthori[sz]ed|exception|timeout|timed out|ECONN[A-Z]+|EACCES|ENOENT)\b/i;
const HTTP_ERROR = /(^|\s)[45]\d\d(\s|$)/;
const GRANT = /\b(grant|grants|capabilit\w*|scope|forbidden|403|not allowed|permission|unauthori[sz]ed|401)\b/i;
const SOURCE = /\b(source|sources|404|not found|unknown|no such|missing)\b/i;

/** One journal message → its shape: what varies between lines of one case is folded. */
function shape(message) {
    let s = String(message == null ? '' : message);
    if (s.startsWith('{')) {
        try {
            const j = JSON.parse(s);
            const err = j.err || j.error;
            s = [j.msg || j.message || '', err && typeof err === 'object' ? err.message || err.code || '' : err || ''].filter(Boolean).join(': ') || s;
        } catch { /* plain text */ }
    }
    return s
        .replace(/\b(bearer|basic)\s+\S+/gi, '$1 <secret>')
        .replace(/\b([\w-]*(?:token|secret|password|passwd|key|authorization|cookie)[\w-]*)(["']?\s*[=:]\s*["']?)[^\s"',;&)\]}]+/gi, '$1$2<secret>')
        .replace(/\?[^\s"']*/g, '?…')
        .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?/g, '<time>')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
        .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<ip>')
        .replace(/\b[a-z]{2,8}_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{6,}\b/g, '<id>')
        .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
        .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}\b/g, '<id>')
        .replace(/\/\d+(?=[/\s"'?]|$)/g, '/<n>')
        .replace(/\b\d+(\.\d+)?(ms|s|kb|mb|gb|b)\b/gi, '<n>$2')
        .replace(/\b(\d+\.\d+|\d{4,})\b/g, '<n>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SHAPE_MAX);
}

function isError(priority, message) {
    const p = Number(priority);
    if (Number.isInteger(p) && p <= 3) return true;
    if (/^\{.*"level"\s*:\s*(5\d|6\d|"(error|fatal)")/.test(message)) return true; // a JSON logger's error level
    return ERROR_WORDS.test(message) || HTTP_ERROR.test(message);
}

function cause(s) {
    if (GRANT.test(s)) return 'grant';
    if (SOURCE.test(s)) return 'source';
    return 'other';
}

/** The units a service's journal is read from; a worker template (x@.service) reads every instance (x@*.service). */
function unitsOf(svc) {
    const out = [...(svc.units || [])];
    for (const w of svc.workerUnits || []) out.push(w.replace(/@\.service$/, '@*.service'));
    for (const a of svc.auxiliaryUnits || []) out.push(a.unit);
    return [...new Set(out)];
}

function messageText(m) {
    if (Array.isArray(m)) { try { return Buffer.from(m).toString('utf8'); } catch { return ''; } }
    return typeof m === 'string' ? m : '';
}

/**
 * Group the error lines of each service. opts: services (ids, default all), sinceHours (24), stuckHours (6),
 * top (20 groups shown), metrics (write the textfile), now (ms; default the executor's clock).
 * Answers { ok, since_hours, stuck_hours, services: [{ service, lines, groups: [...], others, loops, error? }], loops }.
 */
async function errorGroups(ctx, { services = null, sinceHours = 24, stuckHours = 6, top = 20, metrics = false, now = null } = {}) {
    const { exec, inv } = ctx;
    if (now == null) now = exec.now ? exec.now() : Date.now();
    const list = services && services.length ? services.map((id) => require('./inventory').service(inv, id)) : Object.values(inv.services);
    const result = { ok: true, since_hours: sinceHours, stuck_hours: stuckHours, services: [], loops: [] };
    for (const svc of list) {
        const units = unitsOf(svc);
        const entry = { service: svc.id, lines: 0, groups: [], others: 0, loops: 0 };
        result.services.push(entry);
        if (!units.length) continue;
        const args = [];
        for (const u of units) args.push('-u', u);
        args.push('--since', `-${sinceHours}h`, '-n', String(MAX_LINES), '--no-pager', '-o', 'json', '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT');
        const r = await exec.run('journalctl', args, { privileged: true });
        if (r.code !== 0) { entry.error = `journalctl exit ${r.code}`; result.ok = false; continue; }
        const groups = new Map();
        for (const line of String(r.stdout || '').split('\n')) {
            if (!line) continue;
            let j;
            try { j = JSON.parse(line); } catch { continue; }
            const msg = messageText(j.MESSAGE);
            if (!msg || !isError(j.PRIORITY, msg)) continue;
            const at = Math.floor(Number(j.__REALTIME_TIMESTAMP) / 1000);
            if (!Number.isFinite(at)) continue;
            entry.lines += 1;
            const s = shape(msg);
            let g = groups.get(s);
            if (!g) {
                if (groups.size >= MAX_KEYS) { entry.others += 1; continue; }
                g = { shape: s, unit: typeof j._SYSTEMD_UNIT === 'string' ? j._SYSTEMD_UNIT : null, count: 0, first: at, last: at, hours: new Set() };
                groups.set(s, g);
            }
            g.count += 1;
            if (at < g.first) g.first = at;
            if (at > g.last) g.last = at;
            const ago = Math.floor((now - at) / HOUR);
            if (ago >= 0 && ago < stuckHours) g.hours.add(ago);
        }
        const all = [...groups.values()].map((g) => {
            const stuck = g.hours.size >= stuckHours;
            const out = { shape: g.shape, unit: g.unit, count: g.count, first: new Date(g.first).toISOString(), last: new Date(g.last).toISOString(), hours: g.hours.size, stuck };
            if (stuck) out.cause = cause(g.shape);
            return out;
        }).sort((a, b) => (b.stuck - a.stuck) || (b.count - a.count) || (a.shape < b.shape ? -1 : 1));
        for (const g of all) if (g.stuck) { entry.loops += 1; result.loops.push({ service: svc.id, unit: g.unit, cause: g.cause, count: g.count, shape: g.shape }); }
        entry.groups = all.slice(0, top);
        for (const g of all.slice(top)) entry.others += g.count;
    }
    if (metrics) { try { await writeMetrics(exec, inv.textfileDir || TEXTFILE_DIR, result, now); } catch { /* metrics never fail a run */ } }
    return result;
}

async function writeMetrics(exec, dir, r, now) {
    if (!(await exec.readdir(dir))) return false;
    const lines = [
        '# HELP openvibe_error_loops Error shapes a service logged in every one of the last stuck_hours hours (ovhost errors).',
        '# TYPE openvibe_error_loops gauge',
    ];
    for (const s of r.services) if (!s.error) lines.push(`openvibe_error_loops{service="${s.service}"} ${s.loops}`);
    lines.push('# HELP openvibe_error_groups_last_run_timestamp_seconds When ovhost errors last ran.', '# TYPE openvibe_error_groups_last_run_timestamp_seconds gauge', `openvibe_error_groups_last_run_timestamp_seconds ${Math.floor(now / 1000)}`);
    await exec.writeFile(path.join(dir, 'openvibe_error_groups.prom'), `${lines.join('\n')}\n`, { mode: 0o644 });
    return true;
}

module.exports = { errorGroups, shape, isError, cause, unitsOf, MAX_KEYS };
