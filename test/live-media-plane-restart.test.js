'use strict';
/**
 * Live's media plane after its install (docs/live-media-plane.md), against the fake host: `ovhost restart live-media`
 * (the look, the wait, PROTOCOL, the link and the restart in one step, the look again, the way back), the plane in
 * `ovhost status`, and a Live deploy that does not wait for the streams the plane carries (skipMediaPlaneStreams).
 */
const assert = require('assert');
const path = require('path');
const { test, runTests } = require('./helpers');
const { liveHost, liveEntry } = require('./strategy-hosts');
const { normalise } = require('../lib/inventory');

const LINK = '/opt/openvibe.live/media-plane';
const PLANE = 'openvibe-live-media.service';
const LOOK = 'scripts/media-plane-look.js';
const PINNED = {
    unit: PLANE,
    pinned: {
        name: 'live-media',
        link: LINK,
        unitFile: 'deploy/systemd/media-plane/openvibe-live-media.service.example',
        dropIns: { 'openvibe-live.service.d/media-plane.conf': 'deploy/systemd/media-plane/openvibe-live.service.d-media-plane.conf.example' },
        secret: 'LIVE_MEDIA_PLANE_SECRET',
        protocolFile: 'server/media-plane/client.js',
        env: { LIVE_MEDIA_PLANE_SOCKET: '/run/openvibe-live-media/plane.sock' },
    },
};
const FILES = {
    'deploy/systemd/media-plane/openvibe-live-media.service.example': '[Service]\nUser=ubuntu\nWorkingDirectory=/opt/openvibe.live/media-plane\nRuntimeDirectory=openvibe-live-media\n',
    'deploy/systemd/media-plane/openvibe-live.service.d-media-plane.conf.example': '[Unit]\nWants=openvibe-live-media.service\n',
    'server/media-plane/client.js': 'const PROTOCOL = 1;   // the wire\nmodule.exports = { PROTOCOL };\n',
    [LOOK]: 'look();',
};

/**
 * Live with the plane installed and running on release R1, Live on R2 (current). `host.plane` is what the plane's
 * look answers (`rooms` may be a list, one per look); a restart of the plane runs the release the link names, and Live
 * attaches when `attaches`. /api/ready carries media_plane as Live's openvibe-shared readiness writes it.
 */
async function planeHost({ entry = {} } = {}) {
    const host = await liveHost({ auxiliaryUnits: [PINNED], ...entry });
    host.push(FILES, 'media plane');
    assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
    host.put('/etc/openvibe/live.env', 'JWT_SECRET=x\n', { mode: 0o600 });
    host.addUnit(PLANE, { load: 'not-found', active: 'inactive', sub: 'dead', mainPid: 7100, unitFileState: 'disabled' });
    assert.strictEqual((await host.cli('install', 'live-media')).code, 0);
    Object.assign(host.units.get(PLANE), { load: 'loaded', active: 'active', sub: 'running', unitFileState: 'enabled' });
    const r1 = host.current();
    host.push({ 'server/index.js': 'two();' }, 'two');
    assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
    host.plane = { up: true, release: r1, attached: true, rooms: 0, attaches: true, looks: [], switch: 'on', streams: null };
    const onRestart = host.onRestart;
    host.onRestart = (unit, u) => {
        if (unit !== PLANE) return onRestart(unit, u);
        Object.assign(host.plane, { release: path.basename(host.resolve(LINK)), attached: host.plane.attaches, rooms: 0 });
    };
    host.onSystemdRun = (spec) => {
        if (!spec.argv.some((a) => a.endsWith(LOOK))) return undefined;
        const p = host.plane;
        p.looks.push(spec);
        if (p.broken) return { code: 1, stdout: '', stderr: "Error: Cannot find module '../server/media-plane/client'" };
        if (!p.up) return { code: 2, stdout: '', stderr: 'no media plane at /run/openvibe-live-media/plane.sock: ECONNREFUSED' };
        const rooms = Array.isArray(p.rooms) ? (p.rooms.length > 1 ? p.rooms.shift() : p.rooms[0]) : p.rooms;
        return { code: rooms ? 1 : 0, stdout: `${JSON.stringify({ protocol: 1, release: p.release, startedAt: 'x', can: ['plain'], attached: p.attached, rooms, held: {}, sending: rooms, idle: !rooms })}\n` };
    };
    const ready = host.readyFor('openvibe-live.service');
    host.http.set('http://127.0.0.1:3000/api/ready', () => {
        const r = ready();
        if (r.status !== 200) return r;
        const p = host.plane;
        const detail = p.switch === 'off' ? { switch: 'off', streams: { live: 0 } } : { switch: p.switch, attached: p.attached, since: 'x', ...(p.attached ? {} : { reason: 'not_running' }), streams: p.streams || { plane: 0, live: 0 } };
        const check = p.switch === 'off' ? { status: 'skipped', reason: 'switch off', detail } : { status: p.attached ? 'ok' : 'fail', detail };
        return { status: 200, body: { ...r.body, service: 'live', checks: p.noPlaneCheck ? {} : { media_plane: check } } };
    });
    host.r1 = r1;
    host.calls.length = 0;
    return host;
}

