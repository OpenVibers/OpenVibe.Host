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
        const webp = Buffer.alloc(30, 2);
        const objects = [{ id: 'med_png', mime_type: 'image/png', size_bytes: 100, metadata: { service: 'live', path: '/', viewport: 'phone', format: 'png' } }];
        const media = {
            uploads: [], removed: [],
            async listAll() { return objects.slice(); },
            async download(id) { assert.strictEqual(id, 'med_png'); return png; },
            async uploadPng(o) { this.uploads.push(o); },
            async remove(id) { this.removed.push(id); },
        };
        const dry = await reencode({ media, dryRun: true, encode: async () => webp });
        assert.deepStrictEqual([dry.converted, dry.before, dry.after, dry.freed], [1, 100, 30, 70]);
        assert.strictEqual(media.uploads.length + media.removed.length, 0, 'dry run writes nothing');
        const real = await reencode({ media, dryRun: false, encode: async () => webp });
        assert.strictEqual(real.converted, 1);
        assert.strictEqual(media.uploads.length, 1);
        assert.strictEqual(media.uploads[0].mime, 'image/webp');
        assert.strictEqual(media.uploads[0].metadata.format, 'webp');
        assert.deepStrictEqual(media.removed, ['med_png'], 'the PNG is removed only after the WebP upload');
    })
]);
