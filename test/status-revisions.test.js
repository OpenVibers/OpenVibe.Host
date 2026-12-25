'use strict';
/**
 * `ovhost status` keeps its facts apart: the commit the code on disk holds and the release (artifact) it sits in,
 * read as one release; the openvibe-* pins that code locks and what is installed beside it; the release each
 * process was verifiably started from (/proc/<pid>/cwd); and the release the descriptor (/release.json) names.
 * A stopped, failed or starting service has no verified process, and a descriptor that is missing, malformed,
 * about another service or unknown names nothing.
 */
const assert = require('assert');
const path = require('path');
const { scenario, test, runTests } = require('./helpers');
const { liveHost } = require('./strategy-hosts');

const lockOf = (packages, extra = {}) => JSON.stringify({ lockfileVersion: 3, ...extra, packages: { '': { name: 'openvibe-live' }, ...packages } });
const LOCK = lockOf({
    'node_modules/openvibe-contracts': { version: '0.484.0' },
    'node_modules/openvibe-shared': { version: '4.486.0' },
    'node_modules/openvibe-shared/node_modules/openvibe-sdk': { version: '0.1.0' }, // nested: not a pin
    'node_modules/express': { version: '4.21.0' },
});
const installed = (host, dir, name, version) => host.put(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));

const statusJson = async (host, ...ids) => {
    const r = await host.cli('status', ...ids, '--json');
    assert.strictEqual(r.code, 0, r.out);
    return Object.fromEntries(JSON.parse(r.out).map((row) => [row.service, row.revisions]));
};

// Every exec call that could change the host fails the test: status is read-only.
function forbidMutation(host) {
    for (const m of ['writeFile', 'writeStream', 'appendFile', 'removeFile', 'symlink', 'mkdir', 'createExclusive', 'kill', 'psql', 'request', 'acquireDeployLock']) {
        host.exec[m] = async () => { throw new Error(`status called exec.${m}`); };
    }
}

// Live's real descriptor: the release is the directory `current` names, rebuilt when it moves, with no restart.
function liveDescriptor(host, body = null) {
    host.http.set('http://127.0.0.1:3000/release.json', () => body || { status: 200, body: { service: 'live', release: host.current().split('-').pop() } });
}

async function relink(host, dir) {
    const link = host.inv.services.live.release.current;
    await host.exec.removeFile(link);
    await host.exec.symlink(dir, link);
}

