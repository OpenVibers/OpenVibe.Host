'use strict';
/**
 * Searched titles (M6-1): the home names what people search for (VPS hosting plans compared, every price
 * dated) instead of the generic "Hosting plans and domain prices, compared", and its description leads
 * with cheap VPS/cloud/dedicated plans. Provider and plan pages keep their searched titles, with the site
 * suffix present exactly when the whole title fits the 60-char budget. The llms.txt page list lives in
 * server/app.js (held by Host #630) and still uses the old home label — follow-up there.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

(async () => {
    const t = await boot();
    const staff = t.user('seo-editor', { role: 'admin' });
    try {
        const post = async (type, body) => { const r = await t.api('POST', `/api/v1/catalog/${type}`, { as: staff, json: body }); assert.strictEqual(r.status, 201, r.text); return r.json()[type.slice(0, -1)]; };
        const p = await post('providers', { slug: 'alpha', name: 'Alpha', homepage_url: 'https://alpha.test', affiliate_url: 'https://alpha.test/ref', affiliate_note: 'Referral to Alpha.' });
        const plan = await post('plans', { provider_id: p.id, external_id: 'cheap', name: 'cheap', kind: 'vps', currency: 'USD', price_monthly: 4, source_url: 'https://alpha.test/pricing', vcpu: 1, ram_mb: 1024, disk_gb: 20, locations: ['us'], price_term: 'monthly' });

        await check('the home title and description carry the searched hosting words', async () => {
            const r = await t.api('GET', '/');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(titleOf(r.text), 'VPS Hosting Plans Compared, Prices Dated · OpenVibe.Host');
            assert.strictEqual(metaOf(r.text, 'og:title'), titleOf(r.text));
            assert.strictEqual(metaOf(r.text, 'twitter:title'), titleOf(r.text));
            assert.ok(titleOf(r.text).length <= 60, `home title too long (${titleOf(r.text).length})`);
            const desc = metaOf(r.text, 'description');
            assert.ok(desc.startsWith('Cheap VPS, cloud and dedicated plans'), desc);
            assert.ok(desc.length <= 160, `home description too long (${desc.length})`);
        });

        await check('the home Markdown twin carries the same title field', async () => {
            const r = await t.api('GET', '/', { headers: { accept: 'text/markdown' } });
            assert.strictEqual(r.status, 200, `twin status ${r.status}`);
            assert.match((r.headers.get ? r.headers.get('content-type') : r.headers['content-type']) || '', /markdown/);
            assert.ok(r.text.includes('VPS Hosting Plans Compared, Prices Dated'), 'twin carries the searched home title');
        });

        await check('provider, plan and catalog titles stay searched with the suffix when it fits', async () => {
            const provider = await t.api('GET', `/catalog/providers/${p.slug}`);
            assert.strictEqual(provider.status, 200);
            assert.strictEqual(titleOf(provider.text), 'Alpha plans and prices · OpenVibe.Host');
            assert.ok(metaOf(provider.text, 'description').startsWith("Alpha's hosting plans compared"), metaOf(provider.text, 'description'));

            const planPage = await t.api('GET', `/catalog/plans/${plan.id}`);
            assert.strictEqual(planPage.status, 200);
            assert.strictEqual(titleOf(planPage.text), 'Alpha cheap · OpenVibe.Host');
            assert.strictEqual(metaOf(planPage.text, 'og:title'), 'Alpha cheap · OpenVibe.Host');
            assert.ok(metaOf(planPage.text, 'description').startsWith('Alpha cheap: $4.00 a month'), metaOf(planPage.text, 'description'));

            const catalogPage = await t.api('GET', '/catalog');
            assert.strictEqual(catalogPage.status, 200);
            assert.strictEqual(titleOf(catalogPage.text), 'Compare hosting plans · OpenVibe.Host');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
