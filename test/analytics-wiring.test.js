'use strict';
/**
 * Host's request analytics is openvibe-sdk's analytics.forService, wired in server/app.js: off without
 * ANALYTICS_INGEST_URL and in a drill, and when on, the catalog routers' events carry the prefixes they are
 * mounted at (Host passes them as `mounts`), the site is openvibe.host, and no raw address is sent.
 * The collector's own behaviour (tokens, hashing, retries, stop deadline) is the SDK's test.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const KEY = Buffer.alloc(32, 23).toString('base64url');

(async () => {
    const batches = [];
    const fetchImpl = async (url, init) => {
        if (String(url) !== INGEST) return globalThis.fetch(url, init);
        batches.push({ auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
        return new Response(null, { status: 202 });
    };
    const t = await boot({ fetchImpl, env: { ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: KEY } });
    try {
        await check('a catalog page and an API call each become one event labelled with its mount', async () => {
            assert.ok(t.ctx.traffic, 'configured: the collector is mounted');
            const visitor = { 'x-forwarded-for': '203.0.113.7' };
            assert.strictEqual((await t.api('GET', '/api/v1/catalog/providers/acme', { headers: visitor })).status, 404);
            assert.strictEqual((await t.api('GET', '/catalog/providers/acme', { headers: visitor })).status, 404);
            await t.ctx.traffic.stop();
            const events = batches.flatMap((b) => b.body.events);
            assert.deepStrictEqual(events.map((e) => e.route).sort(), ['/api/v1/catalog/providers/:slug', '/catalog/providers/:slug']);
            assert.ok(events.every((e) => e.site === 'openvibe.host' && e.account === null && /^[0-9a-f]{64}$/.test(e.visitor)), JSON.stringify(events));
            assert.ok(batches.every((b) => /^Bearer \S+$/.test(b.auth)), 'sent with Host\'s service token');
            assert.ok(!JSON.stringify(batches).includes('203.0.113.7'), 'no raw address in a batch');
        });
        await check('a restore drill and an unset ingest URL mount nothing', async () => {
            t.env.HOST_DRILL = '1';
            await t.restart();
            assert.strictEqual(t.ctx.traffic, null, 'HOST_DRILL=1: off');
            delete t.env.HOST_DRILL;
            delete t.env.ANALYTICS_INGEST_URL;
            await t.restart();
            assert.strictEqual(t.ctx.traffic, null, 'no ANALYTICS_INGEST_URL: off');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
