'use strict';
/**
 * The screenshot pass (lib/shots.js, plan L9, devblog §3.3): a capture is stored in OpenVibe.Media with
 * the service, the path, the viewport, the release and the hash of the bytes; the shots of a page and a
 * viewport are kept for 14 days, and the same command prunes the older ones.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { shots, plan, expired, VIEWPORTS, RETENTION_MS } = require('../lib/shots');

/** A Media that remembers what it was given. */
function fakeMedia(objects = []) {
    const uploads = [];
    const removed = [];
    return {
        uploads, removed, objects,
        async uploadPng({ data, metadata }) {
            const id = `med_${String(uploads.length + 1).padStart(26, '0')}`;
            uploads.push({ id, data, metadata });
            objects.push({ id, metadata, created_at: metadata.captured_at });
            return { id };
        },
        async listAll() { return objects.slice(); },
        async remove(id) { removed.push(id); const i = objects.findIndex((o) => o.id === id); if (i >= 0) objects.splice(i, 1); },
    };
}

/** A capture that returns the targets it was given, as Chrome would. */
function fakeCapture(data = 'png-bytes') {
    const calls = [];
    const fn = async (targets) => {
        calls.push(targets);
        return { shots: targets.map((t) => ({ ...t, data: Buffer.from(`${data}:${t.path}:${t.viewport}`), hash: `hash-${t.service}-${t.path}-${t.viewport}` })) };
    };
    fn.calls = calls;
    return fn;
}

function site({ pages = null, release = 'abc1234def56' } = {}) {
    const host = scenario();
    host.inv.services.live.origin = 'https://openvibe.live';
    if (pages) host.inv.services.live.shots = { pages };
    host.http.set('https://openvibe.live/release.json', () => ({ status: 200, body: { service: 'live', release, booted_at: '2026-11-01T00:00:00Z' } }));
    return host;
}

