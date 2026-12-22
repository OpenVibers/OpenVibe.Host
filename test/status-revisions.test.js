'use strict';
/**
 * `ovhost status` keeps four facts apart: the commit the code on disk holds, the release (artifact) it sits in,
 * the openvibe-* pins it was installed from, and the release the running process names on /release.json. A stopped
 * service, a service with no runtime and a process that names nothing are never reported as serving anything.
 */
const assert = require('assert');
const { scenario, test, runTests } = require('./helpers');
const { liveHost } = require('./strategy-hosts');

const LOCK = JSON.stringify({ lockfileVersion: 3, packages: {
    '': { name: 'openvibe-live' },
    'node_modules/openvibe-contracts': { version: '0.484.0' },
    'node_modules/openvibe-shared': { version: '4.486.0' },
    'node_modules/openvibe-shared/node_modules/openvibe-sdk': { version: '0.1.0' }, // nested: not a pin
    'node_modules/express': { version: '4.21.0' },
} });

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

runTests([
    test('in place: code sha, pins from the lockfile, an optional pin that is absent stays absent, serving not reported', async () => {
        const host = scenario();
        host.put('/opt/openvibe.live/package-lock.json', LOCK);
        forbidMutation(host);
        const { live } = await statusJson(host, 'live');
        assert.match(live.code, /^[0-9a-f]{40}$/);
        assert.strictEqual(live.artifact, null);
        assert.deepStrictEqual(live.pins, { 'openvibe-contracts': '0.484.0', 'openvibe-shared': '4.486.0' });
        assert.strictEqual(live.runtime, 'running');
        assert.strictEqual(live.serving, null, 'a process that does not name its release is not claimed to serve the checkout');
        assert.strictEqual(live.servingFrom, 'not reported');
        assert.strictEqual(live.matches, null);
        const muts = host.calls.filter((c) => (c.cmd === 'systemctl' && !['show', 'is-active', 'list-units', 'list-unit-files'].includes(c.args[0])) || (c.cmd === 'git' && /fetch|checkout|reset|pull|worktree/.test(c.args.join(' '))));
        assert.deepStrictEqual(muts, []);
    }),

    test('a service with no units has no runtime; a missing lockfile is unknown, not empty', async () => {
        const host = scenario();
        await host.exec.removeFile('/opt/openvibe.sites/package-lock.json');
        const { sites } = await statusJson(host, 'sites');
        assert.strictEqual(sites.runtime, 'none');
        assert.strictEqual(sites.servingFrom, 'no runtime');
        assert.strictEqual(sites.serving, null);
        assert.strictEqual(sites.pins, null);
        assert.strictEqual(sites.pinsError, 'no package-lock.json');
    }),

    test('release layout: artifact, code and the running release are separate; a stopped service serves nothing', async () => {
        const host = await liveHost();
        forbidMutation(host);
        let { live } = await statusJson(host, 'live');
        assert.strictEqual(live.artifact, host.firstRelease);
        assert.strictEqual(live.code, host.currentSha());
        assert.strictEqual(live.serving, host.currentSha().slice(0, 8));
        assert.strictEqual(live.servingFrom, 'release.json');
        assert.strictEqual(live.matches, true);
        const text = await host.cli('status', 'live');
        assert.match(text.out, new RegExp(`code ${host.currentSha().slice(0, 12)} release ${host.firstRelease} · runtime running · serving ${host.currentSha().slice(0, 8)} · pins`));

        host.units.get('openvibe-live.service').active = 'inactive';
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.runtime, 'stopped');
        assert.strictEqual(live.serving, null);
        assert.strictEqual(live.servingFrom, 'stopped');
        assert.strictEqual(live.code, host.currentSha(), 'the code on disk is still reported');
    }),

    test('release layout: after a rollback the old release is reported; a process naming another release differs', async () => {
        const host = await liveHost();
        const old = host.currentSha();
        host.push({ 'server/index.js': 'console.log(2);' }, 'server change');
        assert.strictEqual((await host.cli('deploy', 'live')).code, 0);
        assert.notStrictEqual(host.currentSha(), old);
        const r = await host.cli('rollback', 'live');
        assert.strictEqual(r.code, 0, r.out);
        let { live } = await statusJson(host, 'live');
        assert.strictEqual(live.code, old);
        assert.strictEqual(live.matches, true, 'after a rollback the restarted process names the old release');
        // The process names a release other than the one on disk: status must not call that a match.
        host.units.get('openvibe-live.service').runningSha = 'f'.repeat(40);
        ({ live } = await statusJson(host, 'live'));
        assert.strictEqual(live.serving, 'ffffffff');
        assert.strictEqual(live.matches, false);
        assert.match((await host.cli('status', 'live')).out, /serving ffffffff DIFFERS FROM CODE/);
    }),
]);
