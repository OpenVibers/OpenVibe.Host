'use strict';
/**
 * Live's media plane as a pinned auxiliary unit (docs/live-media-plane.md) against the fake host: `ovhost install
 * live-media` and its dry run, a second run that changes nothing, and Live's pruning, which never removes the release
 * the pinned link names or the one the plane's process runs from, whatever its age.
 */
const assert = require('assert');
const { test, runTests } = require('./helpers');
const { liveHost, SECRET } = require('./strategy-hosts');
const { normalise } = require('../lib/inventory');

const LINK = '/opt/openvibe.live/media-plane';
const UNIT = '/etc/systemd/system/openvibe-live-media.service';
const DROPIN = '/etc/systemd/system/openvibe-live.service.d/media-plane.conf';
const ASR = '/opt/openvibe.live/shared/data/asr';
const PLANE_UNIT = '[Service]\nUser=ubuntu\nWorkingDirectory=/opt/openvibe.live/media-plane\nExecStart=/usr/bin/env node /opt/openvibe.live/media-plane/server/media-plane/server.js\nRuntimeDirectory=openvibe-live-media\nProtectSystem=strict\nReadWritePaths=/opt/openvibe.live/shared/data/asr\n';
const PLANE_DROPIN = '[Unit]\nWants=openvibe-live-media.service\n[Service]\nReadWritePaths=/run/openvibe-live-media\n';
const PINNED = {
    unit: 'openvibe-live-media.service',
    pinned: {
        name: 'live-media',
        link: LINK,
        unitFile: 'deploy/systemd/media-plane/openvibe-live-media.service.example',
        dropIns: { 'openvibe-live.service.d/media-plane.conf': 'deploy/systemd/media-plane/openvibe-live.service.d-media-plane.conf.example' },
        secret: 'LIVE_MEDIA_PLANE_SECRET',
        env: { LIVE_MEDIA_PLANE_SOCKET: '/run/openvibe-live-media/plane.sock' },
    },
};

/** Live with the plane declared, its examples in the release, and the plane's unit unknown to systemd. */
async function planeHost() {
    const host = await liveHost({ auxiliaryUnits: [PINNED] });
    host.push({ 'deploy/systemd/media-plane/openvibe-live-media.service.example': PLANE_UNIT, 'deploy/systemd/media-plane/openvibe-live.service.d-media-plane.conf.example': PLANE_DROPIN, 'server/media-plane/server.js': 'plane();' }, 'media plane examples');
    assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
    host.put('/etc/openvibe/live.env', `JWT_SECRET=${SECRET}\nLIVE_MEDIA_PLANE_SECRET=\n`, { mode: 0o600 });
    host.addUnit('openvibe-live-media.service', { load: 'not-found', active: 'inactive', sub: 'dead', mainPid: 7100, unitFileState: 'disabled' });
    host.calls.length = 0;
    return host;
}

const writes = (host) => host.calls.filter((c) => ['install', 'mv', 'ln'].includes(c.cmd) || (c.cmd === 'systemctl' && ['enable', 'start', 'restart', 'daemon-reload'].includes(c.args[0])));

