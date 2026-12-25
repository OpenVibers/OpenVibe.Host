'use strict';
/**
 * Plan card 114: ovhost status shows the store a service's own readiness query says answered, beside the
 * PostgreSQL database its inventory entry declares. A declared database, a passing loader or a 2xx is not
 * proof; an embedded fallback (PGlite) never reads as PostgreSQL, and an answer that cannot be used is unknown.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { status } = require('../lib/commands/status');
const { datastoreState, datastoreLabel } = require('../lib/datastore');

const LIVE = 'http://127.0.0.1:3000/api/ready';

function setup() {
    const host = scenario();
    const now = host.exec.now();
    const at = (s) => new Date(now - s * 1000).toISOString();
    // What openvibe-sdk/db's db.ready() puts in openvibe-shared/ready's db check.
    const db = (store, { status = 'ok', when = at(1), required = true } = {}) => ({ status, required, checked_at: when, latency_ms: 1, ...(store === undefined ? {} : { detail: { store, pool: { total: 1, idle: 1, waiting: 0 } } }) });
    const body = (checks, extra = {}) => ({ ready: true, service: 'live', status: 'ready', checked_at: at(1), failed: [], degraded: [], skipped: [], checks, ...extra });
    const answer = (code, b) => host.http.set(LIVE, () => ({ status: code, body: b }));
    const live = async () => (await status(host.ctx(), ['live']))[0];
    return { host, at, db, body, answer, live };
}

runTests([
    test('a service answering from PostgreSQL reads store=postgresql; one on its embedded store reads STORE=PGLITE, still ready', async () => {
        const { host, db, body, answer, live } = setup();
        answer(200, body({ db: db('postgresql') }));
        const native = await live();
        assert.deepStrictEqual([native.ready.state, native.datastore], ['ready', { state: 'native', declared: ['ov_live'], stores: ['postgresql'], checks: ['db'] }]);
        assert.match((await host.cli('status', 'live')).out, /^live .* store=postgresql/m);

        // Configured PostgreSQL, but the process answered from PGlite: reported, and readiness is left as it was.
        answer(200, body({ db: db('pglite') }));
        const fallback = await live();
        assert.deepStrictEqual([fallback.ready.state, fallback.ready.ok, fallback.datastore.state, fallback.datastore.stores], ['ready', true, 'fallback', ['pglite']]);
        assert.strictEqual(fallback.datastore.reason, 'declared ov_live, answered by pglite');
        const text = await host.cli('status', 'live');
        assert.strictEqual(text.code, 0, text.out);
        assert.match(text.out, /^live .* STORE=PGLITE\(not ov_live\)/m);
        const [json] = JSON.parse((await host.cli('status', 'live', '--json')).out);
        assert.strictEqual(json.datastore.state, 'fallback');

        // One check on PostgreSQL and another on an embedded store: not native.
        answer(200, body({ db: db('postgresql'), cache: db('sqlite', { required: false }) }));
        assert.deepStrictEqual([(await live()).datastore.state, (await live()).datastore.stores], ['fallback', ['postgresql', 'sqlite']]);
    }),

    test('a readiness answer that names no store is unreported: configured only, never native', async () => {
        const { host, db, body, answer, live } = setup();
        answer(200, body({ db: db(undefined) }));
        assert.strictEqual((await live()).datastore.state, 'unreported');
        assert.match((await host.cli('status', 'live')).out, /^live .* store=unreported/m);
        // A plain 2xx from an older release says nothing about its store either.
        answer(200, 'OK');
        const plain = await live();
        assert.deepStrictEqual([plain.ready.state, plain.datastore.state], ['ready', 'unreported']);
    }),

    test('an answer that cannot be used is unknown, never native: failed, not ready, another service, stale, unreachable', async () => {
        const { host, at, db, body, answer, live } = setup();
        // The round trip failed: a 503 carrying a store word does not count.
        answer(503, body({ db: db('postgresql', { status: 'fail' }) }, { ready: false, status: 'not_ready', failed: ['db'] }));
        assert.deepStrictEqual([(await live()).datastore.state, (await live()).datastore.reason], ['unknown', 'readiness not_ready']);
        // Another service's PostgreSQL is not Live's.
        answer(200, body({ db: db('postgresql') }, { service: 'events' }));
        assert.strictEqual((await live()).datastore.state, 'unknown');
        // An old cached answer.
        answer(200, body({ db: db('postgresql', { when: at(3600) }) }, { checked_at: at(3600) }));
        assert.strictEqual((await live()).datastore.state, 'unknown');
        // An optional store check that failed or is old says nothing about the store now.
        answer(200, body({ web: db(undefined), db: db('postgresql', { status: 'fail', required: false }) }));
        assert.strictEqual((await live()).datastore.state, 'unreported');
        answer(200, body({ web: db(undefined), db: db('postgresql', { when: at(3600), required: false }) }));
        assert.strictEqual((await live()).datastore.state, 'unreported');
        // No answer at all.
        host.http.set(LIVE, () => ({ status: 0, error: 'ECONNREFUSED' }));
        assert.strictEqual((await live()).datastore.state, 'unknown');
        assert.match((await host.cli('status', 'live')).out, /^live .* store=unknown/m);
    }),

    test('a synthetic (demo/QA) check never says which store serves, whatever store it names', async () => {
        const { host, db, body, answer, live } = setup();
        // The demo seed reads PostgreSQL but the real check names no store: still only configured.
        answer(200, body({ db: db(undefined), demo_seed: { ...db('postgresql', { required: false }), synthetic: true } }));
        const demo = await live();
        assert.deepStrictEqual([demo.ready.state, demo.ready.synthetic.map((c) => c.name), demo.datastore.state, demo.datastore.checks], ['ready', ['demo_seed'], 'unreported', []]);
        const text = (await host.cli('status', 'live')).out;
        assert.match(text, /^live .* store=unreported/m);
        assert.match(text, /^ +demo\/QA, not counted: demo_seed ok at /m);
        // A demo check on an embedded store does not make the real PostgreSQL answer a fallback.
        answer(200, body({ db: db('postgresql'), demo_seed: { ...db('pglite', { required: false }), synthetic: true } }));
        assert.deepStrictEqual([(await live()).datastore.state, (await live()).datastore.stores], ['native', ['postgresql']]);
    }),

    test('the store comes from the body bound by readyIdentity: the ready.service alias reads it, the bare id or another service does not', async () => {
        const { host, db, body, answer } = setup();
        // Live calls itself live-web: until the inventory says so, its body is another service's, so the store is unknown.
        answer(200, body({ db: db('postgresql') }, { service: 'live-web' }));
        const ctx = host.ctx();
        const [unbound] = await status(ctx, ['live']);
        assert.deepStrictEqual([unbound.ready.state, unbound.datastore.state, unbound.datastore.reason], ['wrong_service', 'unknown', 'readiness wrong_service']);
        // With ready.service the same body is Live's own, so its store counts.
        ctx.inv.services.live.ready.service = 'live-web';
        const [bound] = await status(ctx, ['live']);
        assert.deepStrictEqual([bound.ready.state, bound.datastore.state, bound.datastore.stores], ['ready', 'native', ['postgresql']]);
        // Under the alias, a body naming the inventory id is not Live's own answer any more.
        answer(200, body({ db: db('postgresql') }));
        const [byId] = await status(ctx, ['live']);
        assert.deepStrictEqual([byId.ready.state, byId.datastore.state], ['wrong_service', 'unknown']);
    }),

    test('a store word that is not a plain name is shown as other; a service without a database has no store field', async () => {
        const { host, db, body, answer, live } = setup();
        answer(200, body({ db: db('\u001b[2Jpostgresql') }));
        const odd = await live();
        assert.deepStrictEqual([odd.datastore.state, odd.datastore.stores], ['fallback', ['other']]);
        assert.doesNotMatch((await host.cli('status', 'live')).out, /\u001b/);

        const [events] = await status(host.ctx(), ['events']);
        assert.strictEqual(events.datastore, null);
        assert.doesNotMatch((await host.cli('status', 'events')).out, /store=/i);

        // A declared database with no ready URL is unchecked; nothing declared is nothing to judge.
        assert.strictEqual(datastoreState({ databases: [{ engine: 'postgresql', database: 'ov_x' }], ready: null }, null, null).state, 'unchecked');
        assert.strictEqual(datastoreState({ databases: [] }, null, null), null);
        assert.strictEqual(datastoreLabel(null), '');
    }),
]);