runTests([
    test('in place: code sha, locked and installed pins apart, the process unverified, no descriptor declared', async () => {
        const host = scenario();
        host.put('/opt/openvibe.live/package-lock.json', LOCK);
        installed(host, '/opt/openvibe.live', 'openvibe-contracts', '0.484.0');
        installed(host, '/opt/openvibe.live', 'openvibe-shared', '4.486.0');
        forbidMutation(host);
        const { live } = await statusJson(host, 'live');
        assert.match(live.code, /^[0-9a-f]{40}$/);
        assert.strictEqual(live.artifact, null);
        assert.deepStrictEqual(live.pins, {
            'openvibe-contracts': { locked: '0.484.0', installed: '0.484.0', optional: false, state: 'installed' },
            'openvibe-shared': { locked: '4.486.0', installed: '4.486.0', optional: false, state: 'installed' },
        });
        assert.strictEqual(live.runtime, 'running');
        assert.strictEqual(live.process.state, 'unverified', 'an in-place checkout cannot name the commit its process runs');
        assert.strictEqual(live.manifest.state, 'not declared');
        assert.strictEqual(live.manifest.release, null);
        const muts = host.calls.filter((c) => (c.cmd === 'systemctl' && !['show', 'is-active', 'list-units', 'list-unit-files'].includes(c.args[0])) || (c.cmd === 'git' && /fetch|checkout|reset|pull|worktree/.test(c.args.join(' '))));
        assert.deepStrictEqual(muts, []);
    }),

    test('a service with no units has no runtime; a missing lockfile is unknown, not empty', async () => {
        const host = scenario();
        await host.exec.removeFile('/opt/openvibe.sites/package-lock.json');
        const { sites } = await statusJson(host, 'sites');
        assert.strictEqual(sites.runtime, 'none');
        assert.strictEqual(sites.process.state, 'no runtime');
        assert.strictEqual(sites.manifest.release, null);
        assert.strictEqual(sites.pins, null);
        assert.strictEqual(sites.pinsError, 'no package-lock.json');
    }),

    // Point 3: a broken or unsupported lockfile is unknown, never "none"; a readable one without pins is empty.
    test('pins: broken, unsupported and pin-less lockfiles are unknown, unknown and empty, each apart', async () => {
        const host = scenario();
        const cases = [
            ['null', /not an object/],
            ['[]', /not an object/],
            ['{"lockfileVersion":1,"dependencies":{"openvibe-shared":{"version":"4.486.0"}}}', /lockfileVersion 1 is not supported/],
            ['{"name":"openvibe-live"}', /lockfileVersion missing is not supported/],
            ['{"lockfileVersion":3}', /no packages map/],
            ['{"lockfileVersion":3,"packages":[]}', /no packages map/],
            ['{not json', /not JSON/],
        ];
        for (const [text, why] of cases) {
            host.put('/opt/openvibe.live/package-lock.json', text);
            const { live } = await statusJson(host, 'live');
            assert.strictEqual(live.pins, null, `${text}: unknown, not "none"`);
            assert.match(live.pinsError, why, text);
            assert.match((await host.cli('status', 'live')).out, /pins unknown \(/, text);
        }
        host.put('/opt/openvibe.live/package-lock.json', lockOf({ 'node_modules/express': { version: '4.21.0' } }));
        const { live } = await statusJson(host, 'live');
        assert.deepStrictEqual(live.pins, {}, 'a readable lockfile that locks no openvibe-* package');
        assert.strictEqual(live.pinsError, null);
        assert.match((await host.cli('status', 'live')).out, / pins none$/m);
    }),

    // Point 3: what the lockfile locks is not what is installed.
    test('pins: an optional pin that is not installed, an installed version that differs and an unreadable one are told apart', async () => {
        const host = scenario();
        const dir = '/opt/openvibe.live';
        host.put(path.join(dir, 'package-lock.json'), lockOf({
            'node_modules/openvibe-shared': { version: '4.486.0' },
            'node_modules/openvibe-sdk': { version: '0.237.0', optional: true },
            'node_modules/openvibe-contracts': { version: '0.487.0' },
            'node_modules/openvibe-publishing': { version: '1.2.0' },
            'node_modules/openvibe-ui': { resolved: '../ui', link: true },
        }));
        await host.exec.removeFile(path.join(dir, 'node_modules/openvibe-sdk/package.json')); // locked, optional, not installed
        installed(host, dir, 'openvibe-shared', '4.486.0');
        installed(host, dir, 'openvibe-contracts', '0.485.0');
        host.put(path.join(dir, 'node_modules/openvibe-publishing/package.json'), '{broken');
        installed(host, dir, 'openvibe-ui', '2.0.0');
        const { live } = await statusJson(host, 'live');
        assert.deepStrictEqual(live.pins['openvibe-shared'], { locked: '4.486.0', installed: '4.486.0', optional: false, state: 'installed' });
        assert.deepStrictEqual(live.pins['openvibe-sdk'], { locked: '0.237.0', installed: null, optional: true, state: 'not installed' });
        assert.deepStrictEqual(live.pins['openvibe-contracts'], { locked: '0.487.0', installed: '0.485.0', optional: false, state: 'differs' });
        assert.strictEqual(live.pins['openvibe-publishing'].state, 'unknown');
        assert.strictEqual(live.pins['openvibe-publishing'].installed, null);
        assert.strictEqual(live.pins['openvibe-ui'].state, 'unknown');
        assert.strictEqual(live.pins['openvibe-ui'].locked, null);
        const out = (await host.cli('status', 'live')).out;
        assert.match(out, /shared 4\.486\.0/);
        assert.match(out, /sdk 0\.237\.0 NOT INSTALLED \(optional\)/);
        assert.match(out, /contracts locked 0\.487\.0 INSTALLED 0\.485\.0/);
        assert.match(out, /publishing unknown \(its package\.json is not JSON\)/);
    }),

    // Point 1: starting is not stopped.
    test('runtime: starting, failed and stopped are told apart; only a running service is asked for its descriptor', async () => {
        const host = await liveHost();
        forbidMutation(host);
        const u = host.units.get('openvibe-live.service');
        u.active = 'activating';
        let { live } = await statusJson(host, 'live');
        assert.strictEqual(live.runtime, 'starting');
        assert.strictEqual(live.process.state, 'starting');
        assert.strictEqual(live.manifest.state, 'not asked (starting)');
        u.active = 'failed';
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.runtime, 'failed');
        assert.strictEqual(live.process.state, 'no process');
        u.active = 'inactive';
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.runtime, 'stopped');
        assert.strictEqual(live.process.state, 'no process');
        assert.strictEqual(live.manifest.state, 'not asked (stopped)');
        assert.strictEqual(live.code, host.currentSha(), 'the code on disk is still reported');
        assert.ok(!host.calls.some((c) => c.cmd === 'curl' && /release\.json/.test(c.args[0])), 'a service that is not running is not asked');
    }),

    test('release layout: artifact, code, the verified process and the descriptor are separate', async () => {
        const host = await liveHost();
        liveDescriptor(host);
        forbidMutation(host);
        const { live } = await statusJson(host, 'live');
        assert.strictEqual(live.artifact, host.firstRelease);
        assert.strictEqual(live.code, host.currentSha());
        assert.strictEqual(live.process.state, 'verified');
        assert.strictEqual(live.process.release, host.firstRelease);
        assert.strictEqual(live.process.sha, host.currentSha());
        assert.deepStrictEqual(live.manifest, { state: 'named', release: host.currentSha().slice(0, 8), matchesCode: true, reason: null });
        const text = await host.cli('status', 'live');
        assert.match(text.out, new RegExp(`code ${host.currentSha().slice(0, 12)} release ${host.firstRelease} · runtime running · process ${host.firstRelease} verified · descriptor ${host.currentSha().slice(0, 8)} · pins`));
    }),

    // Point 1: a static-only switch moves the descriptor but not the process.
    test('a static-only switch: the descriptor names the new release, the process still runs the old one', async () => {
        const host = await liveHost();
        liveDescriptor(host);
        const old = host.currentSha();
        host.push({ 'public/app.js': 'app(2);' }, 'static change');
        const r = await host.cli('deploy', 'live');
        assert.strictEqual(r.code, 0, r.out);
        assert.notStrictEqual(host.currentSha(), old);
        assert.strictEqual(host.units.get('openvibe-live.service').runningSha, old, 'no restart');
        forbidMutation(host);
        const { live } = await statusJson(host, 'live');
        assert.strictEqual(live.code, host.currentSha());
        assert.strictEqual(live.manifest.state, 'named');
        assert.strictEqual(live.manifest.matchesCode, true, 'the descriptor follows `current`');
        assert.strictEqual(live.process.state, 'differs', 'the descriptor is no proof the process runs the code on disk');
        assert.strictEqual(live.process.release, host.firstRelease);
        assert.strictEqual(live.process.sha, old);
        assert.match((await host.cli('status', 'live')).out, new RegExp(`process ${host.firstRelease} DIFFERS FROM CODE · descriptor ${host.currentSha().slice(0, 8)} ·`));
    }),

    // Point 1: wrong, missing, malformed and unknown descriptors name nothing.
    test('descriptor: missing, malformed, about another service or unknown is never a release', async () => {
        const host = await liveHost();
        forbidMutation(host);
        const sha8 = host.currentSha().slice(0, 8);
        const cases = [
            [{ status: 404 }, 'missing'],
            [{ status: 500 }, 'unreadable'],
            [{ status: 200, body: 'not json' }, 'malformed'],
            [{ status: 200, body: '[1]' }, 'malformed'],
            [{ status: 200, body: { release: sha8 } }, 'malformed'],
            [{ status: 200, body: { service: 'live', release: 'v1.2.3' } }, 'malformed'],
            [{ status: 200, body: { service: 'live' } }, 'malformed'],
            [{ status: 200, body: { service: 'chat', release: sha8 } }, 'wrong service'],
            [{ status: 200, body: { service: 'live\nforged 000000000000 ready', release: sha8 } }, 'wrong service'],
            [{ status: 200, body: { service: 'live', release: '0000000' } }, 'unknown'],
        ];
        for (const [answer, state] of cases) {
            liveDescriptor(host, answer);
            const { live } = await statusJson(host, 'live');
            assert.strictEqual(live.manifest.state, state, JSON.stringify(answer));
            assert.strictEqual(live.manifest.release, null, JSON.stringify(answer));
            assert.strictEqual(live.manifest.matchesCode, null, JSON.stringify(answer));
            assert.strictEqual(live.process.state, 'verified', 'the process is read from its own directory, not the descriptor');
            const text = (await host.cli('status', 'live')).out;
            assert.strictEqual(text.split('\n').filter(Boolean).length, 2, `the descriptor's text adds no row: ${text}`);
        }
    }),

    // The process's own directory, as the kernel names it: a release pruned under a running process reads
    // "<dir> (deleted)" in /proc/<pid>/cwd (2026-10-17: Live ran 2.5 hours from a pruned release).
    test('a process whose release directory was deleted is "deleted", never verified, even when the name is back', async () => {
        const host = await liveHost();
        liveDescriptor(host);
        forbidMutation(host);
        const pid = host.units.get('openvibe-live.service').mainPid;
        const cur = host.resolve(host.inv.services.live.release.current);
        const pruned = '20260101-000000-abcdef12';
        // Pruned, `current` elsewhere: the release is named as it is, not "<id>?(deleted)".
        host.procCwd.set(pid, `${host.releaseDir(pruned)} (deleted)`);
        let { live } = await statusJson(host, 'live');
        assert.strictEqual(live.process.state, 'deleted');
        assert.strictEqual(live.process.release, pruned);
        assert.strictEqual(live.process.sha, null);
        assert.match(live.process.reason, /deleted while it runs/);
        assert.match((await host.cli('status', 'live')).out, new RegExp(`process ${pruned} DELETED \\(`));
        // Pruned and made again under the same name (sha12 ids, a redeploy of the same commit): the process still
        // runs the removed copy, from its root or from a directory below it.
        for (const cwd of [`${cur} (deleted)`, `${cur}/server (deleted)`]) {
            host.procCwd.set(pid, cwd);
            ({ live } = await statusJson(host, 'live'));
            assert.strictEqual(live.process.state, 'deleted', cwd);
            assert.strictEqual(live.process.release, host.firstRelease, cwd);
            assert.strictEqual(live.process.sha, null, cwd);
        }
        // The same directory, not removed, is verified.
        host.procCwd.set(pid, `${cur}/server`);
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.process.state, 'verified');
    }),

    test('a running unit with no main pid leaves the process unknown; an exited oneshot runs nothing', async () => {
        const host = await liveHost({ units: ['openvibe-live.service', 'openvibe-live-worker.service'] });
        liveDescriptor(host);
        forbidMutation(host);
        const worker = host.units.get('openvibe-live-worker.service');
        Object.assign(worker, { mainPid: 0, sub: 'running' });
        let { live } = await statusJson(host, 'live');
        assert.strictEqual(live.runtime, 'running');
        assert.strictEqual(live.process.state, 'unknown', 'one unit\'s code was never looked at');
        assert.match(live.process.reason, /openvibe-live-worker\.service it runs with no main process/);
        worker.sub = 'exited';
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.process.state, 'verified');
        assert.strictEqual(live.process.release, host.firstRelease);
    }),

    // Point 2: one on-disk release for the sha and the pins, through deploy and rollback.
    test('a rollback between reads: the code sha and the pins come from one release, never two', async () => {
        const host = await liveHost();
        const a = host.releaseDir(host.firstRelease);
        const shaA = host.currentSha();
        host.push({ 'server/index.js': 'console.log(2);' }, 'server change');
        assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
        const b = host.releaseDir(host.current());
        const shaB = host.currentSha();
        host.put(path.join(a, 'package-lock.json'), lockOf({ 'node_modules/openvibe-shared': { version: '4.1.0' } }));
        installed(host, a, 'openvibe-shared', '4.1.0');
        host.put(path.join(b, 'package-lock.json'), lockOf({ 'node_modules/openvibe-shared': { version: '4.2.0' } }));
        installed(host, b, 'openvibe-shared', '4.2.0');
        await relink(host, a);
        // While status reads the first lockfile, `current` moves to the other release (a deploy or rollback).
        const readFile = host.exec.readFile;
        let moved = false;
        host.exec.readFile = async (p, o) => {
            if (!moved && p.endsWith('package-lock.json')) { moved = true; await relink(host, b); }
            return readFile(p, o);
        };
        const { live } = await statusJson(host, 'live');
        assert.ok(moved);
        assert.strictEqual(live.code, shaB);
        assert.strictEqual(live.artifact, path.basename(b));
        assert.strictEqual(live.pins['openvibe-shared'].locked, '4.2.0', 'the pins of the release whose sha is shown');

        // A release that keeps moving is unknown, not a mix.
        let flip = 0;
        host.exec.readFile = async (p, o) => {
            if (p.endsWith('package-lock.json')) await relink(host, (flip++ % 2) ? a : b);
            return readFile(p, o);
        };
        await relink(host, a);
        const again = (await statusJson(host, 'live')).live;
        assert.strictEqual(again.code, null);
        assert.strictEqual(again.pins, null);
        assert.match(again.codeError, /changed while it was read/);
    }),

    // With no on-disk release to compare with, the process's release is known but not "different from the code".
    test('code on disk unknown (no current, current outside, a release that keeps moving): the process is unknown, never DIFFERS', async () => {
        const host = await liveHost();
        const link = host.inv.services.live.release.current;
        const cur = host.resolve(link);
        const check = async (label) => {
            const { live } = await statusJson(host, 'live');
            assert.strictEqual(live.code, null, label);
            assert.strictEqual(live.artifact, null, label);
            assert.strictEqual(live.process.state, 'unknown', `${label}: not "differs"`);
            assert.strictEqual(live.process.release, host.firstRelease, label);
            assert.match(live.process.reason, /code on disk is unknown/, label);
            const out = (await host.cli('status', 'live')).out;
            assert.doesNotMatch(out, /process \S+ DIFFERS FROM CODE/, `${label}: ${out}`);
            assert.match(out, new RegExp(`process unknown \\(it runs ${host.firstRelease};`), label);
        };
        await host.exec.removeFile(link);
        await check('no current');
        await host.exec.symlink('/srv/elsewhere', link);
        await check('current outside the releases');
        await host.exec.removeFile(link);
        await host.exec.symlink(cur, link);
        const readlink = host.exec.readlink;
        let n = 0;
        host.exec.readlink = async (p) => {
            const r = await readlink(p);
            return p === link && (n++ % 2) ? `${r}-next` : r;
        };
        await check('a release that keeps moving');
        host.exec.readlink = readlink;
        const { live } = await statusJson(host, 'live');
        assert.strictEqual(live.process.state, 'verified', 'and with `current` back, verified');
    }),

    test('after a deploy and a rollback the process and the descriptor follow the restarted release', async () => {
        const host = await liveHost();
        liveDescriptor(host);
        const old = host.currentSha();
        host.push({ 'server/index.js': 'console.log(2);' }, 'server change');
        assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
        let { live } = await statusJson(host, 'live');
        assert.strictEqual(live.process.state, 'verified');
        assert.strictEqual(live.process.sha, host.currentSha());
        const r = await host.cli('rollback', 'live');
        assert.strictEqual(r.code, 0, r.out);
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.code, old);
        assert.strictEqual(live.artifact, host.firstRelease);
        assert.strictEqual(live.process.state, 'verified');
        assert.strictEqual(live.process.release, host.firstRelease);
        assert.strictEqual(live.manifest.matchesCode, true);
        // A descriptor naming a release other than the one on disk is reported, and is not a match.
        liveDescriptor(host, { status: 200, body: { service: 'live', release: 'ffffffff' } });
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.manifest.release, 'ffffffff');
        assert.strictEqual(live.manifest.matchesCode, false);
        assert.match((await host.cli('status', 'live')).out, /descriptor ffffffff DIFFERS FROM CODE/);
    }),

    test('usage: status still says it covers all services without a name, and names the revisions it now shows', async () => {
        const { USAGE } = require('../lib/cli');
        const block = USAGE.slice(USAGE.indexOf('  status [<service>...]  '), USAGE.indexOf('  status [<service>...] --checks'));
        assert.match(block, /unit state, sha, readiness, protected sessions \(all services\)/);
        assert.match(block.replace(/\s+/g, ' '), /code, release, pins, the process's release and the descriptor's/);
    }),
]);
