'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { scenario, push, test, runTests } = require('./helpers');
const { normalise } = require('../lib/inventory');
const { createFakeHost } = require('./fake-host');
const { main } = require('../lib/cli');

async function cli(host, ...argv) {
    const lines = [];
    const code = await main(argv, { exec: host.exec, out: (s) => lines.push(s), env: {} });
    return { code, out: lines.join('\n') };
}

runTests([
    test('host.example.json is a valid inventory for every service on the host', () => {
        const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'host.example.json'), 'utf8'));
        const inv = normalise(raw);
        // Every service on the host (2026-10-15): Sites retired, and the fourteen added since the first copy of this file.
        assert.deepStrictEqual(Object.keys(inv.services), ['network', 'live', 'media', 'tools', 'community', 'events', 'games', 'host', 'billing', 'chat', 'search', 'sources', 'wiki', 'blog', 'tips', 'vip', 'news', 'reviews', 'deals', 'coupons', 'trade', 'codes', 'ai', 'bot', 'openre',
            'actor', 'food', 'help', 'work', 'quest', 'rent', 'media-hub', 'inventory', 'play', 'zone', 'watch', 'run', 'computer', 'services', 'space',
            'design', 'exchange', 'report', 'vision', 'fun', 'shoes', 'bench', 'cam', 'domains', 'meme', 'surf', 'today', 'tours', 'mail']);
        assert.ok(Object.values(inv.services).filter((s) => s.databases.length).every((s) => s.drill), 'every service with a database has a restore drill');
        assert.strictEqual(inv.services.live.socketUnit, 'openvibe-live.socket');
        assert.strictEqual(inv.services.bot.protected.field, 'protected_sessions');
        assert.deepStrictEqual(inv.services.bot.drain, { policy: 'wait', waitMaxSeconds: 600, pollSeconds: 10, quietChecks: 2, timeoutPolicy: 'continue' });
        assert.ok(!inv.services.live.units.includes('openvibe-live.socket'));
        assert.strictEqual(inv.services.live.protected.url, 'http://127.0.0.1:3000/api/streams');
        // Media: its /api/ready reports ffmpeg recordings, chunked browser recordings, the recordings the
        // database still holds and the uploads in flight in four fields; the probe sums them.
        assert.deepStrictEqual([inv.services.media.protected.kind, inv.services.media.protected.field, inv.services.media.protected.addFields], ['http-json-count', 'recordings_in_progress', ['chunked_recordings_in_progress', 'recordings_untracked_in_progress', 'uploads_in_progress']]);
        // Every service on the host is deployed by a strategy (WS-N task 11): Games by pnpm-build.
        assert.ok(Object.values(inv.services).every((s) => s.managed), 'every service is managed');
        assert.deepStrictEqual(Object.fromEntries(['live', 'tools', 'games', 'openre', 'network'].map((id) => [id, inv.services[id].strategy])), { live: 'release-layout', tools: 'multi-app', games: 'pnpm-build', openre: 'release-layout', network: 'git-checkout' });
        // Live's and OpenRestream's release layouts are root-owned clones (git as root); their services and drills run as ubuntu.
        for (const s of Object.values(inv.services)) assert.strictEqual(s.owner, ['live', 'openre'].includes(s.id) ? 'root' : 'ubuntu', `${s.id} checkout owner`);
        assert.strictEqual(inv.services.live.runAs, 'ubuntu');
        assert.strictEqual(inv.services.openre.runAs, 'ubuntu');
        assert.strictEqual(inv.services.live.repo, '/opt/openvibe.live');
        assert.strictEqual(inv.services.live.codeDir, '/opt/openvibe.live/current');
        assert.strictEqual(inv.services.live.release.git, '/opt/openvibe.live/repo');
        assert.strictEqual(inv.services.openre.release.git, '/opt/openre.stream/repo');
        assert.deepStrictEqual([inv.services.bot.nginx.vhost, inv.services.bot.nginx.repoVhost, inv.services.bot.nginx.installOnDeploy], ['openvibe.bot.conf', 'deploy/nginx/openvibe.bot.conf', true]);
        assert.strictEqual(inv.services.bot.installUnits, true);
        assert.strictEqual(inv.services.bot.enableUnits, true);
        // Mail: the Node API on loopback, Stalwart as an auxiliary unit that a deploy does not restart,
        // the database (Stalwart's data store too) and the message blobs outside the database.
        assert.deepStrictEqual([inv.services.mail.port, inv.services.mail.envFile, inv.services.mail.ready.url], [5250, '/etc/openvibe/mail.env', 'http://127.0.0.1:5250/api/ready']);
        assert.deepStrictEqual(inv.services.mail.units, ['openvibe-mail.service']);
        assert.deepStrictEqual(inv.services.mail.auxiliaryUnits.map(({ unit, restartOn, applyOn }) => ({ unit, restartOn, applyOn })),
            [{ unit: 'openvibe-stalwart.service', restartOn: ['deploy/systemd/openvibe-stalwart.service', 'deploy/systemd/openvibe-stalwart.slice'], applyOn: ['deploy/stalwart/'] }]);
        assert.match(inv.services.mail.auxiliaryUnits[0].applyHint, /render and apply/);
        assert.strictEqual(inv.services.mail.unitSources['openvibe-stalwart.slice'], 'deploy/systemd/openvibe-stalwart.slice');
        assert.deepStrictEqual([inv.services.mail.databases[0].database, inv.services.mail.databases[0].role], ['ov_mail', 'ov_mail']);
        assert.deepStrictEqual(inv.services.mail.objects, [{ name: 'stalwart-blobs', path: '/var/lib/openvibe-stalwart/blobs', verify: false }]);
        assert.deepStrictEqual([inv.services.mail.nginx.vhost, inv.services.mail.nginx.repoVhost, inv.services.mail.nginx.installOnDeploy], ['openvibe.email.conf', 'deploy/nginx/openvibe.email.conf', true]);
        assert.strictEqual(inv.services.mail.drill.supported, false);
        assert.ok(inv.services.mail.lifecycle.shutdown.deadlineSeconds <= 20, 'within openvibe-mail.service TimeoutStopSec');
        const text = JSON.stringify(raw);
        // Token-shaped values only: MAIL_MASK_DOMAIN is a name, not a secret (the old /i "sk_" caught it).
        assert.ok(!/(\bsk_[A-Za-z0-9]{8,}|\bghp_[A-Za-z0-9]{8,}|BEGIN [A-Z ]*PRIVATE KEY|password\s*[:=]\s*\S)/.test(text), 'no secret values in the example');
    }),

    test('the released service manifest is valid against the contracts schema', () => {
        const contracts = require('openvibe-contracts');
        const m = JSON.parse(fs.readFileSync(require.resolve('openvibe-contracts/manifests/services/host.json'), 'utf8'));
        contracts.assertValid('registry.service-manifest', m);
        assert.strictEqual(m.id, 'host');
        assert.ok(m.capabilities.includes('host.catalog.manage'), 'the released manifest includes catalog management');
        assert.deepStrictEqual(require('../STATUS.json').capabilities, ['host.catalog.manage'], 'Host now implements only catalog management');
    }),

    test('as root, an inventory that is not root-owned or is writable by others is refused', async () => {
        const host = scenario();
        host.files.get('/etc/openvibe/host.json').owner = 'ubuntu';
        let r = await host.cli('status');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /must be owned by root/);
        host.files.get('/etc/openvibe/host.json').owner = 'root';
        host.files.get('/etc/openvibe/host.json').mode = 0o666;
        r = await host.cli('status');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /must not be group- or world-writable/);
    }),

    test('inventory validation rejects paths and names that could point a root process somewhere else', () => {
        const base = { owner: 'ubuntu' };
        assert.throws(() => normalise({ services: { x: { ...base, repo: 'opt/x' } } }), /absolute path/);
        assert.throws(() => normalise({ services: { x: { ...base, repo: '/opt/x', nginx: { vhost: '../../etc/passwd' } } } }), /file name/);
        assert.throws(() => normalise({ services: { x: { ...base, repo: '/opt/x', nginx: { skipVhosts: ['../../etc/passwd'] } } } }), /vhost file names/);
        assert.throws(() => normalise({ services: { x: { ...base, repo: '/opt/x', ready: { url: 'http://evil.example/ready' } } } }), /loopback/);
        assert.throws(() => normalise({ services: { x: { ...base, repo: '/opt/x', protected: { kind: 'postgresql-count', database: 'ov_x', sql: 'DELETE FROM vods' } } } }), /SELECT/);
        assert.throws(() => normalise({ services: { x: { ...base, repo: '/opt/x', protected: { kind: 'postgresql-count', database: 'ov_x', sql: 'SELECT 1 AS n', addFields: ['n'] } } } }), /addFields/);
        assert.throws(() => normalise({ services: { x: { ...base, repo: '/opt/x', protected: { kind: 'http-json-count', url: 'http://127.0.0.1:4100/api/ready', field: 'n', addFields: 'n' } } } }), /addFields/);
        assert.throws(() => normalise({ services: { 'X Y': { ...base, repo: '/opt/x' } } }), /service id/);
        assert.throws(() => normalise({ services: { x: { ...base, repo: '/opt/x', unitSources: { 'a.service': '../../etc/shadow' } } } }), /inside the checkout/);
    }),

    test('no inventory, unknown service, unknown command, help', async () => {
        const empty = createFakeHost();
        let r = await cli(empty, 'status');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /no inventory found/);
        const host = scenario();
        r = await host.cli('validate', 'nope');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /unknown service "nope"/);
        r = await host.cli('frobnicate');
        assert.strictEqual(r.code, 1);
        r = await host.cli('--help');
        assert.strictEqual(r.code, 0);
        assert.match(r.out, /ovhost — OpenVibe.Host operator plane/);
        r = await host.cli('releases', '../../etc/x');
        assert.strictEqual(r.code, 1);
        r = await host.cli('deploy', 'live', '--to', '--upload-pack=touch /tmp/x');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /not a sha or ref name/);
        assert.ok(!host.calls.some((c) => c.cmd === 'git' && c.args.some((a) => a.includes('upload-pack'))));
        r = await host.cli('deploy');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /needs a <service>/);
    }),

    test('status covers every service: units, socket, sha, readiness, protected sessions', async () => {
        const host = scenario();
        host.liveStreams = [{ is_live: 1 }];
        host.recording = 2;
        host.units.get('openvibe-events.service').active = 'failed';
        const r = await host.cli('status');
        assert.strictEqual(r.code, 0, r.out);
        // Live and Media declare a database; their fake readiness names no store, so the line ends store=unreported (lib/datastore.js).
        assert.match(r.out, /^live +[0-9a-f]{12} ready +openvibe-live=active socket=active live streams=1 store=unreported$/m);
        assert.match(r.out, /^media .* recordings and uploads in progress=2 store=unreported$/m);
        assert.match(r.out, /^tools .*openvibe-tools=active openvibe-tools-maps=active/m);
        assert.match(r.out, /^events .*NOT READY \(502\)/m);
        assert.match(r.out, /^sites .*\(no units\)/m);
        const json = JSON.parse((await host.cli('status', 'live', '--json')).out);
        assert.strictEqual(json.length, 1);
        assert.strictEqual(json[0].protected.count, 1);
        assert.deepStrictEqual(host.restarts(), [], 'status never restarts anything');
    }),

    test('releases prints the log; an unmanaged service refuses deploy; the releases/current layout is refused', async () => {
        const host = scenario();
        push(host, 'live', { 'server/index.js': 'z();' }, 'z change');
        await host.cli('deploy', 'live');
        const r = await host.cli('releases', 'live');
        assert.match(r.out, /deploy +[0-9a-f]{12} to [0-9a-f]{12} +deployed/);
        const raw = JSON.parse(host.read('/etc/openvibe/host.json'));
        raw.services.events.managed = false;
        raw.services.events.unmanagedReason = 'test';
        host.put('/etc/openvibe/host.json', JSON.stringify(raw), { mode: 0o640 });
        const u = await host.cli('deploy', 'events');
        assert.strictEqual(u.code, 1);
        assert.match(u.out, /not managed by ovhost: test/);
        await host.exec.symlink('/opt/openvibe.media/releases/x', '/opt/openvibe.media/current');
        const rl = await host.cli('deploy', 'media');
        assert.strictEqual(rl.code, 1);
        assert.match(rl.out, /releases\/current layout/);
    }),
]);
