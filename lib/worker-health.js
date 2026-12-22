'use strict';
/**
 * One worker instance's health from what systemd itself reports (read-only), so `ovhost status` tells a
 * worker that crashes and comes back every few seconds apart from one that runs, and a failed lookup
 * apart from a stopped worker:
 *
 *   running        active, and not restarting in a loop
 *   starting       activating for the first time
 *   restart-loop   systemd is waiting to restart it after a crash (sub `auto-restart`), or it has been
 *                  restarted automatically LOOP_RESTARTS times or more and its current run began less than
 *                  LOOP_WINDOW_MS ago
 *   failed         it stopped with a failure; `result` names the class systemd gives (exit-code, signal,
 *                  core-dump, oom-kill, timeout, watchdog, start-limit-hit, ...)
 *   stopped        inactive without a failure (an old release's instance that drained and exited)
 *   unknown        systemctl did not answer: never read as stopped, and never as running
 *
 * `since` is when the current state began (systemd's StateChangeTimestamp), or null when systemd gives
 * no time this can read without guessing a time zone.
 */
const LOOP_RESTARTS = 3;
const LOOP_WINDOW_MS = 10 * 60 * 1000;

/** "Tue 2026-12-22 10:00:00 UTC" -> epoch ms. Only UTC/GMT: another zone name would be a guess. */
function parseSystemdTime(s) {
    const m = /(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (?:UTC|GMT)$/.exec(String(s || '').trim());
    if (!m) return null;
    const ms = Date.parse(`${m[1]}T${m[2]}Z`);
    return Number.isFinite(ms) ? ms : null;
}

/** st: systemd.show() of the instance; nowMs: the current time. -> { health, restarts, result, since } */
function workerHealth(st, nowMs) {
    const sinceMs = parseSystemdTime(st.stateChange);
    const out = { health: 'unknown', restarts: Number.isFinite(st.restarts) ? st.restarts : 0, result: null, since: sinceMs == null ? null : new Date(sinceMs).toISOString() };
    if (st.result && st.result !== 'success') out.result = st.result;
    const recent = sinceMs != null && nowMs - sinceMs >= 0 && nowMs - sinceMs < LOOP_WINDOW_MS;
    const looping = st.sub === 'auto-restart' || (out.restarts >= LOOP_RESTARTS && recent);
    if (st.active === 'failed') out.health = 'failed';
    else if (looping && (st.active === 'active' || st.active === 'activating')) out.health = 'restart-loop';
    else if (st.active === 'active') out.health = 'running';
    else if (st.active === 'activating') out.health = 'starting';
    else if (st.active === 'inactive' || st.active === 'deactivating') out.health = out.result ? 'failed' : 'stopped';
    return out;
}

/** Health a person must act on. */
const needsAttention = (h) => h === 'restart-loop' || h === 'failed' || h === 'unknown';

module.exports = { workerHealth, parseSystemdTime, needsAttention, LOOP_RESTARTS, LOOP_WINDOW_MS };
