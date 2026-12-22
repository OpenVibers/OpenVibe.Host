'use strict';
/**
 * `ovhost errors`: the services' recurring errors, grouped by shape, and the loops that fail the same way every hour.
 *
 * The 2026-11-02 audit found Bench's outbox retrying every event for days because a grant and an Events source were
 * missing; nothing said so, because each failed line was new to every check. This reads the journal of each service's
 * units, workers and auxiliary units (journalctl -o json, argv only, read-only, with a deadline), keeps the error lines
 * and folds what changes from line to line (ids, emails, addresses, times, query strings, secrets after a key name, and
 * every number but an HTTP 4xx/5xx status: retry counts, ports, sizes) into one shape. A shape is counted per service:
 * a thousand lines of one case are one group, not a thousand.
 *
 * An error line is one whose stated level is error or worse (a JSON logger's `level`, logfmt `level=`, or a leading
 * `ERROR`/`INFO`/... tag); a line that states a lower level (info, warn, debug) is not counted, whatever its words.
 * Only a line that states no level falls back to the journal priority (err or worse) or to an error word or status.
 * Each line is attributed to the service unit it came from (`_SYSTEMD_UNIT`) or, for systemd's own lines, the unit
 * they are about (`UNIT`), and only when that unit is one of the service's; anything else is `unattributed`.
 *
 * A shape seen in every one of the last `stuckHours` hours is a stuck loop, named once per service and shape, with a
 * likely cause (a grant or permission, a source or missing target, or other). A read that was cut (capped at
 * MAX_LINES, unparsable lines, a journal that does not reach back over the stuck window) is `partial`: a loop it did
 * see is real, but "no loop" is unknown, and the run says so (ok false, exit 2). A read past READ_TIMEOUT_MS is killed
 * and failed, never waited on.
 *
 * With `metrics`, it updates openvibe_error_groups.prom for the services it read and keeps every other service's lines
 * as they were: openvibe_error_loops{service} (stuck shapes; only when known), openvibe_error_groups_read_ok{service}
 * (0 when the read failed or was partial) and openvibe_error_groups_last_run_timestamp_seconds{service}.
 *
 * Bounded: at most MAX_LINES journal lines per service, MAX_KEYS shapes tracked (the rest count as `others`), shapes
 * clipped to 200 characters, MAX_UNITS unit names per group. Only folded shapes leave the command, never a raw line.
 */
const path = require('path');

