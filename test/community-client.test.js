'use strict';
// Host's comments through openvibe-sdk/community (plan 10r(b), 12-13): a public read carries no token, the moderate token
// hides a thread, a failure keeps its status.
const assert = require('assert');
const http = require('http');
const { createCommunity } = require('../server/catalog/community');
const seen = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, body });
        const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.url === '/oauth/token') return json(200, { access_token: 'tok-mod', token_type: 'Bearer', expires_in: 3600 });
        if (req.method === 'GET' && req.url === '/api/v1/comments/threads/cth_H') return json(200, { thread: { id: 'cth_H' }, comments: [], next_cursor: null });
        if (req.method === 'GET' && req.url === '/api/v1/comments/threads/cth_DOWN') return json(503, { code: 'unavailable' });
        if (req.method === 'PUT' && req.url === '/api/v1/comments/threads/cth_H/visibility') return json(200, { thread: { id: 'cth_H' } });
        json(404, {});
    });
});
(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const store = { discussion: { get: async () => ({ threadId: 'cth_H' }) } };
    const community = createCommunity({ store, config: { community: { internalUrl: url, publicUrl: 'https://openvibe.community' }, oauth: { clientId: 'host', clientSecret: 's' }, networkInternalUrl: url }, log: { warn() {} } });
    try {
        const page = await community.readThread('cth_H');
        assert.deepStrictEqual(page.comments, []);
        assert.strictEqual(seen.find((r) => r.method === 'GET').auth, null, 'a public read carries no token');
        await assert.rejects(community.readThread('cth_DOWN'), (e) => e.status === 503);
        assert.strictEqual(await community.setThreadVisibility('plan', 'p1', 'hidden'), true);
        const put = seen.find((r) => r.method === 'PUT');
        assert.strictEqual(put.auth, 'Bearer tok-mod');
        assert.deepStrictEqual(JSON.parse(put.body), { visibility: 'hidden' });
        console.log('community-client: a public read without a token, a moderator hide, failures kept');
    } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