runTests([
    test('the plan holds both viewports of §3.3 and the pages of the inventory', async () => {
        const host = site({ pages: ['/', '/pricing'] });
        const p = plan(host.inv, { services: ['live'] });
        assert.deepStrictEqual(p.map((t) => [t.path, t.viewport, t.width, t.height]), [
            ['/', 'phone', 390, 844], ['/', 'desktop', 1440, 900],
            ['/pricing', 'phone', 390, 844], ['/pricing', 'desktop', 1440, 900],
        ]);
        assert.deepStrictEqual(VIEWPORTS.map((v) => v.name), ['phone', 'desktop']);
    }),

    test('without a list of pages the home page is captured', async () => {
        const host = site();
        assert.deepStrictEqual(plan(host.inv, { services: ['live'] }).map((t) => t.path), ['/', '/']);
    }),

    test('a shot is stored in Media with the service, path, viewport, release and hash', async () => {
        const host = site({ pages: ['/'] });
        const media = fakeMedia();
        const capture = fakeCapture();
        const now = Date.parse('2026-11-06T12:00:00Z');
        const r = await shots(host.ctx(), { services: ['live'], media, capture, now, paceMs: 0 });
        assert.strictEqual(r.captured, 2, 'one shot per viewport');
        assert.strictEqual(r.uploaded, 2);
        assert.strictEqual(media.uploads.length, 2);
        const m = media.uploads[0].metadata;
        assert.strictEqual(m.service, 'live');
        assert.strictEqual(m.path, '/');
        assert.strictEqual(m.viewport, 'phone');
        assert.strictEqual(m.release, 'abc1234def56', 'the release the service was on is the key of the shot');
        assert.strictEqual(m.hash, 'hash-live-/-phone');
        assert.strictEqual(m.captured_at, new Date(now).toISOString());
    }),

    test('uploads are paced under Media\'s 30 a minute, and one refused for the rate is tried again (11-15: 92 lost)', async () => {
        const host = site({ pages: ['/', '/a', '/b'] });
        const media = fakeMedia();
        const realUpload = media.uploadPng.bind(media);
        let refusedOnce = false;
        media.uploadPng = async (o) => {
            if (!refusedOnce && o.metadata.path === '/a' && o.metadata.viewport === 'phone') { refusedOnce = true; throw new Error('Media answered 429: over 30 per minute'); }
            return realUpload(o);
        };
        const waits = [];
        const r = await shots(host.ctx(), { services: ['live'], media, capture: fakeCapture(), now: Date.parse('2026-11-06T12:00:00Z'), paceMs: 2400, retryMs: 60000, wait: async (ms) => { waits.push(ms); } });
        assert.strictEqual(r.uploaded, 6, 'every shot stored, the refused one on its second try');
        assert.strictEqual(waits.filter((ms) => ms === 2400).length, 5, 'a pause between uploads, none before the first');
        assert.strictEqual(waits.filter((ms) => ms === 60000).length, 1, 'a minute before trying the refused one again');
        assert.ok(2400 * 25 <= 60000, '25 a minute at most');
    }),

    test('a shot older than 14 days is pruned, a younger one is kept', async () => {
        const now = Date.parse('2026-11-06T12:00:00Z');
        const old = { id: 'med_old', metadata: { captured_at: new Date(now - RETENTION_MS - 60000).toISOString() } };
        const fresh = { id: 'med_fresh', metadata: { captured_at: new Date(now - RETENTION_MS + 60000).toISOString() } };
        assert.deepStrictEqual(expired([old, fresh], now).map((o) => o.id), ['med_old']);

        const host = site({ pages: ['/'] });
        const media = fakeMedia([old, fresh]);
        const r = await shots(host.ctx(), { services: ['live'], media, capture: fakeCapture(), now, paceMs: 0 });
        assert.deepStrictEqual(media.removed, ['med_old']);
        assert.strictEqual(r.pruned, 1);
        assert.ok(media.objects.some((o) => o.id === 'med_fresh'), 'the young shot stays');
    }),

    test('new shots are WebP at quality 80 and at the viewport pixel size', async () => {
        const fs = require('fs');
        const path = require('path');
        const { FORMAT, QUALITY } = require('../lib/shots');
        assert.strictEqual(FORMAT, 'webp');
        assert.strictEqual(QUALITY, 80);
        const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'shots-capture.js'), 'utf8');
        assert.ok(/Page\.captureScreenshot/.test(source) && /quality: Number\(arg\('quality'\)\) \|\| 80/.test(source) && /\.webp/.test(source));
        const { encodeWebp } = require('../lib/shots-reencode');
        let args = null;
        const out = encodeWebp(Buffer.from('png'), { quality: 80, exec: (bin, a) => { args = [bin, ...a]; const i = a.indexOf('-o'); require('fs').writeFileSync(a[i + 1], Buffer.from('webp')); } });
        assert.strictEqual(String(out), 'webp');
        assert.deepStrictEqual(args.slice(0, 4), ['cwebp', '-quiet', '-q', '80'], 'quality 80; no resize flags, so the pixel size is unchanged');
        assert.ok(!args.some((a) => /resize|crop|scale/i.test(a)));

        const host = site({ pages: ['/'] });
        const media = fakeMedia();
        const seen = [];
        const upload = media.uploadPng.bind(media);
        media.uploadPng = async (o) => { seen.push(o); return upload(o); };
        await shots(host.ctx(), { services: ['live'], media, capture: fakeCapture('webp-bytes'), now: Date.parse('2026-11-06T12:00:00Z'), paceMs: 0 });
        assert.ok(seen.every((o) => o.mime === 'image/webp' && o.metadata.format === 'webp' && o.metadata.quality === 80));
    }),

    test('retention keeps the newest N per site and day plus the latest shot of each page and viewport forever', async () => {
        const { expired } = require('../lib/shots');
        const shot = (id, at, service = 'live', path = '/', viewport = 'phone') => ({
            id, metadata: { service, path, viewport, captured_at: new Date(at).toISOString() },
        });
        const t = Date.parse('2026-11-06T12:00:00Z');
        const sameDay = [0, 1, 2, 3, 4, 5].map((i) => shot(`d${i}`, t - i * 3600000));
        const pruned = expired(sameDay, t, { keepPerSiteDay: 4 }).map((o) => o.id);
        assert.deepStrictEqual(pruned.sort(), ['d4', 'd5'], 'only the newest four of the site and day survive, latest always included');
        const otherSite = shot('other', t - 2 * 3600000, 'blog');
        assert.ok(!expired([...sameDay, otherSite], t, { keepPerSiteDay: 4 }).some((o) => o.id === 'other'), 'the cap is per site');
        const ancientLatest = shot('ancient-latest', t - 40 * 24 * 3600000);
        const ancientOld = shot('ancient-old', t - 40 * 24 * 3600000 - 3600000);
        const gone = expired([ancientLatest, ancientOld], t, { keepPerSiteDay: 4 }).map((o) => o.id);
        assert.ok(!gone.includes('ancient-latest'), 'the latest shot of a page and viewport is kept forever');
        assert.ok(gone.includes('ancient-old'), 'an older shot beyond the retention is pruned');
        const apply = await (async () => {
            const host = site({ pages: ['/'] });
            const old = { id: 'old', metadata: { service: 'live', path: '/', viewport: 'phone', captured_at: new Date(t - 40 * 24 * 3600000).toISOString() } };
            const media = fakeMedia([old]);
            const r = await shots(host.ctx(), { services: ['live'], media, capture: async (targets) => ({ shots: targets.map((x) => ({ ...x, data: Buffer.from('webp'), hash: 'h' })) }), now: t, paceMs: 0 });
            return { removed: media.removed, pruned: r.pruned };
        })();
        assert.deepStrictEqual(apply.removed, ['old'], 'an old shot is pruned when a newer one exists');
        assert.strictEqual(apply.pruned, 1);
    }),

    test('the one-off re-encode dry-run reports bytes freed and writes nothing; apply uploads WebP then removes the PNG', async () => {
        const { reencode } = require('../lib/shots-reencode');
        const png = Buffer.alloc(100, 1);
        const webp = Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(18, 2)]);
        const objects = [{ id: 'med_png', mime_type: 'image/png', size_bytes: 100, metadata: { service: 'live', path: '/', viewport: 'phone', format: 'png' } }];
        const media = {
            uploads: [], removed: [],
            async listAll() { return objects.slice(); },
            async download(id) { assert.strictEqual(id, 'med_png'); return png; },
            async uploadPng(o) { this.uploads.push(o); return { id: 'med_webp' }; },
            async remove(id) { this.removed.push(id); },
        };
        const dry = await reencode({ media, dryRun: true, encode: async () => webp });
        assert.deepStrictEqual([dry.converted, dry.before, dry.after, dry.freed], [1, 100, 30, 70]);
        assert.strictEqual(media.uploads.length + media.removed.length, 0, 'dry run writes nothing');
        const real = await reencode({ media, dryRun: false, encode: async () => webp, wait: async () => {} });
        assert.strictEqual(real.converted, 1);
        assert.strictEqual(media.uploads.length, 1);
        assert.strictEqual(media.uploads[0].mime, 'image/webp');
        assert.strictEqual(media.uploads[0].metadata.format, 'webp');
        assert.deepStrictEqual(media.removed, ['med_png'], 'the PNG is removed only after the WebP upload');
    }),

    test('the backfill paces uploads, retries a 429 once, keeps a larger PNG, and resumes an orphaned WebP without re-uploading', async () => {
        const { reencode } = require('../lib/shots-reencode');
        const png = Buffer.alloc(100, 1);
        const bigPng = Buffer.alloc(100, 9);
        const webp = Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(18, 2)]);
        const bigWebp = Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(118, 2)]);
        const meta = (path) => ({ service: 'live', path, viewport: 'phone', release: 'r1', captured_at: '2026-11-01T10:00:00.000Z', format: 'png' });
        const objects = [
            { id: 'med_a', mime_type: 'image/png', metadata: meta('/a') },
            { id: 'med_b', mime_type: 'image/png', metadata: meta('/b') },
            { id: 'med_big', mime_type: 'image/png', metadata: meta('/big') },
            { id: 'med_orphan', mime_type: 'image/png', metadata: meta('/orphan') },
            { id: 'med_orphan_webp', mime_type: 'image/webp', lifecycle_status: 'ready', size_bytes: 30, metadata: { ...meta('/orphan'), format: 'webp', source_object_id: 'med_orphan' } },
        ];
        const waits = [];
        let uploadCalls = 0;
        const media = {
            uploads: [], removed: [],
            async listAll() { return objects.slice(); },
            async download(id) { return id === 'med_big' ? bigPng : png; },
            async uploadPng(o) {
                uploadCalls++;
                if (uploadCalls === 1) throw new Error('Media answered 429: too many uploads');
                this.uploads.push(o);
                return { id: `med_webp_${uploadCalls}` };
            },
            async remove(id) { this.removed.push(id); },
        };
        const r = await reencode({
            media, dryRun: false, encode: async (data) => data === bigPng ? bigWebp : webp,
            wait: async (ms) => { waits.push(ms); },
        });
        assert.deepStrictEqual([r.converted, r.reused, r.skipped, r.failed], [3, 1, 1, 0], JSON.stringify(r));
        assert.deepStrictEqual(waits, [60000, 2400, 2400], 'a 429 waits a minute, then uploads are paced 2.4 s apart');
        assert.strictEqual(media.uploads.length, 2, 'the orphaned WebP and the larger PNG are never uploaded');
        assert.ok(media.uploads.every((u) => u.metadata.source_object_id && u.metadata.source_hash), 'each WebP names the PNG it replaces');
        assert.deepStrictEqual(media.removed, ['med_a', 'med_b', 'med_orphan'], 'only replaced or orphaned PNGs are removed');
        assert.deepStrictEqual([r.before, r.after, r.freed], [200, 60, 140], 'bytes freed count only completed replacements');
    }),

    test('an unfinished WebP upload (uploading, failed, or no bytes) never lets the backfill delete its PNG', async () => {
        const { reencode } = require('../lib/shots-reencode');
        const png = Buffer.alloc(100, 1);
        const webp = Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(18, 2)]);
        const meta = (path) => ({ service: 'live', path, viewport: 'phone', release: 'r1', captured_at: '2026-11-01T10:00:00.000Z', format: 'png' });
        // What an interrupted or twice-refused upload leaves: the create step stored the WebP metadata, the bytes never landed.
        const leftover = (id, source, extra) => ({ id, mime_type: null, size_bytes: 0, ...extra, metadata: { ...meta(source.path), format: 'webp', quality: 80, source_object_id: source.id } });
        const objects = [
            { id: 'med_up', mime_type: 'image/png', size_bytes: 100, metadata: meta('/up') },
            { id: 'med_fail', mime_type: 'image/png', size_bytes: 100, metadata: meta('/fail') },
            { id: 'med_empty', mime_type: 'image/png', size_bytes: 100, metadata: meta('/empty') },
            leftover('med_up_webp', { id: 'med_up', path: '/up' }, { lifecycle_status: 'uploading' }),
            leftover('med_fail_webp', { id: 'med_fail', path: '/fail' }, { lifecycle_status: 'failed' }),
            leftover('med_empty_webp', { id: 'med_empty', path: '/empty' }, { lifecycle_status: 'ready', mime_type: 'image/webp', size_bytes: 0 }),
        ];
        const media = {
            removed: [], uploads: 0,
            async listAll() { return objects.slice(); },
            async download() { return png; },
            async uploadPng() { this.uploads++; throw new Error('Media answered 429: too many uploads'); },
            async remove(id) { this.removed.push(id); },
        };
        const dry = await reencode({ media, dryRun: true, encode: async () => webp });
        assert.strictEqual(dry.reused, 0, 'no unfinished upload counts as a stored WebP');
        const r = await reencode({ media, dryRun: false, encode: async () => webp, wait: async () => {} });
        assert.deepStrictEqual([r.reused, r.converted, r.failed], [0, 0, 3], JSON.stringify(r));
        assert.strictEqual(media.uploads, 6, 'each PNG is re-encoded again (one try and one retry), not taken as done');
        assert.deepStrictEqual(media.removed, [], 'every PNG stays');
    }),

    test('a stored WebP stands only for the PNG its source_object_id names, never for another PNG of the same capture', async () => {
        const { reencode, storedSourceOf } = require('../lib/shots-reencode');
        const png = Buffer.alloc(100, 1);
        const webp = Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(18, 2)]);
        const meta = { service: 'live', path: '/', viewport: 'phone', release: 'r1', captured_at: '2026-11-01T10:00:00.000Z', format: 'png' };
        const objects = [
            { id: 'med_first', mime_type: 'image/png', size_bytes: 100, metadata: { ...meta } },
            { id: 'med_second', mime_type: 'image/png', size_bytes: 100, metadata: { ...meta } },
            // The WebP made from the first PNG, and a WebP of the same capture that names no PNG (a new capture's shot).
            { id: 'med_first_webp', mime_type: 'image/webp', lifecycle_status: 'ready', size_bytes: 30, metadata: { ...meta, format: 'webp', source_object_id: 'med_first' } },
            { id: 'med_plain_webp', mime_type: 'image/webp', lifecycle_status: 'ready', size_bytes: 30, metadata: { ...meta, format: 'webp' } },
        ];
        assert.strictEqual(storedSourceOf(objects[2]), 'med_first');
        assert.strictEqual(storedSourceOf(objects[3]), null, 'a WebP that names no PNG replaces none');
        const media = {
            uploads: [], removed: [],
            async listAll() { return objects.slice(); },
            async download() { return png; },
            async uploadPng(o) { this.uploads.push(o); return { id: 'med_second_webp' }; },
            async remove(id) { this.removed.push(id); },
        };
        const r = await reencode({ media, dryRun: false, encode: async () => webp, wait: async () => {} });
        assert.deepStrictEqual([r.reused, r.converted, r.failed], [1, 2, 0], JSON.stringify(r));
        assert.deepStrictEqual(media.uploads.map((u) => u.metadata.source_object_id), ['med_second'], 'the second PNG gets its own WebP');
        assert.deepStrictEqual(media.removed, ['med_first', 'med_second'], 'each PNG goes only once its own WebP is stored');
    }),

    test('an upload refused after the create step removes the object it made, so a retry leaves no empty upload in Media', async () => {
        const { createMedia } = require('../lib/media');
        const run = async (fail) => {
            const calls = [];
            const fetchImpl = async (url, init = {}) => {
                const method = init.method || 'GET';
                const path = new URL(url).pathname;
                calls.push(`${method} ${path}`);
                const json = (status, body) => ({ ok: status < 400, status, text: async () => (body == null ? '' : JSON.stringify(body)), json: async () => body });
                if (path === '/oauth/token') return json(200, { access_token: 'test-token' });
                if (method === 'POST' && path === '/api/v2/host/objects') return json(201, { id: 'med_new' });
                if (method === 'PUT') return fail === 'content' ? json(429, { code: 'rate_limited' }) : json(200, {});
                if (path.endsWith('/complete')) return fail === 'complete' ? json(500, { code: 'boom' }) : json(200, { object: { id: 'med_new', lifecycle_status: 'ready' } });
                if (method === 'DELETE') return json(200, { ok: true });
                return json(404, null);
            };
            const media = createMedia({ clientId: 'host', secret: 'not-a-secret', networkUrl: 'http://network.test', mediaUrl: 'http://media.test', fetchImpl });
            let error = null;
            try { await media.uploadPng({ data: Buffer.from('webp'), mime: 'image/webp' }); } catch (err) { error = err; }
            return { error, deletes: calls.filter((c) => c.startsWith('DELETE ')) };
        };
        const content = await run('content');
        assert.match(String(content.error && content.error.message), / 429\b/, 'the 429 still reaches the caller, which retries it');
        assert.deepStrictEqual(content.deletes, ['DELETE /api/v2/host/objects/med_new'], 'a refused PUT removes the object');
        const complete = await run('complete');
        assert.match(String(complete.error && complete.error.message), / 500\b/);
        assert.deepStrictEqual(complete.deletes, ['DELETE /api/v2/host/objects/med_new'], 'a failed complete removes the object');
        const ok = await run(null);
        assert.strictEqual(ok.error, null);
        assert.deepStrictEqual(ok.deletes, [], 'a finished upload is kept');
    })
]);