runTests([
    test('install live-media --dry-run lists every step and changes nothing', async () => {
        const host = await planeHost();
        const env = host.read('/etc/openvibe/live.env');
        const r = await host.cli('install', 'live-media', '--dry-run');
        assert.strictEqual(r.code, 0, r.out);
        for (const re of [/would +link \/opt\/openvibe\.live\/media-plane -> \d{8}-\d{6}-[0-9a-f]{8}/, /would +make \/opt\/openvibe\.live\/shared\/data\/asr \(owner ubuntu\)/, /would +add LIVE_MEDIA_PLANE_SECRET to \/etc\/openvibe\/live\.env \(made here, never shown\)/, /would +add LIVE_MEDIA_PLANE_SOCKET=\/run\/openvibe-live-media\/plane\.sock/, /would +write \/etc\/systemd\/system\/openvibe-live-media\.service/, /would +write \/etc\/systemd\/system\/openvibe-live\.service\.d\/media-plane\.conf/, /would +enable openvibe-live-media\.service/, /would +start openvibe-live-media\.service/, /dry run, nothing changed/]) assert.match(r.out, re);
        assert.deepStrictEqual(writes(host), []);
        assert.strictEqual(host.read('/etc/openvibe/live.env'), env);
        assert.strictEqual(await host.exec.readlink(LINK), null);
        assert.strictEqual(host.read(UNIT), null);
    }),

    test('install live-media: link, spool, secret, unit and drop-in, enabled and started; Live and its switch untouched; again changes nothing', async () => {
        const host = await planeHost();
        const current = host.current();
        const r = await host.cli('install', 'live-media');
        assert.strictEqual(r.code, 0, r.out);
        assert.strictEqual(host.resolve(LINK), host.releaseDir(current), 'pinned to the release current names');
        assert.strictEqual(host.read(UNIT), PLANE_UNIT);
        assert.strictEqual(host.read(DROPIN), PLANE_DROPIN);
        const spool = await host.exec.stat(ASR);
        assert.ok(spool && spool.isDir && spool.owner === 'ubuntu', 'the directory the unit writes exists, the service user\'s');
        const env = host.read('/etc/openvibe/live.env');
        const secret = /^LIVE_MEDIA_PLANE_SECRET=([0-9a-f]+)$/m.exec(env);
        assert.ok(secret && secret[1].length === 64, 'a 32-byte secret replaces the empty line');
        assert.strictEqual(env.match(/LIVE_MEDIA_PLANE_SECRET=/g).length, 1);
        assert.match(env, new RegExp(`^JWT_SECRET=${SECRET}$`, 'm'), 'the other lines stay');
        assert.match(env, /^LIVE_MEDIA_PLANE_SOCKET=\/run\/openvibe-live-media\/plane\.sock$/m);
        assert.doesNotMatch(env, /^LIVE_MEDIA_PLANE=/m, 'the switch is the operator\'s');
        assert.strictEqual((await host.exec.stat('/etc/openvibe/live.env')).mode, 0o600);
        assert.ok(!r.out.includes(secret[1]) && !r.out.includes(SECRET), 'no secret printed');
        const calls = writes(host).filter((c) => c.cmd === 'systemctl').map((c) => c.args.join(' '));
        assert.deepStrictEqual(calls, ['daemon-reload', 'enable openvibe-live-media.service', 'start openvibe-live-media.service', 'daemon-reload']);
        assert.deepStrictEqual(host.restarts(), [], 'nothing restarted: not Live, not the plane');
        assert.match(r.out, /openvibe-live\.service reads its drop-in at its next restart/);
        assert.match(r.out, /live-media: installed from \d{8}-\d{6}-[0-9a-f]{8}/);

        // Again: the plane runs and is enabled (systemd's answer), everything is in place: nothing changes.
        Object.assign(host.units.get('openvibe-live-media.service'), { load: 'loaded', active: 'active', sub: 'running' });
        host.calls.length = 0;
        const again = await host.cli('install', 'live-media');
        assert.strictEqual(again.code, 0, again.out);
        assert.match(again.out, /installed already, nothing changed/);
        assert.deepStrictEqual(writes(host), []);
        assert.strictEqual(host.read('/etc/openvibe/live.env'), env, 'the secret is made once');
        const json = JSON.parse((await host.cli('install', 'live-media', '--json')).out);
        assert.strictEqual(json.changed, false);
        assert.ok(!JSON.stringify(json).includes(secret[1]));
    }),

    test('install refuses an unknown name, a release without the examples, and a non-root run', async () => {
        const host = await planeHost();
        let r = await host.cli('install', 'live-plane');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /nothing named "live-plane" to install \(the inventory's pinned auxiliary units: live-media\)/);
        const bare = await liveHost({ auxiliaryUnits: [PINNED] });
        r = await bare.cli('install', 'live-media');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /has no deploy\/systemd\/media-plane\/openvibe-live-media\.service\.example/);
        assert.strictEqual(await bare.exec.readlink(LINK), null, 'nothing was done');
        host.exec.isRoot = async () => false;
        r = await host.cli('install', 'live-media');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /must run as root/);
    }),

    test('a plane that does not start leaves Live\'s drop-in unwritten (its ReadWritePaths= would keep Live from starting)', async () => {
        const host = await planeHost();
        const run = host.exec.run;
        host.exec.run = async (cmd, args, opts) => (cmd === 'systemctl' && args[0] === 'start' ? { code: 1, stdout: '', stderr: 'Job failed.' } : run(cmd, args, opts));
        const r = await host.cli('install', 'live-media');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /systemctl start openvibe-live-media\.service failed: Job failed\. .*the service's drop-in was not written/);
        assert.strictEqual(host.read(DROPIN), null);
        assert.strictEqual(host.read(UNIT), PLANE_UNIT);
        assert.deepStrictEqual(host.restarts(), []);
    }),

    test('pruning never removes the pinned release, nor the one the plane still runs from, whatever their age', async () => {
        const host = await planeHost();
        assert.strictEqual((await host.cli('install', 'live-media')).code, 0);
        const pinned = host.current();
        const plane = host.units.get('openvibe-live-media.service');
        Object.assign(plane, { load: 'loaded', active: 'active', sub: 'running' });
        host.procCwd.set(plane.mainPid, host.releaseDir(pinned));
        for (let i = 1; i <= 5; i++) {
            host.exec.sleep(1000);
            host.push({ 'server/index.js': `v${i}();` }, `v${i}`);
            assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
        }
        let ids = await host.releaseIds();
        assert.ok(ids.includes(pinned), `the pinned release stays (${ids.join(' ')})`);
        assert.strictEqual(ids.length, 4, 'keep (3) plus the pinned one');
        assert.deepStrictEqual(host.restarts().filter((u) => u !== 'openvibe-live.service'), [], 'a Live deploy never restarts the plane');

        // The link moves on (an update); the plane has not restarted yet, so its old release still stays.
        const next = host.current();
        await host.exec.removeFile(LINK);
        await host.exec.symlink(host.releaseDir(next), LINK);
        for (let i = 6; i <= 9; i++) {
            host.exec.sleep(1000);
            host.push({ 'server/index.js': `v${i}();` }, `v${i}`);
            assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
        }
        ids = await host.releaseIds();
        assert.ok(ids.includes(pinned), 'the plane\'s process still runs from it (/proc/<pid>/cwd)');
        assert.ok(ids.includes(next), 'the link names it');
        // Once the plane runs from the linked release, the old one is pruned like any other.
        host.procCwd.set(plane.mainPid, host.releaseDir(next));
        host.exec.sleep(1000);
        host.push({ 'server/index.js': 'v10();' }, 'v10');
        assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
        ids = await host.releaseIds();
        assert.ok(!ids.includes(pinned) && ids.includes(next), ids.join(' '));
    }),

    test('the inventory refuses a pinned link outside the service, current itself, and a unitSources entry for it', () => {
        const entry = (pinned, extra = {}) => ({ services: { live: { repo: '/opt/openvibe.live', owner: 'root', strategy: 'release-layout', units: ['openvibe-live.service'], auxiliaryUnits: [{ ...PINNED, pinned: { ...PINNED.pinned, ...pinned } }], ...extra } } });
        assert.throws(() => normalise(entry({ link: '/opt/other/media-plane' })), /pinned\.link must be a link in \/opt\/openvibe\.live other than current/);
        assert.throws(() => normalise(entry({ link: '/opt/openvibe.live/current' })), /other than current/);
        assert.throws(() => normalise(entry({}, { unitSources: { 'openvibe-live-media.service': 'x.service' } })), /installed by ovhost install live-media/);
        assert.throws(() => normalise(entry({ env: { LIVE_MEDIA_PLANE_SECRET: 'x' } })), /env\.LIVE_MEDIA_PLANE_SECRET must be/);
        assert.strictEqual(normalise(entry({})).services.live.auxiliaryUnits[0].pinned.name, 'live-media');
    }),
]);
