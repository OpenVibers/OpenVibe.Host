'use strict';
/** Plan card 73 (ID-06): ovhost status reads each service's own readiness answer, scoped to that service. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { scenario, test, runTests } = require('./helpers');
const { readyState, readyLabel, STALE_SECONDS, SKEW_SECONDS } = require('../lib/ready-state');

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const ok = (body) => ({ ok: true, status: 200, body: JSON.stringify(body) });
const check = (at, required = true, status = 'ok') => ({ status, required, checked_at: at, latency_ms: 1 });

runTests([
    test('healthy, optional degraded, stale, not ready and unreachable answers each get their own state', () => {
        const healthy = readyState(ok({ ready: true, status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) } }), { nowMs: NOW });
        assert.deepStrictEqual(healthy, { state: 'ready', checkedAt: ago(1), failed: [], degraded: [], skipped: [], stale: [] });

        const degraded = readyState(ok({ status: 'degraded', checked_at: ago(1), degraded: ['media'], skipped: [], checks: { db: check(ago(1)), media: check(ago(1), false, 'fail') } }), { nowMs: NOW });
        assert.strictEqual(degraded.state, 'degraded');
        assert.deepStrictEqual(degraded.degraded, ['media']);
        assert.strictEqual(readyLabel({ ...degraded, status: 200 }), 'degraded(media)');

        // Nothing verified (all skipped): degraded, never green.
        const unverified = readyState(ok({ status: 'degraded', checked_at: ago(1), degraded: [], skipped: ['db'], checks: {} }), { nowMs: NOW });
        assert.strictEqual(readyLabel(unverified), 'degraded(unverified)');

        // An old answer (a cached body) and an old required check are stale; an old optional check is not.
        const oldBody = readyState(ok({ status: 'ready', checked_at: ago(STALE_SECONDS + 5), checks: {} }), { nowMs: NOW });
        assert.strictEqual(oldBody.state, 'stale');
        assert.strictEqual(readyLabel(oldBody), `STALE(since ${ago(STALE_SECONDS + 5)})`);
        const oldCheck = readyState(ok({ status: 'ready', checked_at: ago(1), checks: { db: check(ago(STALE_SECONDS + 5)), feed: check(ago(STALE_SECONDS + 5), false) } }), { nowMs: NOW });
        assert.deepStrictEqual([oldCheck.state, oldCheck.stale], ['stale', ['db']]);
        const future = readyState(ok({ status: 'ready', checked_at: new Date(NOW + 3600e3).toISOString(), checks: {} }), { nowMs: NOW });
        assert.strictEqual(future.state, 'stale', 'a time later than now is not fresh evidence');

        const down = readyState({ ok: false, status: 503, body: JSON.stringify({ status: 'not_ready', checked_at: ago(1), failed: ['db'], degraded: ['media'] }) }, { nowMs: NOW });
        assert.deepStrictEqual([down.state, down.failed, down.degraded], ['not_ready', ['db'], ['media']]);
        assert.strictEqual(readyLabel({ ...down, status: 503 }), 'NOT READY (503: db)');

        const gone = readyState({ ok: false, status: 0, error: 'ECONNREFUSED' }, { nowMs: NOW });
        assert.strictEqual(readyLabel({ ...gone, error: 'ECONNREFUSED' }), 'NOT READY (ECONNREFUSED)');
    }),

    test('a plain 2xx stays ready; odd names, times and text from the body are never repeated', () => {
        assert.strictEqual(readyState({ ok: true, status: 200, body: 'OK' }, { nowMs: NOW }).state, 'ready');
        assert.strictEqual(readyState({ ok: true, status: 204, body: '' }, { nowMs: NOW }).state, 'ready');
        const odd = readyState(ok({ status: 'degraded', checked_at: 'yesterday', degraded: ['media', '<script>', 'x y', 7], error: 'postgres://u:p@db', checks: { 'Bad Name': check(ago(99999)) } }), { nowMs: NOW });
        assert.deepStrictEqual(odd, { state: 'degraded', checkedAt: null, failed: [], degraded: ['media'], skipped: [], stale: [] });
    }),

    test('ovhost status names one service degraded and one stale without marking any other service', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = (s) => new Date(now - s * 1000).toISOString();
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ready: true, status: 'degraded', checked_at: at(1), failed: [], degraded: ['media'], skipped: [], checks: { db: check(at(1)), media: { ...check(at(1), false, 'fail'), error: 'secret-ish detail' } } } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: { ready: true, status: 'ready', checked_at: at(1), failed: [], degraded: [], skipped: [], checks: { db: check(at(STALE_SECONDS * 2)) } } }));
        const r = await host.cli('status');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /^live +[0-9a-f]{12} degraded\(media\) /m);
        assert.match(r.out, /^events +[0-9a-f]{12} STALE\(db\) /m);
        assert.match(r.out, /^media +[0-9a-f]{12} ready /m);
        assert.match(r.out, /^tools +[0-9a-f]{12} ready /m);
        assert.doesNotMatch(r.out, /NOT READY/, 'one degraded and one stale service invent no outage');

        const [live] = JSON.parse((await host.cli('status', 'live', '--json')).out);
        assert.strictEqual(live.ready.ok, true);
        assert.strictEqual(live.ready.state, 'degraded');
        assert.strictEqual(live.ready.checkedAt, at(1));
        assert.strictEqual(live.ready.observedAt, new Date(now).toISOString());
        assert.ok(!JSON.stringify(live).includes('secret-ish'), 'check detail and error text stay out of status');
        assert.deepStrictEqual(host.restarts(), [], 'status never restarts anything');
    }),
    test('checked_at is shown only as a canonical ISO time; text Date.parse also takes never reaches status', async () => {
        // Date.parse accepts RFC 2822 dates with "(comments)" and newlines; none of it may be repeated.
        const forged = `${new Date(NOW - 3600e3).toUTCString()} (\nforged 000000000000 ready\n)`;
        assert.ok(Number.isFinite(Date.parse(forged)), 'the forged time is one Date.parse accepts');
        const r = readyState(ok({ status: 'ready', checked_at: forged, checks: {} }), { nowMs: NOW });
        assert.deepStrictEqual([r.state, r.checkedAt], ['ready', null]);
        // A real ISO time with an offset is rewritten as UTC, in the result and in the label.
        const offset = readyState(ok({ status: 'ready', checked_at: '2026-12-21T13:30:00+02:00', checks: {} }), { nowMs: NOW });
        assert.deepStrictEqual([offset.state, offset.checkedAt], ['stale', '2026-12-21T11:30:00.000Z']);
        assert.strictEqual(readyLabel(offset), 'STALE(since 2026-12-21T11:30:00.000Z)');
        // A required check's own time is read the same strict way.
        const oddCheck = readyState(ok({ status: 'ready', checked_at: ago(1), checks: { db: check(forged) } }), { nowMs: NOW });
        assert.deepStrictEqual([oddCheck.state, oddCheck.stale], ['ready', []]);

        const host = scenario();
        const now = host.exec.now();
        const iso = (s) => new Date(now - s * 1000).toISOString();
        const old = new Date(now - 3600e3);
        const withOffset = `${new Date(old.getTime() + 2 * 3600e3).toISOString().slice(0, 19)}+02:00`;
        const forgedHere = `${old.toUTCString()} (\nforged 000000000000 ready\n)`;
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ready: true, status: 'ready', checked_at: withOffset, failed: [], degraded: [], skipped: [], checks: { db: check(iso(1)) } } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: { ready: true, status: 'ready', checked_at: forgedHere, failed: [], degraded: [], skipped: [], checks: { db: check(iso(1)) } } }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.doesNotMatch(text.out, /forged/, 'no text from checked_at in the table');
        for (const line of text.out.split('\n').filter(Boolean)) assert.match(line, /^(live|media|tools|sites|events) /, `one row per service: ${JSON.stringify(line)}`);
        assert.match(text.out, new RegExp(`^live +[0-9a-f]{12} STALE\\(since ${old.toISOString().replace(/\./g, '\\.')}\\) `, 'm'));
        assert.match(text.out, /^events +[0-9a-f]{12} ready /m);

        const rows = JSON.parse((await host.cli('status', 'live', 'events', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.strictEqual(by.live.checkedAt, old.toISOString());
        assert.strictEqual(by.events.checkedAt, null);
        assert.ok(!JSON.stringify(rows).includes('forged'), 'no text from checked_at in --json');
    }),

    test('skipped checks and clock skew read as docs/ready-health.md says', () => {
        // A skipped required check is in `degraded`: the service cannot say it serves that.
        const skippedRequired = readyState(ok({ status: 'degraded', checked_at: ago(1), degraded: ['db'], skipped: ['db'], checks: { db: check(ago(1), true, 'skipped'), cache: check(ago(1)) } }), { nowMs: NOW });
        assert.strictEqual(readyLabel(skippedRequired), 'degraded(db)');
        // A skipped optional check leaves the service ready when another check passed; it is listed, not shown.
        const skippedOptional = readyState(ok({ status: 'ready', checked_at: ago(1), degraded: [], skipped: ['media'], checks: { db: check(ago(1)), media: check(ago(1), false, 'skipped') } }), { nowMs: NOW });
        assert.deepStrictEqual([readyLabel(skippedOptional), skippedOptional.skipped], ['ready', ['media']]);
        // Up to SKEW_SECONDS ahead is fresh; past it is stale.
        const ahead = (s) => readyState(ok({ status: 'ready', checked_at: new Date(NOW + s * 1000).toISOString(), checks: {} }), { nowMs: NOW }).state;
        assert.deepStrictEqual([ahead(SKEW_SECONDS - 1), ahead(SKEW_SECONDS), ahead(SKEW_SECONDS + 1)], ['ready', 'ready', 'stale']);

        const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'ready-health.md'), 'utf8');
        const section = doc.slice(doc.indexOf('## `ovhost status`'), doc.indexOf('## What it cannot see'));
        const row = (label) => section.split('\n').find((l) => l.startsWith(`| \`${label}`)) || '';
        assert.match(row('degraded('), /required checks that were skipped/);
        assert.doesNotMatch(row('degraded('), /optional checks failed or were skipped/);
        assert.match(row('STALE('), new RegExp(`older than ${STALE_SECONDS / 60} minutes, or more than ${SKEW_SECONDS} seconds later`));
        assert.match(section, /skipped optional check is not `degraded`/);
        assert.match(section, /still reads `ready` when another check passed/);
    }),
]);
