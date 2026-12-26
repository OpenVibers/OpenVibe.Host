'use strict';
/** Plan card 73 (ID-06): ovhost status reads each service's own readiness answer, scoped to that service. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { scenario, test, runTests } = require('./helpers');
const { readyState: rawReadyState, readyLabel, readyIdentity, syntheticLine, STALE_SECONDS, SKEW_SECONDS } = require('../lib/ready-state');
const { normalise } = require('../lib/inventory');
const { status } = require('../lib/commands/status');

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();
// Every answer below is Live's own unless a test says otherwise: the body names the service asked.
const ok = (body) => ({ ok: true, status: 200, body: JSON.stringify({ service: 'live', ...body }) });
const readyState = (probe, opts) => rawReadyState(probe, { service: 'live', ...opts });
const check = (at, required = true, status = 'ok') => ({ status, required, checked_at: at, latency_ms: 1 });

runTests([
    test('healthy, optional degraded, stale, not ready and unreachable answers each get their own state', () => {
        const healthy = readyState(ok({ ready: true, status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) } }), { nowMs: NOW });
        assert.deepStrictEqual(healthy, { state: 'ready', checkedAt: ago(1), failed: [], degraded: [], unconfirmed: [], skipped: [], stale: [], unverified: [], synthetic: [], answeredAs: null });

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

        const down = readyState({ ok: false, status: 503, body: JSON.stringify({ service: 'live', status: 'not_ready', checked_at: ago(1), failed: ['db'], degraded: ['media'] }) }, { nowMs: NOW });
        assert.deepStrictEqual([down.state, down.failed, down.degraded], ['not_ready', ['db'], ['media']]);
        assert.strictEqual(readyLabel({ ...down, status: 503 }), 'NOT READY (503: db)');

        const gone = readyState({ ok: false, status: 0, error: 'ECONNREFUSED' }, { nowMs: NOW });
        assert.strictEqual(readyLabel({ ...gone, error: 'ECONNREFUSED' }), 'NOT READY (ECONNREFUSED)');
    }),

    test('a plain 2xx stays ready; odd names, times and text from the body are never repeated', () => {
        assert.strictEqual(readyState({ ok: true, status: 200, body: 'OK' }, { nowMs: NOW }).state, 'ready');
        assert.strictEqual(readyState({ ok: true, status: 204, body: '' }, { nowMs: NOW }).state, 'ready');
        const odd = readyState(ok({ status: 'degraded', checked_at: ago(1), degraded: ['media', '<script>', 'x y', 7], error: 'postgres://u:p@db', checks: { db: check(ago(1)), media: check(ago(1), false, 'fail') } }), { nowMs: NOW });
        assert.deepStrictEqual(odd, { state: 'degraded', checkedAt: ago(1), failed: [], degraded: ['media'], unconfirmed: [], skipped: [], stale: [], unverified: [], synthetic: [], answeredAs: null });
        const badCheck = readyState(ok({ status: 'ready', checked_at: ago(1), checks: { db: check(ago(1)), 'Bad Name': check(ago(99999)) } }), { nowMs: NOW });
        assert.deepStrictEqual([badCheck.state, badCheck.unverified, readyLabel(badCheck)], ['unverified', ['checks'], 'UNVERIFIED(checks)']);
    }),

    test('component-evidence: a fresh answer names a degraded check only with its own fresh evidence that agrees with the list', async () => {
        const base = { ready: true, status: 'degraded', checked_at: ago(1), failed: [], degraded: ['media'], skipped: [] };
        const st = (checks, over = {}) => { const r = readyState(ok({ ...base, checks, ...over }), { nowMs: NOW }); return [r.state, r.degraded, readyLabel(r)]; };
        const db = check(ago(1));
        // Current evidence: named.
        assert.deepStrictEqual(st({ db, media: check(ago(1), false, 'fail') }), ['degraded', ['media'], 'degraded(media)']);
        assert.deepStrictEqual(st({ db, cache: check(ago(1), true, 'skipped') }, { degraded: ['cache'], skipped: ['cache'] }), ['degraded', ['cache'], 'degraded(cache)']);
        // Stale, missing or contradictory evidence for the optional check: still degraded, nothing named.
        const none = ['degraded', [], 'degraded(unverified)'];
        assert.deepStrictEqual(st({ db, media: check(ago(STALE_SECONDS + 5), false, 'fail') }), none, 'stale');
        assert.deepStrictEqual(st({ db, media: check(new Date(NOW + (SKEW_SECONDS + 5) * 1000).toISOString(), false, 'fail') }), none, 'ahead of the clock');
        assert.deepStrictEqual(st({ db, media: { status: 'fail', required: false } }), none, 'no time');
        assert.deepStrictEqual(st({ db, media: check('yesterday', false, 'fail') }), none, 'no usable time');
        assert.deepStrictEqual(st({ db }), none, 'no entry');
        assert.deepStrictEqual(st({ db, media: check(ago(1), false) }), none, 'listed, but its check passed');
        assert.deepStrictEqual(st({ db, media: check(ago(1), false, 'skipped') }), none, 'listed, but its optional check was skipped');
        assert.deepStrictEqual(st({ db, media: check(ago(1), false, 'fail') }, { status: 'ready', degraded: [] }), none, 'its check failed, but the list leaves it out');
        assert.deepStrictEqual(st({ db, media: { required: false, checked_at: ago(1) } }), none, 'listed and fresh, but its check states no status');
        assert.deepStrictEqual(st({ db, media: check(ago(1), false, 'fail') }, { degraded: undefined }), none, 'its check failed, but the body has no degraded list');
        assert.deepStrictEqual(st({ db, cache: { status: 'skipped', checked_at: ago(1) } }, { degraded: ['cache'], skipped: ['cache'] }), none, 'listed and skipped, but not stated required');
        // One check's evidence is current, another's is not: the first is named, and the second is not dropped but
        // shown as unverified, as when it is the only one.
        const mixed = readyState(ok({ ...base, degraded: ['cache', 'media'], checks: { db, media: check(ago(1), false, 'fail'), cache: check(ago(STALE_SECONDS + 5), false, 'fail') } }), { nowMs: NOW });
        assert.deepStrictEqual([mixed.state, mixed.degraded, mixed.unconfirmed, readyLabel(mixed)], ['degraded', ['media'], ['cache'], 'degraded(media,unverified)'], 'one current, one stale');
        assert.deepStrictEqual(readyState(ok({ ...base, checks: { db, media: check(ago(1), false, 'fail') } }), { nowMs: NOW }).unconfirmed, [], 'all current: nothing unconfirmed');

        // ovhost status shows the same, read at the time the answer completed.
        const host = scenario();
        const now = host.exec.now();
        const at = (s) => new Date(now - s * 1000).toISOString();
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ...base, service: 'live', checked_at: at(1), checks: { db: check(at(1)), media: check(at(STALE_SECONDS * 2), false, 'fail') } } }));
        const r = await host.cli('status', 'live');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /^live +[0-9a-f]{12} degraded\(unverified\) /m);
        assert.doesNotMatch(r.out, /degraded\(media\)/, 'stale evidence is not today\'s degraded media');
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ...base, service: 'live', checked_at: at(1), degraded: ['cache', 'media'], checks: { db: check(at(1)), media: check(at(1), false, 'fail'), cache: check(at(STALE_SECONDS * 2), false, 'fail') } } }));
        const mixedStatus = await host.cli('status', 'live');
        assert.match(mixedStatus.out, /^live +[0-9a-f]{12} degraded\(media,unverified\) /m, 'a stale cache beside a current media is not dropped');
    }),
    test('ovhost status names one service degraded and one stale without marking any other service', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = (s) => new Date(now - s * 1000).toISOString();
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ready: true, service: 'live', status: 'degraded', checked_at: at(1), failed: [], degraded: ['media'], skipped: [], checks: { db: check(at(1)), media: { ...check(at(1), false, 'fail'), error: 'secret-ish detail' } } } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: { ready: true, service: 'events', status: 'ready', checked_at: at(1), failed: [], degraded: [], skipped: [], checks: { db: check(at(STALE_SECONDS * 2)) } } }));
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
        // A structured answer with no usable time is unverified evidence: never ready, never repeated.
        const r = readyState(ok({ status: 'ready', checked_at: forged, checks: { db: check(ago(1)) } }), { nowMs: NOW });
        assert.deepStrictEqual([r.state, r.checkedAt, r.unverified, readyLabel(r)], ['unverified', null, ['checked_at'], 'UNVERIFIED(checked_at)']);
        // A real ISO time with an offset is rewritten as UTC, in the result and in the label.
        const offset = readyState(ok({ status: 'ready', checked_at: '2026-12-21T13:30:00+02:00', checks: { db: check(ago(1)) } }), { nowMs: NOW });
        assert.deepStrictEqual([offset.state, offset.checkedAt], ['stale', '2026-12-21T11:30:00.000Z']);
        assert.strictEqual(readyLabel(offset), 'STALE(since 2026-12-21T11:30:00.000Z)');
        // A required check's own time is read the same strict way: without one the check proves nothing.
        const oddCheck = readyState(ok({ status: 'ready', checked_at: ago(1), checks: { db: check(forged) } }), { nowMs: NOW });
        assert.deepStrictEqual([oddCheck.state, oddCheck.stale, oddCheck.unverified], ['unverified', [], ['db']]);

        const host = scenario();
        const now = host.exec.now();
        const iso = (s) => new Date(now - s * 1000).toISOString();
        const old = new Date(now - 3600e3);
        const withOffset = `${new Date(old.getTime() + 2 * 3600e3).toISOString().slice(0, 19)}+02:00`;
        const forgedHere = `${old.toUTCString()} (\nforged 000000000000 ready\n)`;
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ready: true, service: 'live', status: 'ready', checked_at: withOffset, failed: [], degraded: [], skipped: [], checks: { db: check(iso(1)) } } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: { ready: true, service: 'events', status: 'ready', checked_at: forgedHere, failed: [], degraded: [], skipped: [], checks: { db: check(iso(1)) } } }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.doesNotMatch(text.out, /forged/, 'no text from checked_at in the table');
        // One row per service, each followed by its indented revisions line (code, process, descriptor, pins).
        for (const line of text.out.split('\n').filter(Boolean)) assert.match(line, /^(?:(live|media|tools|sites|events) | {11}code )/, `one row per service: ${JSON.stringify(line)}`);
        assert.match(text.out, new RegExp(`^live +[0-9a-f]{12} STALE\\(since ${old.toISOString().replace(/\./g, '\\.')}\\) `, 'm'));
        assert.match(text.out, /^events +[0-9a-f]{12} UNVERIFIED\(checked_at\) /m);

        const rows = JSON.parse((await host.cli('status', 'live', 'events', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.strictEqual(by.live.checkedAt, old.toISOString());
        assert.deepStrictEqual([by.events.checkedAt, by.events.ok], [null, false]);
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
        const ahead = (s) => readyState(ok({ status: 'ready', checked_at: new Date(NOW + s * 1000).toISOString(), checks: { db: check(ago(1)) } }), { nowMs: NOW }).state;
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
    test('point 1: a structured answer is bound to the service asked; another service never supplies its readiness or failures', () => {
        const chatHealthy = { ok: true, status: 200, body: JSON.stringify({ ready: true, service: 'chat', status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) } }) };
        const asLive = rawReadyState(chatHealthy, { nowMs: NOW, service: 'live' });
        assert.deepStrictEqual(asLive, { state: 'wrong_service', checkedAt: null, failed: [], degraded: [], unconfirmed: [], skipped: [], stale: [], unverified: [], synthetic: [], answeredAs: 'chat' });
        assert.strictEqual(readyLabel(asLive), 'NOT READY (answered as chat)');
        // The same answer is the asking service's own when the ids match.
        assert.strictEqual(rawReadyState(chatHealthy, { nowMs: NOW, service: 'chat' }).state, 'ready');

        // Another service's failed checks are not this service's, on a 503 either.
        const chatDown = { ok: false, status: 503, body: JSON.stringify({ ready: false, service: 'chat', status: 'not_ready', checked_at: ago(1), failed: ['db'], degraded: ['media'] }) };
        const down = rawReadyState(chatDown, { nowMs: NOW, service: 'live' });
        assert.deepStrictEqual([down.state, down.failed, down.degraded, readyLabel(down)], ['wrong_service', [], [], 'NOT READY (answered as chat)']);

        // An id that is not a plain name is never repeated.
        const odd = rawReadyState({ ok: true, status: 200, body: JSON.stringify({ service: '\u001b[2Jlive', checked_at: ago(1), checks: { db: check(ago(1)) } }) }, { nowMs: NOW, service: 'live' });
        assert.deepStrictEqual([odd.state, odd.answeredAs, readyLabel(odd)], ['wrong_service', null, 'NOT READY (answered as another service)']);

        // A structured answer that names no service cannot be bound: unverified on a 2xx, and no names on a 503.
        const anon = rawReadyState({ ok: true, status: 200, body: JSON.stringify({ ready: true, status: 'degraded', checked_at: ago(1), degraded: ['media'], checks: { db: check(ago(1)) } }) }, { nowMs: NOW, service: 'live' });
        assert.deepStrictEqual([anon.state, anon.unverified, anon.degraded, anon.checkedAt, readyLabel(anon)], ['unverified', ['service'], [], null, 'UNVERIFIED(service)']);
        const anonDown = rawReadyState({ ok: false, status: 503, body: JSON.stringify({ status: 'not_ready', checked_at: ago(1), failed: ['db'] }) }, { nowMs: NOW, service: 'live' });
        assert.deepStrictEqual([anonDown.state, anonDown.failed, readyLabel({ ...anonDown, status: 503 })], ['not_ready', [], 'NOT READY (503)']);
    }),

    test('point 1: ovhost status shows another service\'s answer as NOT READY in the table and ok:false in --json', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = (s) => new Date(now - s * 1000).toISOString();
        const body = (service) => ({ ready: true, service, status: 'ready', checked_at: at(1), failed: [], degraded: [], skipped: [], checks: { db: check(at(1)) } });
        // Live's port answers as Events (a mixed-up port or proxy); Events answers for itself.
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ...body('events'), degraded: ['media'] } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: body('events') }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, /^live +[0-9a-f]{12} NOT READY \(answered as events\) /m);
        assert.match(text.out, /^events +[0-9a-f]{12} ready /m);
        assert.doesNotMatch(text.out, /degraded\(media\)/, 'Events\' checks are not shown as Live\'s');

        const rows = JSON.parse((await host.cli('status', 'live', 'events', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.deepStrictEqual([by.live.ok, by.live.state, by.live.answeredAs, by.live.checkedAt, by.live.degraded], [false, 'wrong_service', 'events', null, []]);
        assert.deepStrictEqual([by.events.ok, by.events.state], [true, 'ready']);

        // A service that calls itself something else is bound through the inventory's ready.service.
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: body('live-web') }));
        const ctx = host.ctx();
        assert.strictEqual((await status(ctx, ['live']))[0].ready.state, 'wrong_service');
        ctx.inv.services.live.ready.service = 'live-web';
        const [bound] = await status(ctx, ['live']);
        assert.deepStrictEqual([bound.ready.ok, bound.ready.state], [true, 'ready']);
        const base = { repo: '/opt/x', owner: 'ubuntu', ready: { url: 'http://127.0.0.1:1/api/ready' } };
        assert.strictEqual(normalise({ services: { x: { ...base, ready: { ...base.ready, service: 'x-web' } } } }).services.x.ready.service, 'x-web');
        assert.throws(() => normalise({ services: { x: { ...base, ready: { ...base.ready, service: 'Bad Id\n' } } } }), /ready\.service/);
    }),

    test('review: one identity rule for ovhost status and ready-health.sh: the id, the ready.service alias, never an invalid alias', () => {
        assert.strictEqual(readyIdentity('gallery', { url: 'http://127.0.0.1:1/' }), 'gallery');
        assert.strictEqual(readyIdentity('gallery', { url: 'http://127.0.0.1:1/', service: 'openvibe-gallery' }), 'openvibe-gallery');
        const base = { repo: '/opt/x', owner: 'ubuntu', ready: { url: 'http://127.0.0.1:1/api/ready' } };
        // What the inventory refuses as ready.service, the raw reader (ready-health.sh) trusts no body for.
        for (const bad of ['', 'Bad Id\n', 'Gallery', 7, true, {}]) {
            assert.strictEqual(readyIdentity('gallery', { service: bad }), null, JSON.stringify(bad));
            assert.throws(() => normalise({ services: { x: { ...base, ready: { ...base.ready, service: bad } } } }), /ready\.service/, JSON.stringify(bad));
        }
        const status = fs.readFileSync(path.join(__dirname, '..', 'lib', 'commands', 'status.js'), 'utf8');
        assert.match(status, /service: readyIdentity\(svc\.id, svc\.ready\)/, 'ovhost status binds through the same rule');
        assert.match(fs.readFileSync(path.join(__dirname, '..', 'deploy', 'scripts', 'ready-health.sh'), 'utf8'), /readyIdentity\(id, svc\.ready\)/);
    }),
    test('point 2: a 2xx that says it is not ready, or whose structured evidence cannot be checked, is never ready', () => {
        const label = (r) => readyLabel({ ...r, status: 200 });
        // The body contradicts the status code: not ready, with the failed required checks it names or shows.
        const saysNo = readyState(ok({ ready: false, status: 'not_ready', checked_at: ago(1), failed: ['db'], checks: { db: check(ago(1), true, 'fail') } }), { nowMs: NOW });
        assert.deepStrictEqual([saysNo.state, saysNo.failed, label(saysNo)], ['not_ready', ['db'], 'NOT READY (200: db)']);
        const failedCheck = readyState(ok({ ready: true, status: 'ready', checked_at: ago(1), failed: [], degraded: [], checks: { db: check(ago(1), true, 'fail'), cache: check(ago(1)) } }), { nowMs: NOW });
        assert.deepStrictEqual([failedCheck.state, failedCheck.failed], ['not_ready', ['db']]);
        const listed = readyState(ok({ ready: true, status: 'ready', checked_at: ago(1), failed: ['db'], checks: { db: check(ago(1)) } }), { nowMs: NOW });
        assert.deepStrictEqual([listed.state, listed.failed], ['not_ready', ['db']]);
        assert.strictEqual(readyState({ ok: true, status: 200, body: '{"ready":false}' }, { nowMs: NOW }).state, 'not_ready');
        assert.strictEqual(readyState({ ok: true, status: 200, body: '{"status":"not_ready"}' }, { nowMs: NOW }).state, 'not_ready');
        // A failed optional check the body did not list is still degraded, not green; the contradiction names no check.
        const optional = readyState(ok({ status: 'ready', checked_at: ago(1), degraded: [], checks: { db: check(ago(1)), media: check(ago(1), false, 'fail') } }), { nowMs: NOW });
        assert.deepStrictEqual([optional.state, optional.degraded, readyLabel(optional)], ['degraded', [], 'degraded(unverified)']);

        // Structured evidence without a usable body or time.
        const un = (probe) => { const r = readyState(probe, { nowMs: NOW }); return [r.state, r.unverified]; };
        const full = JSON.stringify({ ready: true, service: 'live', status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) } });
        assert.deepStrictEqual(un({ ok: true, status: 200, body: full.slice(0, 60) }), ['unverified', ['body']], 'a cut-off body');
        assert.deepStrictEqual(un({ ok: true, status: 200, body: '[{"ready":true}]' }), ['unverified', ['body']]);
        assert.deepStrictEqual(un(ok({ status: 'ready', checks: { db: check(ago(1)) } })), ['unverified', ['checked_at']]);
        assert.deepStrictEqual(un(ok({ status: 'ready', checked_at: ago(1), checks: 'all good' })), ['unverified', ['checks']]);
        assert.deepStrictEqual(un(ok({ status: 'ready', checked_at: ago(1), checks: { db: { status: 'ok', required: true } } })), ['unverified', ['db']]);
        assert.strictEqual(label(readyState(ok({ status: 'ready', checked_at: ago(1), checks: { db: { status: 'ok' } } }), { nowMs: NOW })), 'UNVERIFIED(db)');
        // An optional check without a time proves nothing either way and does not hold a passing service back.
        assert.strictEqual(readyState(ok({ status: 'ready', checked_at: ago(1), checks: { db: check(ago(1)), feed: { status: 'ok', required: false } } }), { nowMs: NOW }).state, 'ready');

        // Plain 2xx answers and legacy liveness stay ready, as before (a bare readiness claim does not: round 4).
        for (const body of ['', 'OK', '{}', '{"ok":true}', '{"status":"ok"}']) {
            assert.strictEqual(readyState({ ok: true, status: 200, body }, { nowMs: NOW }).state, 'ready', body);
        }
    }),

    test('point 2: ovhost status shows a contradictory 200 as NOT READY and unverified evidence as UNVERIFIED, with ok:false', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = (s) => new Date(now - s * 1000).toISOString();
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ready: false, service: 'live', status: 'not_ready', checked_at: at(1), failed: ['db'], degraded: [], skipped: [], checks: { db: check(at(1), true, 'fail') } } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: { ready: true, service: 'events', status: 'ready', failed: [], degraded: [], skipped: [], checks: { db: check(at(1)) } } }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, /^live +[0-9a-f]{12} NOT READY \(200: db\) /m);
        assert.match(text.out, /^events +[0-9a-f]{12} UNVERIFIED\(checked_at\) /m);
        assert.match(text.out, /^media +[0-9a-f]{12} ready /m, 'a full answer of its own stays ready');

        const rows = JSON.parse((await host.cli('status', 'live', 'events', 'media', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.deepStrictEqual([by.live.ok, by.live.state, by.live.status, by.live.failed], [false, 'not_ready', 200, ['db']]);
        assert.deepStrictEqual([by.events.ok, by.events.state, by.events.unverified], [false, 'unverified', ['checked_at']]);
        assert.deepStrictEqual([by.media.ok, by.media.state], [true, 'ready']);
        assert.deepStrictEqual(host.restarts(), [], 'status never restarts anything');
    }),
    test('round 3 point 1: a known legacy liveness body is this service\'s, never another service\'s structured readiness', () => {
        // OpenVibe.Computer's /api/health (server/app.js), which host.example.json probes, word for word.
        const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'host.example.json'), 'utf8'));
        const computer = (example.services || example).computer;
        assert.ok(computer.ready.url.endsWith('/api/health'), 'the example still probes Computer\'s legacy /api/health');
        const asked = computer.ready.service || 'computer';
        const health = (body) => rawReadyState({ ok: true, status: 200, body: JSON.stringify(body) }, { nowMs: NOW, service: asked });
        const legacy = health({ status: 'ok', service: 'openvibe-computer', version: '0.9.0' });
        assert.deepStrictEqual(legacy, { state: 'ready', checkedAt: null, failed: [], degraded: [], unconfirmed: [], skipped: [], stale: [], unverified: [], synthetic: [], answeredAs: null });
        assert.strictEqual(readyLabel(legacy), 'ready');
        assert.strictEqual(health({ status: 'ok', service: 'computer' }).state, 'ready');
        assert.strictEqual(health({ status: 'degraded', service: 'openvibe-computer' }).state, 'wrong_service', 'a readiness status under a legacy name is not Computer\'s readiness');
        // A legacy body naming another service is that service's answer.
        const otherLegacy = health({ status: 'ok', service: 'openvibe-chat', version: '1.0.0' });
        assert.deepStrictEqual([otherLegacy.state, otherLegacy.answeredAs, readyLabel(otherLegacy)], ['wrong_service', 'openvibe-chat', 'NOT READY (answered as openvibe-chat)']);
        assert.strictEqual(health({ status: 'ok', service: { id: 'computer' } }).state, 'wrong_service');
        // Another service's structured readiness is never accepted, under its id or a legacy-looking name.
        for (const service of ['chat', 'openvibe-computer', 'openvibe-chat']) {
            const r = health({ ready: true, service, status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) } });
            assert.deepStrictEqual([r.state, r.checkedAt, r.degraded], ['wrong_service', null, []], service);
            assert.strictEqual(health({ ready: true, service }).state, 'wrong_service', `${service}: ready:true`);
            assert.strictEqual(health({ service, checks: { db: check(ago(1)) } }).state, 'wrong_service', `${service}: checks`);
        }
    }),

    test('round 3 point 1: ovhost status shows a legacy /api/health liveness body as ready, ok:true', async () => {
        const host = scenario();
        // Tools is probed at /api/health, as Computer is in host.example.json, and answers in Computer's legacy shape.
        host.http.set('http://127.0.0.1:4001/api/health', () => ({ status: 200, body: { status: 'ok', service: 'openvibe-tools', version: '1.4.0' } }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, /^tools +[0-9a-f]{12} ready /m);
        const [tools] = JSON.parse((await host.cli('status', 'tools', '--json')).out);
        assert.deepStrictEqual([tools.ready.ok, tools.ready.state, tools.ready.answeredAs], [true, 'ready', null]);
        // The same probe answering as another service is not Tools' answer.
        host.http.set('http://127.0.0.1:4001/api/health', () => ({ status: 200, body: { status: 'ok', service: 'openvibe-media' } }));
        const [other] = JSON.parse((await host.cli('status', 'tools', '--json')).out);
        assert.deepStrictEqual([other.ready.ok, other.ready.state, other.ready.answeredAs], [false, 'wrong_service', 'openvibe-media']);
    }),

    test('round 3 point 2: positive readiness with missing, mistyped or invalid check/time evidence is never ready', () => {
        const base = { ready: true, status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) } };
        const st = (over) => { const r = readyState(ok({ ...base, ...over }), { nowMs: NOW }); return [r.state, r.unverified, r.failed, r.degraded]; };
        assert.deepStrictEqual(st({}), ['ready', [], [], []], 'the valid answer itself is ready');
        // Mistyped top-level fields cannot be checked.
        assert.deepStrictEqual(st({ ready: 'false' }), ['unverified', ['ready'], [], []]);
        assert.deepStrictEqual(st({ ready: 1 }), ['unverified', ['ready'], [], []]);
        assert.deepStrictEqual(st({ status: 'ok' }), ['unverified', ['status'], [], []]);
        assert.deepStrictEqual(st({ status: 'fail' }), ['unverified', ['status'], [], []]);
        assert.deepStrictEqual(st({ status: 7 }), ['unverified', ['status'], [], []]);
        assert.deepStrictEqual(st({ failed: 'db' }), ['unverified', ['failed'], [], []]);
        assert.deepStrictEqual(st({ degraded: 'media' }), ['unverified', ['degraded'], [], []]);
        assert.deepStrictEqual(st({ skipped: { media: true } }), ['unverified', ['skipped'], [], []]);
        // A `failed` entry whose name cannot be shown still says something failed; a `degraded` one keeps it from green.
        assert.deepStrictEqual(st({ failed: ['Bad Name'] }), ['not_ready', [], [], []]);
        assert.deepStrictEqual(st({ failed: [7] }), ['not_ready', [], [], []]);
        assert.strictEqual(readyLabel({ ...readyState(ok({ ...base, failed: ['x y'] }), { nowMs: NOW }), status: 200 }), 'NOT READY (200)');
        assert.deepStrictEqual(st({ degraded: [7] }), ['degraded', [], [], []]);
        // A check's `required` must be a boolean.
        assert.deepStrictEqual(st({ checks: { db: { ...check(ago(1)), required: 'true' } } }), ['unverified', ['checks'], [], []]);
        assert.deepStrictEqual(st({ checks: { db: check(ago(1)), feed: { ...check(ago(1), false), required: 'false' } } }), ['unverified', ['checks'], [], []]);
        // Only a check with its own usable, fresh time really passed: optional checks without one prove nothing.
        assert.deepStrictEqual(st({ checks: { feed: { status: 'ok', required: false } } }), ['degraded', [], [], []]);
        assert.deepStrictEqual(st({ checks: { feed: { status: 'ok', required: false, checked_at: Date.now() } } }), ['degraded', [], [], []]);
        assert.deepStrictEqual(st({ checks: { feed: { status: 'ok', required: false, checked_at: 'yesterday' } } }), ['degraded', [], [], []]);
        assert.deepStrictEqual(st({ checks: { feed: check(ago(STALE_SECONDS + 5), false) } }), ['degraded', [], [], []]);
        assert.strictEqual(readyLabel(readyState(ok({ ...base, checks: { feed: { status: 'ok', required: false } } }), { nowMs: NOW })), 'degraded(unverified)');
        // Ordinary legacy 2xx answers stay ready.
        for (const body of ['', 'OK', '{}', '{"ok":true}', '{"status":"ok","service":"live","version":"1.0.0"}', '{"status":"ok","service":"openvibe-live"}']) {
            assert.strictEqual(readyState({ ok: true, status: 200, body }, { nowMs: NOW }).state, 'ready', body);
        }
    }),

    test('round 3 point 2: ovhost status never shows mistyped or unproven evidence as ready', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = (s) => new Date(now - s * 1000).toISOString();
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { ready: true, service: 'live', status: 'ready', checked_at: at(1), failed: 'db', degraded: [], skipped: [], checks: { db: check(at(1)) } } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: { ready: true, service: 'events', status: 'ready', checked_at: at(1), failed: [], degraded: [], skipped: [], checks: { feed: { status: 'ok', required: false } } } }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, /^live +[0-9a-f]{12} UNVERIFIED\(failed\) /m);
        assert.match(text.out, /^events +[0-9a-f]{12} degraded\(unverified\) /m);
        const rows = JSON.parse((await host.cli('status', 'live', 'events', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.deepStrictEqual([by.live.ok, by.live.state, by.live.unverified], [false, 'unverified', ['failed']]);
        assert.strictEqual(by.events.state, 'degraded');
    }),

    test('round 4 point 1: a bare or mistyped positive readiness claim needs identity, checks and time; legacy liveness and plain 2xx stay ready', () => {
        const r = (body) => readyState({ ok: true, status: 200, body: typeof body === 'string' ? body : JSON.stringify(body) }, { nowMs: NOW });
        const st = (body) => { const x = r(body); return [x.state, x.unverified]; };
        // A claim that names no service cannot be bound to the one asked, whatever else it says.
        const bare = [
            { ready: true }, { status: 'ready' }, { status: 'ready', realtime_connections: 3 }, { ready: true, status: 'ready', mode: 'drill' },
            { ready: 'true' }, { ready: 1 }, { status: 'Ready' }, { status: 'READY' }, { status: 'OK' }, { status: 'healthy' }, { status: 'up' },
            { status: true }, { status: 'ok', ready: true }, { Ready: true }, { STATUS: 'ready' }, { Status: 'ok', Service: 'live' },
            { checkedAt: ago(1), Checks: { db: check(ago(1)) } }, { 'checked-at': ago(1) },
        ];
        for (const body of bare) assert.deepStrictEqual(st(body), ['unverified', ['service']], JSON.stringify(body));
        assert.strictEqual(readyLabel(r({ ready: true })), 'UNVERIFIED(service)');
        // Its own id is not enough: the checks and the time are required too.
        assert.deepStrictEqual(st({ service: 'live', ready: true }), ['unverified', ['checked_at', 'checks']]);
        assert.deepStrictEqual(st({ service: 'live', status: 'ready' }), ['unverified', ['checked_at', 'checks']]);
        assert.deepStrictEqual(st({ service: 'live', status: 'Ready' }), ['unverified', ['checked_at', 'status', 'checks']]);
        assert.deepStrictEqual(st({ service: 'live', ready: true, status: 'ready', checked_at: ago(1) }), ['unverified', ['checks']]);
        assert.deepStrictEqual(st({ service: 'live', ready: true, status: 'ready', checks: { db: check(ago(1)) } }), ['unverified', ['checked_at']]);
        assert.deepStrictEqual(st({ service: 'live', ready: true, status: 'ready', checkedAt: ago(1), checks: { db: check(ago(1)) } }), ['unverified', ['checked_at']]);
        assert.strictEqual(readyLabel(r({ service: 'live', status: 'ready' })), 'UNVERIFIED(checked_at,checks)');
        // A claim under a legacy-looking name is another service's answer, not legacy liveness.
        assert.deepStrictEqual([r({ status: 'Ready', service: 'openvibe-live' }).state, r({ ready: true, service: 'openvibe-live', status: 'ok' }).state], ['wrong_service', 'wrong_service']);
        // The complete answer is ready; a body that says it is not ready is still not ready.
        assert.strictEqual(r({ ready: true, service: 'live', status: 'ready', checked_at: ago(1), checks: { db: check(ago(1)) } }).state, 'ready');
        for (const body of ['{"ready":false}', '{"status":"not_ready"}', '{"ready":false,"status":"Ready"}']) assert.strictEqual(r(body).state, 'not_ready', body);
        // Plain 2xx answers and legacy liveness (Computer's /api/health shape, under this service's names) stay ready.
        const plain = ['', 'OK', 'ready', '{}', '{"ok":true}', '{"status":"ok"}', '{"status":"ok","version":"1.0.0"}', '{"service":"live"}',
            '{"status":"ok","service":"live","version":"1.0.0"}', '{"status":"ok","service":"openvibe-live","version":"1.0.0","release":"dev"}'];
        for (const body of plain) assert.deepStrictEqual(st(body), ['ready', []], body);
    }),

    test('round 4 point 1: ovhost status shows a bare readiness claim as UNVERIFIED with ok:false, and legacy liveness as ready', async () => {
        const host = scenario();
        // Live answers the old bare body; Events names itself but gives no checks or time; Tools answers Computer's legacy shape.
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { status: 'ready', realtime_connections: 0 } }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: { ready: true, service: 'events' } }));
        host.http.set('http://127.0.0.1:4001/api/health', () => ({ status: 200, body: { status: 'ok', service: 'openvibe-tools', version: '1.4.0' } }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, /^live +[0-9a-f]{12} UNVERIFIED\(service\) /m);
        assert.match(text.out, /^events +[0-9a-f]{12} UNVERIFIED\(checked_at,checks\) /m);
        assert.match(text.out, /^tools +[0-9a-f]{12} ready /m);
        assert.match(text.out, /^media +[0-9a-f]{12} ready /m);
        const rows = JSON.parse((await host.cli('status', 'live', 'events', 'tools', 'media', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.deepStrictEqual([by.live.ok, by.live.state, by.live.unverified], [false, 'unverified', ['service']]);
        assert.deepStrictEqual([by.events.ok, by.events.state, by.events.unverified], [false, 'unverified', ['checked_at', 'checks']]);
        assert.deepStrictEqual([by.tools.ok, by.tools.state], [true, 'ready']);
        assert.deepStrictEqual([by.media.ok, by.media.state], [true, 'ready']);
        assert.deepStrictEqual(host.restarts(), [], 'status never restarts anything');
    }),

    test('round 4 point 2: a time that is no real calendar date is no time, for the answer, required and optional checks', () => {
        const now = Date.parse('2026-03-03T12:00:00.000Z');
        const good = '2026-03-03T11:59:59Z';
        const feb31 = '2026-02-31T11:59:59Z';
        assert.strictEqual(Date.parse(feb31), now - 1000, 'Date.parse rolls 31 February into a fresh time');
        const st = (body, nowMs = now) => { const x = readyState(ok(body), { nowMs }); return [x.state, x.checkedAt, x.unverified]; };
        const base = { ready: true, status: 'ready', checked_at: good, failed: [], degraded: [], skipped: [], checks: { db: check(good) } };
        assert.deepStrictEqual(st(base), ['ready', '2026-03-03T11:59:59.000Z', []], 'the valid answer itself is ready');
        // The answer's own time, a required check's time, and the only passing optional check's time.
        assert.deepStrictEqual(st({ ...base, checked_at: feb31 }), ['unverified', null, ['checked_at']]);
        assert.deepStrictEqual(st({ ...base, checks: { db: check(feb31) } }), ['unverified', '2026-03-03T11:59:59.000Z', ['db']]);
        assert.deepStrictEqual(st({ ...base, checks: { feed: check(feb31, false) } }), ['degraded', '2026-03-03T11:59:59.000Z', []]);
        assert.deepStrictEqual(st({ ...base, checks: { feed: check(good, false) } }), ['ready', '2026-03-03T11:59:59.000Z', []], 'the same optional check with a real time passes');
        // Every impossible part, each of which Date.parse would otherwise read as a time near `at`.
        const impossible = [
            ['2026-04-31T11:59:59Z', '2026-05-01T12:00:00Z'],
            ['2026-06-31T11:59:59.000Z', '2026-07-01T12:00:00Z'],
            ['2025-02-29T11:59:59Z', '2025-03-01T12:00:00Z'],
            ['2100-02-29T11:59:59Z', '2100-03-01T12:00:00Z'],
            ['2026-03-02T24:00:00Z', '2026-03-03T00:00:01Z'],
            ['2026-03-03T11:59:59+24:00', '2026-03-02T12:00:00Z'],
            ['2026-13-01T00:00:00Z', '2027-01-01T00:00:01Z'],
            ['2026-03-00T12:00:00Z', '2026-02-28T12:00:01Z'],
        ];
        for (const [t, at] of impossible) {
            const nowMs = Date.parse(at);
            assert.deepStrictEqual(st({ ...base, checked_at: t }, nowMs), ['unverified', null, ['checked_at']], t);
            assert.deepStrictEqual(st({ ...base, checked_at: at, checks: { db: check(t) } }, nowMs)[2], ['db'], t);
            assert.strictEqual(st({ ...base, checked_at: at, checks: { feed: check(t, false) } }, nowMs)[0], 'degraded', t);
        }
        // Real dates stay real: leap days, month ends, the last second of a day, offsets.
        for (const [t, at] of [['2024-02-29T11:59:59Z', '2024-02-29T12:00:00Z'], ['2000-02-29T23:59:59.999Z', '2000-03-01T00:00:00Z'], ['2026-04-30T23:59:59Z', '2026-05-01T00:00:00Z'], ['2026-03-03T13:59:59+02:00', '2026-03-03T12:00:00Z'], ['2026-03-03T06:29:59-05:30', '2026-03-03T12:00:00Z']]) {
            assert.deepStrictEqual(st({ ...base, checked_at: t, checks: { db: check(t) } }, Date.parse(at)), ['ready', new Date(Date.parse(t)).toISOString(), []], t);
        }
    }),

    test('round 4 point 2: ovhost status never shows an impossible date as fresh evidence', async () => {
        const host = scenario();
        host.advance(Date.parse('2026-03-03T12:00:00.000Z') - host.exec.now());
        const good = '2026-03-03T11:59:59Z';
        const feb31 = '2026-02-31T11:59:59Z';
        const body = (service, over) => ({ ready: true, service, status: 'ready', checked_at: good, failed: [], degraded: [], skipped: [], checks: { db: check(good) }, ...over });
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: body('live', { checked_at: feb31 }) }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: body('events', { checks: { feed: check(feb31, false) } }) }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, /^live +[0-9a-f]{12} UNVERIFIED\(checked_at\) /m);
        assert.match(text.out, /^events +[0-9a-f]{12} degraded\(unverified\) /m);
        assert.match(text.out, /^media +[0-9a-f]{12} ready /m);
        assert.doesNotMatch(text.out, /2026-03-03T11:59:59/, 'the rolled-over time is never shown');
        const rows = JSON.parse((await host.cli('status', 'live', 'events', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.deepStrictEqual([by.live.ok, by.live.state, by.live.checkedAt, by.live.unverified], [false, 'unverified', null, ['checked_at']]);
        assert.deepStrictEqual([by.events.state, by.events.checkedAt], ['degraded', '2026-03-03T11:59:59.000Z']);
    }),
    test('a synthetic (demo/QA) check is listed apart and never counts toward ready, degraded or not ready', () => {
        const demo = (at, status = 'ok', required = false) => ({ ...check(at, required, status), synthetic: true });
        const st = (body, probe = ok) => readyState(probe({ ready: true, status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], ...body }), { nowMs: NOW });
        // The shared library's answer when an optional demo check fails: status degraded, degraded: [demo_seed].
        const failing = st({ status: 'degraded', degraded: ['demo_seed'], checks: { db: check(ago(1)), demo_seed: demo(ago(2), 'fail') } });
        assert.deepStrictEqual([failing.state, failing.degraded, failing.failed], ['ready', [], []], 'a failing demo check does not degrade');
        assert.deepStrictEqual(failing.synthetic, [{ name: 'demo_seed', status: 'fail', checkedAt: ago(2) }]);
        assert.strictEqual(readyLabel(failing), 'ready');
        assert.strictEqual(syntheticLine(failing), `demo/QA, not counted: demo_seed fail at ${ago(2)}`);
        // Never toward ready: a passing demo check is not the check that passed.
        const onlyDemo = st({ checks: { routing_proof: demo(ago(1)) } });
        assert.deepStrictEqual([onlyDemo.state, readyLabel(onlyDemo)], ['degraded', 'degraded(unverified)']);
        const withRealSkip = st({ status: 'degraded', degraded: ['db'], skipped: ['db', 'routing_proof'], checks: { db: check(ago(1), true, 'skipped'), routing_proof: demo(ago(1)) } });
        assert.deepStrictEqual([withRealSkip.state, withRealSkip.degraded, withRealSkip.skipped], ['degraded', ['db'], ['db']]);
        // Never toward not ready, stale or unverified on a 2xx: a required demo check that failed, has no time, or is old.
        const reqFail = st({ ready: false, status: 'not_ready', failed: ['demo_seed'], checks: { db: check(ago(1)), demo_seed: demo(ago(1), 'fail', true) } });
        assert.strictEqual(reqFail.state, 'not_ready', 'a 2xx that itself says not ready stays not ready');
        const reqFailListed = st({ failed: ['demo_seed'], checks: { db: check(ago(1)), demo_seed: demo(ago(1), 'fail', true) } });
        assert.deepStrictEqual([reqFailListed.state, reqFailListed.failed], ['ready', []]);
        const noTime = st({ checks: { db: check(ago(1)), demo_seed: demo(undefined, 'ok', true) } });
        assert.deepStrictEqual([noTime.state, noTime.unverified, noTime.synthetic[0].checkedAt], ['ready', [], null]);
        assert.strictEqual(syntheticLine(noTime), 'demo/QA, not counted: demo_seed ok (no time)');
        const old = st({ checks: { db: check(ago(1)), demo_seed: demo(ago(STALE_SECONDS + 5), 'ok', true) } });
        assert.deepStrictEqual([old.state, old.stale], ['ready', []]);
        // A real degraded check still degrades, named alone.
        const both = st({ status: 'degraded', degraded: ['media', 'demo_seed'], checks: { db: check(ago(1)), media: check(ago(1), false, 'fail'), demo_seed: demo(ago(1), 'fail') } });
        assert.deepStrictEqual([both.state, readyLabel(both)], ['degraded', 'degraded(media)']);
        // A degraded status with no named reason stays degraded; an unnamed `degraded` entry too.
        assert.strictEqual(st({ status: 'degraded', checks: { db: check(ago(1)), demo_seed: demo(ago(1), 'fail') } }).state, 'degraded');
        assert.strictEqual(st({ status: 'degraded', degraded: ['demo_seed', 7], checks: { db: check(ago(1)), demo_seed: demo(ago(1), 'fail') } }).state, 'degraded');
        // The service's own 503 stays not ready (deploys read the same status); the demo name is not shown as the failure.
        const down = st({ ready: false, status: 'not_ready', failed: ['demo_seed'], checks: { db: check(ago(1)), demo_seed: demo(ago(1), 'fail', true) } },
            (body) => ({ ok: false, status: 503, body: JSON.stringify({ service: 'live', ...body }) }));
        assert.deepStrictEqual([down.state, down.failed, down.synthetic.map((c) => c.name), readyLabel({ ...down, status: 503 })], ['not_ready', [], ['demo_seed'], 'NOT READY (503)']);
        // A `synthetic` that is not a boolean is a malformed check; `synthetic: false` is an ordinary check.
        assert.deepStrictEqual([st({ checks: { db: check(ago(1)), demo_seed: { ...demo(ago(1)), synthetic: 'yes' } } }).state], ['unverified']);
        const plain = st({ status: 'degraded', degraded: ['feed'], checks: { db: check(ago(1)), feed: { ...check(ago(1), false, 'fail'), synthetic: false } } });
        assert.deepStrictEqual([plain.state, plain.synthetic, syntheticLine(plain)], ['degraded', [], null]);
        // Another service's demo checks are never this one's.
        const other = readyState({ ok: true, status: 200, body: JSON.stringify({ service: 'events', status: 'ready', checked_at: ago(1), checks: { demo_seed: demo(ago(1)) } }) }, { nowMs: NOW });
        assert.deepStrictEqual([other.state, other.synthetic], ['wrong_service', []]);
    }),

    test('ovhost status shows demo/QA checks on their own line and the service ready without them', async () => {
        const host = scenario();
        host.advance(NOW - host.exec.now());
        const body = (service, over) => ({ ready: true, service, status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) }, ...over });
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: body('live', { status: 'degraded', degraded: ['demo_seed'], checks: { db: check(ago(1)), demo_seed: { ...check(ago(3), false, 'fail'), synthetic: true } } }) }));
        host.http.set('http://127.0.0.1:4300/api/ready', () => ({ status: 200, body: body('events', { checks: { routing_proof: { ...check(ago(1)), synthetic: true } } }) }));
        const text = await host.cli('status');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, new RegExp(`^live +[0-9a-f]{12} ready .*\n {11}demo/QA, not counted: demo_seed fail at ${ago(3).replace(/\./g, '\\.')}$`, 'm'));
        assert.match(text.out, /^events +[0-9a-f]{12} degraded\(unverified\) .*\n {11}demo\/QA, not counted: routing_proof ok at /m);
        assert.doesNotMatch(text.out, /^media .*\n.*demo\/QA/m, 'a service without demo checks gets no demo line');
        const rows = JSON.parse((await host.cli('status', 'live', 'events', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.deepStrictEqual([by.live.ok, by.live.state, by.live.degraded, by.live.synthetic], [true, 'ready', [], [{ name: 'demo_seed', status: 'fail', checkedAt: ago(3) }]]);
        assert.deepStrictEqual([by.events.ok, by.events.state], [true, 'degraded']);
    }),

    test('the synthetic map openvibe-shared/ready writes (name -> result, never in checks) is shown, and never hides a real check', async () => {
        // The body openvibe-shared/ready answers with a failing demo check and one whose first run has not finished.
        const shared = (over = {}) => ({ ready: true, status: 'ready', checked_at: ago(1), failed: [], degraded: [], skipped: [], checks: { db: check(ago(1)) },
            synthetic: { demo_seed: { status: 'fail', required: false, synthetic: true, error: 'QA route answered 502', latency_ms: 1, checked_at: ago(2) },
                routing_proof: { status: 'pending', required: false, synthetic: true, pending: true, pending_since: ago(1) } }, ...over });
        const st = readyState(ok(shared()), { nowMs: NOW });
        assert.deepStrictEqual([st.state, st.failed, st.degraded], ['ready', [], []]);
        assert.deepStrictEqual(st.synthetic, [{ name: 'demo_seed', status: 'fail', checkedAt: ago(2) }, { name: 'routing_proof', status: 'pending', checkedAt: null }]);
        assert.strictEqual(syntheticLine(st), `demo/QA, not counted: demo_seed fail at ${ago(2)}; routing_proof pending (no time)`);
        // Its only passing check synthetic: not green. The error body's empty map: nothing to show.
        assert.strictEqual(readyState(ok(shared({ status: 'degraded', checks: {}, synthetic: { demo_seed: check(ago(1), false) } })), { nowMs: NOW }).state, 'degraded');
        assert.deepStrictEqual(readyState(ok(shared({ synthetic: {} })), { nowMs: NOW }).synthetic, []);
        // A map entry named like a real check never takes that check's failure away, on a 2xx or a 503.
        const clash = { ready: false, status: 'not_ready', failed: ['db'], checks: { db: check(ago(1), true, 'fail') }, synthetic: { db: { ...check(ago(1), false, 'fail'), synthetic: true } } };
        const down = readyState({ ok: false, status: 503, body: JSON.stringify({ service: 'live', ...shared(clash) }) }, { nowMs: NOW });
        assert.deepStrictEqual([down.state, down.failed, down.synthetic, readyLabel({ ...down, status: 503 })], ['not_ready', ['db'], [], 'NOT READY (503: db)']);
        const up = readyState(ok(shared({ status: 'degraded', degraded: ['feed'], checks: { db: check(ago(1)), feed: check(ago(1), false, 'fail') }, synthetic: { feed: { ...check(ago(1), false), synthetic: true } } })), { nowMs: NOW });
        assert.deepStrictEqual([up.state, up.unverified, up.degraded], ['unverified', ['synthetic'], ['feed']]);
        // A map that is not a map of named synthetic results is unverified, never read as "no demo checks".
        for (const bad of [['demo_seed'], 'demo_seed', { 'Bad Name': check(ago(1), false) }, { demo_seed: 'fail' }, { demo_seed: { ...check(ago(1), false), synthetic: false } }]) {
            const r = readyState(ok(shared({ synthetic: bad })), { nowMs: NOW });
            assert.deepStrictEqual([r.state, r.unverified], ['unverified', ['synthetic']], JSON.stringify(bad));
        }
        // ovhost status prints the line for such a body too.
        const host = scenario();
        host.advance(NOW - host.exec.now());
        host.http.set('http://127.0.0.1:3000/api/ready', () => ({ status: 200, body: { service: 'live', ...shared() } }));
        const text = await host.cli('status', 'live');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, new RegExp(`^live +[0-9a-f]{12} ready .*\n {11}demo/QA, not counted: demo_seed fail at ${ago(2).replace(/\./g, '\\.')}; routing_proof pending \\(no time\\)$`, 'm'));
    }),
]);