const TEXTFILE_DIR = '/var/lib/prometheus/node-exporter';
const PROM_FILE = 'openvibe_error_groups.prom';
const HOUR = 3600 * 1000;
const MAX_LINES = 50000;
const MAX_KEYS = 5000;
const MAX_UNITS = 8;
const SHAPE_MAX = 200;
const READ_TIMEOUT_MS = 60 * 1000;
const ERROR_WORDS = /\b(error|errors|err|fail|failed|failing|failure|denied|forbidden|refused|missing|unauthori[sz]ed|exception|timeout|timed out|ECONN[A-Z]+|EACCES|ENOENT)\b/i;
const HTTP_ERROR = /(^|\s)[45]\d\d(\s|$)/;
const GRANT = /\b(grant|grants|capabilit\w*|scope|forbidden|403|not allowed|permission|unauthori[sz]ed|401)\b/i;
const SOURCE = /\b(source|sources|404|not found|unknown|no such|missing)\b/i;
// A count of tries, in any of the usual spellings: "attempt 3", "retry #12", "try 4/10", "(437 of 1000)", "after 9 retries".
const RETRY_BEFORE = /\b(attempts?|retry|retries|retrying|try|tries|tried|round|delivery|deliveries)(\s*(?:#|no\.?|number|=|:)?\s*)\d+(\s*(?:\/|of)\s*\d+)?/gi;
const RETRY_AFTER = /\b\d+(\s*(?:\/|of)\s*\d+)?(\s+(?:attempts?|retries|tries|times|failures))\b/gi;
const LEVELS = { trace: 'low', debug: 'low', info: 'low', notice: 'low', warn: 'low', warning: 'low', error: 'error', err: 'error', fatal: 'error', crit: 'error', critical: 'error', alert: 'error', emerg: 'error', panic: 'error' };
// A level tag at the start, after an optional timestamp: "[info] …", "<warn> …", "INFO …", "Error: …" (a bare word in
// mixed or lower case only with a colon, so "Trace id 7 failed" or "error connecting" is not read as a tag).
const LEADING_LEVEL = /^\s*(?:\d{4}-\d\d-\d\d[T ][\d:.]+(?:Z|[+-]\d\d:?\d\d)?\s+)?(?:[[(<]\s*([A-Za-z]+)\s*[\])>]|([A-Z]+)(?=[\s:|-])|([A-Za-z]+):)/;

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
        .replace(RETRY_BEFORE, (m, word, sep, of) => `${word}${sep}<n>${of ? of.replace(/\d+/, '<n>') : ''}`)
        .replace(RETRY_AFTER, (m, of, word) => `<n>${of ? of.replace(/\d+/, '<n>') : ''}${word}`)
        .replace(/\b\d+(\s*\/\s*|\s+of\s+)\d+\b/g, '<n>$1<n>') // "3/5", "437 of 1000": a count, whatever the numbers
        .replace(/\/\d+(?=[/\s"'?]|$)/g, '/<n>')
        .replace(/\b\d+(\.\d+)?(ms|s|kb|mb|gb|b)\b/gi, '<n>$2')
        // Every other number is folded too; only an HTTP error status (400-599) is kept: it is the kind of failure.
        .replace(/\b\d+(\.\d+)?\b/g, (m) => (/^[45]\d\d$/.test(m) ? m : '<n>'))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SHAPE_MAX);
}

/** The level a message states about itself ('error' | 'low'), or null when it states none. */
function statedLevel(message) {
    if (message.startsWith('{')) {
        try {
            const j = JSON.parse(message);
            const lv = j && (j.level != null ? j.level : j.severity != null ? j.severity : j.lvl);
            if (typeof lv === 'number' && lv >= 10) return lv >= 50 ? 'error' : 'low'; // pino/bunyan: 30 info, 40 warn, 50 error
            if (typeof lv === 'number' && lv >= 0) return lv <= 3 ? 'error' : 'low'; // syslog numbers: 3 err, 6 info
            if (typeof lv === 'string') return LEVELS[lv.toLowerCase()] || null;
        } catch { /* plain text */ }
    }
    const kv = /\blevel=["']?([a-z]+)/i.exec(message);
    if (kv && LEVELS[kv[1].toLowerCase()]) return LEVELS[kv[1].toLowerCase()];
    const lead = LEADING_LEVEL.exec(message);
    const tag = lead && (lead[1] || lead[2] || lead[3]);
    return (tag && LEVELS[tag.toLowerCase()]) || null;
}

function isError(priority, message) {
    const stated = statedLevel(String(message));
    if (stated) return stated === 'error';
    const p = Number(priority);
    if (Number.isInteger(p) && p <= 3) return true;
    if (Number.isInteger(p) && p >= 7) return false; // debug, set on purpose (stdout and stderr default to info)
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

/** A test for "this unit name is one of the service's units" (a template matches its instances only). */
function unitMatcher(units) {
    const exact = new Set(units.filter((u) => !u.includes('*')));
    const templates = units.filter((u) => u.includes('*')).map((u) => u.split('*'));
    return (name) => typeof name === 'string' && name !== '' && (exact.has(name)
        || templates.some(([pre, post]) => name.length > pre.length + post.length && name.startsWith(pre) && name.endsWith(post) && !name.slice(pre.length, name.length - post.length).includes('/')));
}

/** The service unit a journal entry came from, or the one systemd wrote it about; null when it is none of them. */
function attribute(j, isOurs) {
    for (const f of ['_SYSTEMD_UNIT', 'UNIT', 'OBJECT_SYSTEMD_UNIT']) if (isOurs(j[f])) return j[f];
    return null;
}

function messageText(m) {
    if (Array.isArray(m)) { try { return Buffer.from(m).toString('utf8'); } catch { return ''; } }
    return typeof m === 'string' ? m : '';
}

/**
 * Whether the journal reaches back over the stuck window at all (an entry of any unit older than its start). A journal
 * that was vacuumed or kept in memory since a recent boot cannot tell "no loop" from "loop older than the journal".
 * Answers true, false, or null when it could not be asked.
 */
async function journalReaches(exec, stuckHours) {
    const r = await exec.run('journalctl', ['--until', `-${stuckHours}h`, '-n', '1', '--no-pager', '-o', 'json', '--output-fields=PRIORITY'], { privileged: true, timeoutMs: READ_TIMEOUT_MS });
    if (r.code !== 0) return null;
    return String(r.stdout || '').split('\n').some((l) => { try { return Number.isFinite(Number(JSON.parse(l).__REALTIME_TIMESTAMP)); } catch { return false; } });
}

/**
 * Group the error lines of each service. opts: services (ids, default all), sinceHours (24), stuckHours (6),
 * top (20 groups shown), metrics (update the textfile), now (ms; default the executor's clock), maxLines (MAX_LINES).
 * Answers { ok, since_hours, stuck_hours, journal_reaches, services: [{ service, read, partial: [...], read_hours,
 * lines, groups: [...], others, loops, loops_known, error? }], loops, metrics? }. `read` is complete | partial | failed;
 * `loops_known` is false when a partial read found none (it may have missed one). ok is false unless every service
 * was read and its loops are known.
 */
async function errorGroups(ctx, { services = null, sinceHours = 24, stuckHours = 6, top = 20, metrics = false, now = null, maxLines = MAX_LINES } = {}) {
    const { exec, inv } = ctx;
    if (now == null) now = exec.now ? exec.now() : Date.now();
    const list = services && services.length ? services.map((id) => require('./inventory').service(inv, id)) : Object.values(inv.services);
    const result = { ok: true, since_hours: sinceHours, stuck_hours: stuckHours, journal_reaches: null, services: [], loops: [] };
    let reaches;
    for (const svc of list) {
        const units = unitsOf(svc);
        const entry = { service: svc.id, read: 'complete', partial: [], read_hours: sinceHours, lines: 0, groups: [], others: 0, loops: 0, loops_known: true };
        result.services.push(entry);
        if (!units.length) continue;
        if (reaches === undefined) reaches = result.journal_reaches = await journalReaches(exec, stuckHours);
        const isOurs = unitMatcher(units);
        const args = [];
        for (const u of units) args.push('-u', u);
        args.push('--since', `-${sinceHours}h`, '-n', String(maxLines), '--no-pager', '-o', 'json', '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,UNIT,OBJECT_SYSTEMD_UNIT');
        const r = await exec.run('journalctl', args, { privileged: true, timeoutMs: READ_TIMEOUT_MS });
        if (r.code !== 0) {
            entry.read = 'failed';
            entry.error = r.code === 124 ? `journalctl timed out after ${READ_TIMEOUT_MS / 1000} s` : `journalctl exit ${r.code}`;
            entry.loops_known = false;
            result.ok = false;
            continue;
        }
        const groups = new Map();
        let read = 0;
        let unparsed = 0;
        let oldest = Infinity;
        for (const line of String(r.stdout || '').split('\n')) {
            if (!line) continue;
            read += 1;
            let j;
            try { j = JSON.parse(line); } catch { unparsed += 1; continue; }
            const at = Math.floor(Number(j && j.__REALTIME_TIMESTAMP) / 1000);
            if (!Number.isFinite(at)) { unparsed += 1; continue; }
            if (at < oldest) oldest = at;
            const msg = messageText(j.MESSAGE);
            if (!msg || !isError(j.PRIORITY, msg)) continue;
            entry.lines += 1;
            const s = shape(msg);
            let g = groups.get(s);
            if (!g) {
                if (groups.size >= MAX_KEYS) { entry.others += 1; continue; }
                g = { shape: s, units: new Map(), unattributed: 0, count: 0, first: at, last: at, hours: new Set() };
                groups.set(s, g);
            }
            g.count += 1;
            const unit = attribute(j, isOurs);
            if (!unit) g.unattributed += 1;
            else if (g.units.has(unit) || g.units.size < MAX_UNITS) g.units.set(unit, (g.units.get(unit) || 0) + 1);
            else g.unattributed += 1;
            if (at < g.first) g.first = at;
            if (at > g.last) g.last = at;
            const ago = Math.floor((now - at) / HOUR);
            if (ago >= 0 && ago < stuckHours) g.hours.add(ago);
        }
        // What the read covered. journalctl -n keeps the newest lines, so a capped read still holds the whole stuck
        // window when its oldest line is older than the window's start.
        const capped = read >= maxLines;
        if (capped) {
            entry.partial.push('capped');
            entry.read_hours = Number.isFinite(oldest) ? Math.max(0, Math.floor(((now - oldest) / HOUR) * 10) / 10) : 0;
        }
        if (unparsed) { entry.partial.push('unparsed'); entry.unparsed = unparsed; }
        if (reaches !== true) entry.partial.push(reaches === false ? 'journal-short' : 'journal-unknown');
        if (entry.partial.length) entry.read = 'partial';
        const windowRead = reaches === true && !unparsed && (!capped || oldest <= now - stuckHours * HOUR);
        const all = [...groups.values()].map((g) => {
            const stuck = g.hours.size >= stuckHours;
            const units = [...g.units.keys()].sort();
            const out = { shape: g.shape, unit: units.length === 1 && !g.unattributed ? units[0] : null, units, unattributed: g.unattributed, count: g.count, first: new Date(g.first).toISOString(), last: new Date(g.last).toISOString(), hours: g.hours.size, stuck };
            if (stuck) out.cause = cause(g.shape);
            return out;
        }).sort((a, b) => (b.stuck - a.stuck) || (b.count - a.count) || (a.shape < b.shape ? -1 : 1));
        for (const g of all) if (g.stuck) { entry.loops += 1; result.loops.push({ service: svc.id, unit: g.unit, units: g.units, unattributed: g.unattributed, cause: g.cause, count: g.count, shape: g.shape }); }
        // A loop seen is a loop; "none" is only known when the whole stuck window was read.
        entry.loops_known = entry.loops > 0 || windowRead;
        if (!entry.loops_known) result.ok = false;
        entry.groups = all.slice(0, top);
        for (const g of all.slice(top)) entry.others += g.count;
    }
    if (metrics) {
        try { result.metrics = await writeMetrics(exec, inv, result, now); } catch (err) { result.metrics = { written: false, error: `could not write ${PROM_FILE}: ${err.message}` }; }
        if (!result.metrics.written) result.ok = false;
    }
    return result;
}

const SERIES = [
    ['openvibe_error_loops', 'Error shapes a service logged in every one of the last stuck_hours hours (ovhost errors); absent when unknown.'],
    ['openvibe_error_groups_read_ok', '1 when ovhost errors last read the service\'s journal completely; 0 when the read failed or was partial.'],
    ['openvibe_error_groups_last_run_timestamp_seconds', 'When ovhost errors last read the service\'s journal.'],
];
const SERIES_LINE = /^(openvibe_error_loops|openvibe_error_groups_read_ok|openvibe_error_groups_last_run_timestamp_seconds)\{service="([^"\\]+)"\} (\S+)$/;

/**
 * Update the textfile for the services this run read; every other service's lines stay as the last run that read it
 * wrote them (a scoped run, or a sibling that failed, never erases them). A service no longer in the inventory drops.
 */
async function writeMetrics(exec, inv, r, now) {
    const dir = inv.textfileDir || TEXTFILE_DIR;
    if (!(await exec.readdir(dir))) return { written: false, error: `no textfile directory ${dir}` };
    const file = path.join(dir, PROM_FILE);
    const read = new Set(r.services.map((s) => s.service));
    const known = new Set(Object.keys(inv.services || {}));
    const values = new Map(SERIES.map(([name]) => [name, new Map()]));
    for (const line of String((await exec.readFile(file)) || '').split('\n')) {
        const m = SERIES_LINE.exec(line);
        if (m && !read.has(m[2]) && known.has(m[2])) values.get(m[1]).set(m[2], m[3]);
    }
    for (const s of r.services) {
        if (s.read !== 'failed' && s.loops_known) values.get('openvibe_error_loops').set(s.service, String(s.loops));
        values.get('openvibe_error_groups_read_ok').set(s.service, s.read === 'complete' && s.loops_known ? '1' : '0');
        values.get('openvibe_error_groups_last_run_timestamp_seconds').set(s.service, String(Math.floor(now / 1000)));
    }
    const lines = [];
    for (const [name, help] of SERIES) {
        lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
        for (const [svc, v] of [...values.get(name)].sort((a, b) => (a[0] < b[0] ? -1 : 1))) lines.push(`${name}{service="${svc}"} ${v}`);
    }
    await exec.writeFile(file, `${lines.join('\n')}\n`, { mode: 0o644 });
    return { written: true };
}

module.exports = { errorGroups, shape, isError, statedLevel, cause, unitsOf, unitMatcher, MAX_KEYS, MAX_LINES, READ_TIMEOUT_MS };
