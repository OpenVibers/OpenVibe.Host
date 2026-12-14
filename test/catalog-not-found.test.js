'use strict';
/**
 * A catalog entry that is not there (server/http/catalog.js, 12-09, the error-page walk, UI note #336): a bare heading,
 * a line and a link that did not read as a page. It answers 404 with the network's not-found card (openvibe-shared
 * kit.gone, with kit.css loaded) and the ways on: compare plans, every provider.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        await check('a provider that is not in the catalog answers 404 with the not-found card and the ways on', async () => {
            const res = await t.api('GET', '/catalog/providers/ov-missing-1209-9d4a', { headers: { accept: 'text/html' } });
            assert.strictEqual(res.status, 404);
            assert.match(res.text, /<section class="ovk-gone"/, 'the not-found card');
            assert.match(res.text, /<h1 id="ovk-gone-h" class="ovk-gone-title">Not in the catalog<\/h1>/);
            assert.match(res.text, /Providers leave the catalog when their offers end/, 'what happened');
            assert.match(res.text, /href="\/catalog"[^>]*>(?:(?!<\/a>)[\s\S])*?<span>Compare plans</, 'a way on');
            assert.match(res.text, /href="\/catalog\/providers"[^>]*>(?:(?!<\/a>)[\s\S])*?<span>Every provider</, 'a second way on');
            assert.match(res.text, /kit[^"]*\.css/, 'the card is styled');
            assert.match(res.text, /<title>Not in the catalog/, 'the tab names what happened');
        });
    } finally { await t.close(); }
    done();
})();