const planeRestarts = (host) => host.restarts().filter((u) => u === PLANE).length;

runTests([
    test('restart live-media: somebody on the plane is refused without --wait-idle; with it, it waits (how many, once a minute) and restarts only after two idle looks in a row', async () => {
        const host = await planeHost();
        const r2 = host.current();
        host.plane.rooms = 2;
        let r = await host.cli('restart', 'live-media');
        assert.strictEqual(r.code, 5, r.out);
        assert.match(r.out, /2 stream\(s\) on the media plane; nothing was restarted\. --wait-idle waits/);
        assert.strictEqual(path.basename(host.resolve(LINK)), host.r1);
        assert.strictEqual(planeRestarts(host), 0);

        // 2, 2, then idle, then somebody goes live between that look and the restart, then idle twice.
        host.plane.rooms = [2, 2, 0, 1, 0, 0];
        const t0 = host.exec.now();
        r = await host.cli('restart', 'live-media', '--wait-idle');
        assert.strictEqual(r.code, 0, r.out);
        assert.strictEqual(r.out.match(/2 stream\(s\) on the media plane; waiting/g).length, 2);
        assert.match(r.out, /1 stream\(s\) on the media plane; waiting/, 'the one who went live after an idle look is waited for');
        assert.match(r.out, new RegExp(`live-media: restarted on ${r2} \\(was ${host.r1}\\), Live attached`));
        assert.strictEqual(path.basename(host.resolve(LINK)), r2);
        assert.strictEqual(planeRestarts(host), 1, 'one restart, after the last idle look');
        assert.ok(!host.restarts().includes('openvibe-live.service'), 'Live is not restarted');
        assert.ok(host.exec.now() - t0 >= 5 * 60_000, 'a look a minute');
        const spec = host.plane.looks[0];
        assert.strictEqual(spec.uid, 'ubuntu');
        assert.deepStrictEqual(spec.envFiles, ['/etc/openvibe/live.env']);
        assert.ok(spec.argv.includes('--idle') && spec.argv.includes('--json'));
        assert.strictEqual(host.read('/var/lib/openvibe-host/locks/live.lock'), null, 'Live\'s lock is let go');
    }),

    test('restart live-media: the target\'s PROTOCOL must be the running Live\'s; --to names a release; root and the lock', async () => {
        const host = await planeHost();
        host.push({ 'server/media-plane/client.js': 'const PROTOCOL = 2;\nmodule.exports = { PROTOCOL };\n' }, 'protocol 2');
        assert.strictEqual((await host.cli('deploy', 'live', '--restart')).code, 0);
        host.calls.length = 0;
        let r = await host.cli('restart', 'live-media', '--to', host.r1);
        assert.strictEqual(r.code, 2, r.out);
        assert.match(r.out, new RegExp(`release ${host.r1} speaks protocol 1, live's the running release \\(${host.current()}\\) 2: live would refuse the plane`));
        assert.strictEqual(planeRestarts(host), 0);
        assert.strictEqual(host.plane.looks.length, 0, 'refused before any look');
        r = await host.cli('restart', 'live-media', '--to', '../../etc');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /is not a release in/);
        host.put('/var/lib/openvibe-host/locks/live.lock', JSON.stringify({ pid: 4242, at: 'x' }));
        host.alivePids.add(4242);
        r = await host.cli('restart', 'live-media');
        assert.strictEqual(r.code, 1);
        assert.match(r.out, /another ovhost operation on live is running/);
        host.exec.isRoot = async () => false;
        assert.match((await host.cli('restart', 'live-media')).out, /must run as root/);
        assert.strictEqual(planeRestarts(host), 0);
    }),

    test('restart live-media: a look that fails counts as somebody on the plane: refused, waited on until it gives up, or dropped with --force', async () => {
        const host = await planeHost();
        host.plane.broken = true;
        let r = await host.cli('restart', 'live-media');
        assert.strictEqual(r.code, 5, r.out);
        assert.match(r.out, /the look gave no answer \(exit 1: Error: Cannot find module.*\): counted as somebody on the plane; nothing was restarted/);
        r = await host.cli('restart', 'live-media', '--wait-idle');
        assert.strictEqual(r.code, 5, r.out);
        assert.match(r.out, /gave up, nothing was restarted/);
        assert.strictEqual(planeRestarts(host), 0);
        assert.strictEqual(path.basename(host.resolve(LINK)), host.r1);

        host.plane.broken = false;
        host.plane.rooms = 3;
        r = await host.cli('restart', 'live-media', '--force');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /!!! --force: 3 stream\(s\) on the media plane WILL BE DROPPED/);
        assert.strictEqual(planeRestarts(host), 1);
    }),

    test('restart live-media: no attach within 30 s, or a failed start, puts the old link back and restarts it (exit 3); a failed way back is exit 4', async () => {
        const host = await planeHost();
        host.plane.attaches = false;
        const onRestart = host.onRestart;
        host.onRestart = (unit, u) => { onRestart(unit, u); if (unit === PLANE && host.plane.release === host.r1) host.plane.attached = true; };
        let r = await host.cli('restart', 'live-media');
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, new RegExp(`live did not attach within 30 s; ${LINK} is back on ${host.r1} and ${PLANE} restarted from it`));
        assert.strictEqual(path.basename(host.resolve(LINK)), host.r1);
        assert.strictEqual(planeRestarts(host), 2);
        assert.ok(host.plane.looks.length >= 15, 'looked every 2 s for 30 s');

        // With the switch off nothing attaches, and nothing is waited for.
        host.plane.switch = 'off';
        host.calls.length = 0;
        r = await host.cli('restart', 'live-media');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /switch is off, so nothing attaches/);
        assert.strictEqual(path.basename(host.resolve(LINK)), host.current());

        // A start that fails, and then one that fails again on the way back.
        const run = host.exec.run;
        let fails = 1;
        host.exec.run = async (cmd, args, opts) => (cmd === 'systemctl' && args[0] === 'restart' && args[1] === PLANE && fails-- > 0 ? { code: 1, stdout: '', stderr: 'Job failed.' } : run(cmd, args, opts));
        r = await host.cli('restart', 'live-media', '--to', host.r1);
        assert.strictEqual(r.code, 3, r.out);
        assert.match(r.out, /systemctl restart openvibe-live-media\.service failed: Job failed\.; .* is back on/);
        assert.strictEqual(path.basename(host.resolve(LINK)), host.current());
        fails = 2;
        r = await host.cli('restart', 'live-media', '--to', host.r1);
        assert.strictEqual(r.code, 4, r.out);
        assert.match(r.out, /MANUAL INTERVENTION/);
    }),

    test('status live shows the plane: release, idle or how many streams, attached; away while the switch is on is a warning, not a failure', async () => {
        const host = await planeHost();
        let r = await host.cli('status', 'live', '--json');
        assert.strictEqual(r.code, 0, r.out);
        const plane = JSON.parse(r.out)[0].auxiliary.find((a) => a.unit === PLANE).plane;
        assert.deepStrictEqual({ release: plane.release, link: plane.link, idle: plane.idle, streams: plane.streams, attached: plane.attached, switch: plane.switch, warning: plane.warning }, { release: host.r1, link: host.r1, idle: true, streams: 0, attached: true, switch: 'on', warning: null });
        host.plane.rooms = 3;
        r = await host.cli('status', 'live');
        assert.match(r.out, new RegExp(`media plane active, release ${host.r1}, 3 stream\\(s\\) on it, Live attached, switch on`));

        Object.assign(host.units.get(PLANE), { active: 'failed', sub: 'failed' });
        Object.assign(host.plane, { up: false, attached: false });
        r = await host.cli('status', 'live');
        assert.strictEqual(r.code, 0);
        assert.match(r.out, /media plane failed, link \d{8}-\d{6}-[0-9a-f]{8}, Live not attached, switch on\n +warning: the media plane is away \(not_running\) while LIVE_MEDIA_PLANE is on: new streams run on live's own worker/);
    }),

    test('deploy live with skipMediaPlaneStreams waits only for streams off the plane; off (the default), or when the answers disagree or one is missing, it counts everybody', async () => {
        const protectedOn = { ...liveEntry().protected, skipMediaPlaneStreams: true };
        let n = 0;
        const attempt = async (host, plane, live, extra = {}) => {
            host.liveStreams = [{ is_live: true }, { is_live: true }, { is_live: true }];
            Object.assign(host.plane, { streams: { plane, live }, ...extra });
            host.push({ 'server/index.js': `v${++n}();` }, `v${n}`);
            return host.cli('deploy', 'live');
        };
        const off = await planeHost();
        let r = await attempt(off, 3, 0);
        assert.strictEqual(r.code, 5, `off by default: everybody counts\n${r.out}`);
        assert.match(r.out, /3 live streams/);

        const on = await planeHost({ entry: { protected: protectedOn } });
        r = await attempt(on, 3, 0);
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /3 live streams on the media plane: a restart of live does not cut them/);
        r = await attempt(on, 2, 0);
        assert.strictEqual(r.code, 5, 'one RTMP stream on Live\'s own worker is waited for');
        assert.match(r.out, /1 live streams — refusing/);
        for (const [plane, live, extra, why] of [[3, 1, {}, 'more than the list has'], [3, null, {}, 'no count for Live\'s worker'], [3, 0, { noPlaneCheck: true }, 'no media_plane'], [3, 0, { switch: 'off' }, 'switch off']]) {
            r = await attempt(on, plane, live, extra);
            assert.strictEqual(r.code, 5, `${why}: everybody counts\n${r.out}`);
            assert.match(r.out, /3 live streams — refusing/, why);
            Object.assign(on.plane, { noPlaneCheck: false, switch: 'on' });
        }
        assert.throws(() => normalise({ services: { live: { ...liveEntry(), protected: { ...protectedOn, skipMediaPlaneStreams: 'yes' } } } }), /skipMediaPlaneStreams must be true or false/);
    }),
]);
