'use strict';
/**
 * Each named component (check) of one service's own readiness answer, with its own state and time (plan card 73,
 * ID-06). `ovhost status --checks` prints them under the service; `--json` carries them as `ready.components`.
 *
 *   healthy      status `ok` with its own usable time, not stale
 *   degraded     an optional component that did not pass, or a required one that was skipped: the service serves
 *   stale        status `ok`, but its time is older than STALE_SECONDS (or more than SKEW_SECONDS ahead)
 *   unavailable  a required component that did not pass
 *   skipped      an optional component that checked nothing
 *   unverified   status `ok` with no usable time: it proves nothing
 *
 * A component's state is its own: it never changes the service's state (lib/ready-state.js decides that), and no
 * component marks another service or the host. Only components of an answer bound to this service are read: an
 * unreachable service, a plain 2xx, a body without a `checks` map or another service's answer has none. Names
 * that are not plain check names are left out, times are rewritten as ISO 8601 UTC (or null), and a check's
 * detail and error text are never read. A demo/QA check (`synthetic: true`, lib/ready-state.js) is not a
 * component: it never counts, and `ovhost status` shows it on its own `demo/QA, not counted` line.
 */
const { parseBody, parseTime, tooOld, NAME_RE, STALE_SECONDS } = require('./ready-state');

const MAX_COMPONENTS = 64;
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const listed = (v) => new Set(Array.isArray(v) ? v.filter((n) => typeof n === 'string' && NAME_RE.test(n)) : []);

function componentState(c, required, at, nowMs, staleSeconds, said) {
    // The service's own failed/degraded/skipped lists are its word too (the row above reads them): a component
    // one of them names is never shown healthy, whatever its check entry says.
    if (said.failed.has(c.name)) return required ? 'unavailable' : 'degraded';
    if (said.degraded.has(c.name)) return 'degraded';
    if (said.skipped.has(c.name) && c.status !== 'skipped') return required ? 'degraded' : 'skipped';
    if (c.status === 'ok') {
        if (at === null) return 'unverified';
        return tooOld(at, nowMs, staleSeconds) ? 'stale' : 'healthy';
    }
    if (c.status === 'skipped') return required ? 'degraded' : 'skipped';
    return required ? 'unavailable' : 'degraded';
}

/**
 * @param {{ status?: number, body?: string }} probe readiness.probe()'s answer
 * @param {{ nowMs: number, service: string, staleSeconds?: number }} opts `service`: the id this answer must name
 * @returns {{ components: Array<{ name: string, state: string, required: boolean, checkedAt: string|null }>, omitted: number, unread: string|null }}
 *   `unread`: why an answer's checks could not be read (`body`: not usable JSON, `service`: names no service,
 *   `checks`: not a map of checks), so that it is never shown as an answer that named none; null otherwise.
 */
function readyComponents(probe, { nowMs, service, staleSeconds = STALE_SECONDS } = {}) {
    const none = (unread = null) => ({ components: [], omitted: 0, unread });
    if (!probe || !probe.status) return none();
    const { b, broken } = parseBody(probe.body);
    if (broken) return none('body');
    if (!b) return none();
    if (b.service == null && Object.hasOwn(b, 'checks')) return none('service');
    if (b.service !== service) return none();
    if (Object.hasOwn(b, 'checks') && !plainObject(b.checks)) return none('checks');
    if (!plainObject(b.checks)) return none();
    const said = { failed: listed(b.failed), degraded: listed(b.degraded), skipped: listed(b.skipped) };
    const all = [];
    for (const [name, c] of Object.entries(b.checks)) {
        if (!NAME_RE.test(name) || !plainObject(c)) continue;
        if (c.synthetic === true) continue;
        const required = c.required !== false;
        const at = parseTime(c.checked_at);
        all.push({ name, state: componentState({ ...c, name }, required, at, nowMs, staleSeconds, said), required, checkedAt: at === null ? null : new Date(at).toISOString() });
    }
    all.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    return { components: all.slice(0, MAX_COMPONENTS), omitted: Math.max(0, all.length - MAX_COMPONENTS), unread: null };
}

/** The indented lines `ovhost status --checks` prints under a service row. */
function componentLines(ready) {
    if (!ready) return ['  no readiness URL'];
    const list = ready.components || [];
    if (!list.length) {
        // An answer that could not be read is never shown as one that named no checks.
        if (ready.state === 'unreachable') return ['  no answer, so no checks to show'];
        if (ready.state === 'wrong_service') return ['  answered as another service, so none of its checks are shown'];
        if (ready.componentsUnread) return [`  its answer could not be read (${ready.componentsUnread}), so no checks to show`];
        if (Array.isArray(ready.synthetic) && ready.synthetic.length) return ['  only demo/QA checks in its answer, not counted'];
        return ['  no named checks in its answer'];
    }
    const lines = list.map((c) => `  ${c.name.padEnd(16)} ${c.state.padEnd(11)} ${c.checkedAt || 'no time'}${c.required ? '' : ' optional'}`);
    if (ready.componentsOmitted) lines.push(`  ${ready.componentsOmitted} more not shown (--json has the first ${MAX_COMPONENTS})`);
    return lines;
}

module.exports = { readyComponents, componentLines, MAX_COMPONENTS };
