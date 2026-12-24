'use strict';
/** Plan card 73 (ID-06): ovhost status shows each named component with its own state and time, scoped to its service. */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { readyComponents, MAX_COMPONENTS } = require('../lib/ready-components');
const { STALE_SECONDS } = require('../lib/ready-state');
const { status } = require('../lib/commands/status');

const LIVE = 'http://127.0.0.1:3000/api/ready';
const EVENTS = 'http://127.0.0.1:4300/api/ready';
const check = (at, required = true, st = 'ok') => ({ status: st, required, checked_at: at, latency_ms: 1 });
// The row's code/release/pins line (lib/cli.js revisionsLabel) is printed under every row; it is not a component.
const REVISIONS = /^ {11}code \S+.* · runtime .* · process .* · descriptor .* · pins /;
const notRevisions = (l) => !REVISIONS.test(l);

runTests([
    test('inert healthy, degraded, stale and unavailable components each show their own time, and only under their service', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = (s) => new Date(now - s * 1000).toISOString();
        // Live serves, degraded: one optional component down, one required component old. Nothing here is a real probe.
        host.http.set(LIVE, () => ({ status: 200, body: { ready: true, service: 'live', status: 'degraded', checked_at: at(1), failed: [], degraded: ['search'], skipped: ['mail'], checks: {
            db: check(at(2)),
            search: { ...check(at(30), false, 'fail'), error: 'postgres://u:secret@db' },
            cache: check(at(STALE_SECONDS + 60), false),
            mail: check(at(4), false, 'skipped'),
            feed: check('2026-02-31T00:00:00Z', false),
        } } }));
        // Events is down: one required component unavailable, its other component still healthy.
        host.http.set(EVENTS, () => ({ status: 503, body: { ready: false, service: 'events', status: 'not_ready', checked_at: at(1), failed: ['bus'], degraded: [], skipped: [], checks: { bus: check(at(5), true, 'fail'), db: check(at(6)) } } }));

        const r = await host.cli('status', '--checks');
        assert.strictEqual(r.code, 0, r.out);
        const block = (svc) => {
            const lines = r.out.split('\n');
            const i = lines.findIndex((l) => l.startsWith(`${svc} `));
            const out = [];
            assert.match(lines[i + 1], REVISIONS, `${svc}: the revisions line stays right under the row`);
            for (let j = i + 1; j < lines.length && lines[j].startsWith('  '); j++) if (notRevisions(lines[j])) out.push(lines[j].trim().replace(/ +/g, ' '));
            return out;
        };
        assert.deepStrictEqual(block('live'), [
            `cache stale ${at(STALE_SECONDS + 60)} optional`,
            `db healthy ${at(2)}`,
            'feed unverified no time optional',
            `mail skipped ${at(4)} optional`,
            `search degraded ${at(30)} optional`,
        ]);
        assert.deepStrictEqual(block('events'), [`bus unavailable ${at(5)}`, `db healthy ${at(6)}`]);
        // The service rows keep their own verdict: one bad component is that service's, never an outage elsewhere.
        assert.match(r.out, /^live +[0-9a-f]{12} degraded\(search\) /m);
        assert.match(r.out, /^events +[0-9a-f]{12} NOT READY \(503: bus\) /m);
        assert.match(r.out, /^media +[0-9a-f]{12} ready /m);
        assert.match(r.out, /^tools +[0-9a-f]{12} ready /m);
        assert.doesNotMatch(r.out, /secret/, 'error text never reaches status');

        // Without --checks no component line is printed: each row keeps only its own revisions line under it.
        const plain = await host.cli('status');
        for (const line of plain.out.split('\n').filter(Boolean).filter(notRevisions)) assert.doesNotMatch(line, /^ {2}/, `no component lines: ${line}`);
        assert.strictEqual(plain.out.split('\n').filter((l) => REVISIONS.test(l)).length, plain.out.split('\n').filter((l) => /^[a-z]+ +[0-9a-f]{12} /.test(l)).length, 'one revisions line per row');

        const rows = JSON.parse((await host.cli('status', 'live', 'events', '--json')).out);
        const by = Object.fromEntries(rows.map((row) => [row.service, row.ready]));
        assert.deepStrictEqual(by.live.components.find((c) => c.name === 'search'), { name: 'search', state: 'degraded', required: false, checkedAt: at(30) });
        assert.deepStrictEqual(by.events.components.map((c) => [c.name, c.state, c.required]), [['bus', 'unavailable', true], ['db', 'healthy', true]]);
        assert.deepStrictEqual([by.live.ok, by.live.state, by.events.ok, by.events.state], [true, 'degraded', false, 'not_ready']);
        assert.deepStrictEqual(host.restarts(), [], 'status never restarts anything');
    }),

    test('the clock moved on: the same answer turns a healthy component stale, with the time it was observed', () => {
        const t0 = Date.parse('2026-12-23T09:00:00.000Z');
        const probe = { status: 200, body: JSON.stringify({ service: 'live', status: 'ready', checked_at: new Date(t0).toISOString(), checks: { db: check(new Date(t0).toISOString()) } }) };
        assert.deepStrictEqual(readyComponents(probe, { nowMs: t0 + 1000, service: 'live' }).components, [{ name: 'db', state: 'healthy', required: true, checkedAt: '2026-12-23T09:00:00.000Z' }]);
        assert.strictEqual(readyComponents(probe, { nowMs: t0 + (STALE_SECONDS + 1) * 1000, service: 'live' }).components[0].state, 'stale');
        // A time well ahead of the clock is not fresh either.
        assert.strictEqual(readyComponents(probe, { nowMs: t0 - 3600e3, service: 'live' }).components[0].state, 'stale');
    }),

    test('no answer, a plain 2xx, a broken body or another service\'s answer gives no components', async () => {
        const nowMs = Date.parse('2026-12-23T09:00:00.000Z');
        const good = { service: 'live', status: 'ready', checked_at: '2026-12-23T08:59:59.000Z', checks: { db: check('2026-12-23T08:59:59.000Z') } };
        const none = (probe) => { const r = readyComponents(probe, { nowMs, service: 'live' }); assert.deepStrictEqual([r.components, r.omitted], [[], 0], JSON.stringify(probe)); };
        none({ ok: false, status: 0, error: 'ECONNREFUSED' });
        none({ ok: true, status: 200, body: 'OK' });
        none({ ok: true, status: 200, body: '{"service":"live","checks":{"db":' });
        none({ ok: true, status: 200, body: JSON.stringify({ ...good, service: 'chat' }) });
        none({ ok: true, status: 200, body: JSON.stringify({ ...good, checks: [] }) });
        // Odd names and non-object checks are left out; a time in another form is no time.
        const odd = readyComponents({ status: 200, body: JSON.stringify({ ...good, checks: { 'x\ny': check(good.checked_at), '<b>': check(good.checked_at), n: 7, db: check('Wed, 23 Dec 2026 08:59:59 GMT (\nforged)') } }) }, { nowMs, service: 'live' });
        assert.deepStrictEqual(odd.components, [{ name: 'db', state: 'unverified', required: true, checkedAt: null }]);
        // A flood of checks is cut, and says so.
        const many = Object.fromEntries(Array.from({ length: MAX_COMPONENTS + 3 }, (_, i) => [`c${String(i).padStart(3, '0')}`, check(good.checked_at)]));
        const cut = readyComponents({ status: 200, body: JSON.stringify({ ...good, checks: many }) }, { nowMs, service: 'live' });
        assert.deepStrictEqual([cut.components.length, cut.omitted], [MAX_COMPONENTS, 3]);

        const host = scenario();
        host.http.set(LIVE, () => ({ status: 200, body: { ...good, service: 'chat' } }));
        const [live] = await status(host.ctx(), ['live']);
        assert.deepStrictEqual([live.ready.state, live.ready.components], ['wrong_service', []]);
        const text = await host.cli('status', 'live', '--checks');
        assert.match(text.out, /^ {2}answered as another service, so none of its checks are shown$/m);
        host.http.set(LIVE, () => ({ status: 200, body: 'OK' }));
        assert.match((await host.cli('status', 'live', '--checks')).out, /^ {2}no named checks in its answer$/m);
        host.http.set(LIVE, () => ({ status: 0, error: 'ECONNREFUSED' }));
        const gone = await host.cli('status', 'live', '--checks');
        assert.match(gone.out, /^live +[0-9a-f]{12} NOT READY/m);
        assert.match(gone.out, /^ {2}no answer, so no checks to show$/m, 'no answer is not an answer with no checks');
    }),

    test('an answer whose checks cannot be read is never shown as one that named none, and its own lists keep a component from green', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = new Date(now - 2000).toISOString();
        const lines = async () => (await host.cli('status', 'live', '--checks')).out.split('\n').filter((l) => l.startsWith('  ') && notRevisions(l)).map((l) => l.trim().replace(/ +/g, ' '));
        // Cut off (as a 200 and as a 503), no service named, `checks` not a map: unreadable, not "no named checks".
        for (const [status, body, why] of [
            [200, '{"ready":true,"service":"live","checks":{"db":', 'body'],
            [503, '{"ready":false,"service":"live","checks":{"db":', 'body'],
            [200, { ready: true, status: 'ready', checked_at: at, checks: { db: check(at) } }, 'service'],
            [200, { ready: true, service: 'live', status: 'ready', checked_at: at, checks: [check(at)] }, 'checks'],
        ]) {
            host.http.set(LIVE, () => ({ status, body }));
            assert.deepStrictEqual(await lines(), [`its answer could not be read (${why}), so no checks to show`], `${status} ${JSON.stringify(body)}`);
            const [row] = JSON.parse((await host.cli('status', 'live', '--json')).out);
            assert.deepStrictEqual([row.ready.components, row.ready.componentsUnread], [[], why]);
        }
        // A readable answer that names no checks still says so.
        host.http.set(LIVE, () => ({ status: 200, body: { ready: true, service: 'live', status: 'degraded', checked_at: at, failed: [], degraded: [], skipped: [], checks: {} } }));
        assert.deepStrictEqual(await lines(), ['no named checks in its answer']);

        // The service's own failed/degraded/skipped lists name a component whose entry says ok: the row reads them,
        // so the component under it is not shown healthy beside "NOT READY (503: db)".
        host.http.set(LIVE, () => ({ status: 503, body: { ready: false, service: 'live', status: 'not_ready', checked_at: at, failed: ['db'], degraded: ['search'], skipped: ['mail'], checks: {
            db: check(at), search: check(at, false), mail: check(at, false), feed: check(at),
        } } }));
        const out = (await host.cli('status', 'live', '--checks')).out;
        assert.match(out, /^live +[0-9a-f]{12} NOT READY \(503: db\) /m);
        assert.deepStrictEqual(await lines(), [`db unavailable ${at}`, `feed healthy ${at}`, `mail skipped ${at} optional`, `search degraded ${at} optional`]);
    }),

    test('a demo/QA (synthetic) check is never a component: it keeps its own not-counted line, and the row is unchanged', async () => {
        const host = scenario();
        const now = host.exec.now();
        const at = new Date(now - 2000).toISOString();
        const block = (out) => {
            const all = out.split('\n');
            const i = all.findIndex((l) => l.startsWith('live '));
            const below = [];
            for (let j = i + 1; j < all.length && all[j].startsWith(' '); j++) if (notRevisions(all[j])) below.push(all[j].trim().replace(/ +/g, ' '));
            return below;
        };
        // One synthetic check inside `checks` (failing, named in `failed`) and one in the `synthetic` map.
        host.http.set(LIVE, () => ({ status: 200, body: { ready: true, service: 'live', status: 'degraded', checked_at: at, failed: ['demo_seed'], degraded: ['proof'], skipped: [], checks: {
            db: check(at), demo_seed: { ...check(at, false, 'fail'), synthetic: true },
        }, synthetic: { proof: { status: 'pending', checked_at: at } } } }));
        const out = (await host.cli('status', 'live', '--checks')).out;
        assert.match(out, /^live +[0-9a-f]{12} ready /m, 'demo/QA checks never count against the service');
        assert.deepStrictEqual(block(out), [`demo/QA, not counted: demo_seed fail at ${at}; proof pending at ${at}`, `db healthy ${at}`]);
        const [row] = JSON.parse((await host.cli('status', 'live', '--json')).out);
        assert.deepStrictEqual(row.ready.components.map((c) => c.name), ['db']);

        // A map entry that shares a name with a real check hides nothing: that check stays a component.
        host.http.set(LIVE, () => ({ status: 200, body: { ready: true, service: 'live', status: 'ready', checked_at: at, checks: { db: check(at) }, synthetic: { db: { status: 'ok', checked_at: at } } } }));
        assert.deepStrictEqual(block((await host.cli('status', 'live', '--checks')).out), [`db healthy ${at}`]);

        // An answer with only demo/QA checks says so, not "no named checks".
        host.http.set(LIVE, () => ({ status: 200, body: { ready: true, service: 'live', status: 'ready', checked_at: at, checks: { demo_seed: { ...check(at, false), synthetic: true } } } }));
        assert.deepStrictEqual(block((await host.cli('status', 'live', '--checks')).out), [`demo/QA, not counted: demo_seed ok at ${at}`, 'only demo/QA checks in its answer, not counted']);
    }),
]);
