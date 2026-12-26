'use strict';
/**
 * `ovhost data provision`: the data role (roles/data/add-service.sh) run from the ovhost install, driven against the fake host. The scripts are
 * stubbed at their install path: nothing here touches PostgreSQL, Valkey, systemd or a real
 * database, and every invocation is recorded so the tests assert the argv, the env and the exit code.
 */
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { scenario, test, runTests } = require('./helpers');
const { main } = require('../lib/cli');
const { redact } = require('../lib/commands/data');

const DIR = '/opt/ovhost-install';
const SELF = `${DIR}/bin/ovhost`;

function cli(host, ...argv) {
    const lines = [];
    return main(argv, { exec: host.exec, out: (s) => lines.push(s), env: {}, selfPath: SELF })
        .then((code) => ({ code, out: lines.join('\n') }));
}

/** Install both scripts at the install path and record every run of them. */
function installScripts(host, { stdout = '', stderr = '', code = 0 } = {}) {
    for (const f of ['add-service.sh']) host.put(`${DIR}/roles/data/${f}`, '#!/usr/bin/env bash\n', { mode: 0o755, owner: 'root' });
    const runs = [];
    const orig = host.exec.run;
    host.exec.run = async (cmd, args, opts = {}) => {
        if (cmd.startsWith(`${DIR}/roles/data/`)) {
            runs.push({ script: cmd, args, env: opts.env || {}, as: opts.as || null, privileged: !!opts.privileged });
            return { code, stdout, stderr };
        }
        return orig(cmd, args, opts);
    };
    host.scriptRuns = runs;
    return runs;
}

/** Change the live service's inventory entry (or the whole document) and write it back. */
function editInventory(host, fn) {
    const f = '/etc/openvibe/host.json';
    const doc = JSON.parse(host.files.get(f).content);
    fn(doc);
    host.put(f, JSON.stringify(doc, null, 2), { mode: 0o640, owner: 'root' });
}

/** A refusal: exit 1, the reason, "nothing was done", and no script run or system call. */
async function refused(host, runs, argv, pattern) {
    const before = host.calls.length;
    const r = await cli(host, ...argv);
    assert.strictEqual(r.code, 1, `${argv.join(' ')}: ${r.out}`);
    assert.match(r.out, pattern, argv.join(' '));
    assert.match(r.out, /nothing was done/, argv.join(' '));
    assert.deepStrictEqual(runs, [], `${argv.join(' ')} ran the data role`);
    assert.deepStrictEqual(host.calls.slice(before), [], `${argv.join(' ')} ran something`);
}

runTests([
    test('redact removes connection URLs and password values, and nothing else', () => {
        assert.strictEqual(redact('DATABASE_URL=postgresql://ov_live_app:pw@127.0.0.1:6432/ov_live'), 'DATABASE_URL=<redacted-url>');
        assert.strictEqual(redact('VALKEY_URL=valkey://u:p@127.0.0.1:6379/0'), 'VALKEY_URL=<redacted-url>');
        assert.strictEqual(redact('a redis://u:p@h/0 b postgres://x'), 'a <redacted-url> b <redacted-url>');
        assert.strictEqual(redact('PG_LIVE_OWNER_PASSWORD=abc123'), 'PG_LIVE_OWNER_PASSWORD=<redacted>');
        assert.match(redact('[data] live: database ov_live (owner ov_live), Valkey user ov_svc_live on ov:live:*'), /database ov_live/);
    }),

    test('provision runs add-service.sh from the install and prints its output, redacted', async () => {
        const host = scenario();
        const runs = installScripts(host, { stdout: '[data] live: database ov_live (owner ov_live, runtime ov_live_app via PgBouncer), Valkey user ov_svc_live on ov:live:*; DATABASE_URL, DATABASE_DIRECT_URL, VALKEY_URL, VALKEY_PREFIX set in /etc/openvibe/live.env (values not shown)\nDATABASE_URL=postgresql://ov_live_app:s3cr3t@127.0.0.1:6432/ov_live\nVALKEY_URL=redis://ov_svc_live:s3cr3t@127.0.0.1:6379/0\n' });

        const r = await cli(host, 'data', 'provision', 'live');
        assert.strictEqual(r.code, 0, r.out);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].script, `${DIR}/roles/data/add-service.sh`);
        // The destination is the inventory's env file, passed explicitly, never the script's default.
        assert.deepStrictEqual(runs[0].args, ['live', '--env-file', '/etc/openvibe/live.env']);
        assert.strictEqual(runs[0].privileged, true);
        assert.match(r.out, /database ov_live/);
        assert.doesNotMatch(r.out, /postgres(ql)?:\/\//i);
        assert.doesNotMatch(r.out, /(valkey|redis):\/\//i);
        assert.doesNotMatch(r.out, /s3cr3t/);
    }),

    test('provision refuses a service missing from the inventory and runs nothing', async () => {
        const host = scenario();
        const runs = installScripts(host);
        const r = await cli(host, 'data', 'provision', 'nope');
        assert.strictEqual(r.code, 1, r.out);
        assert.match(r.out, /unknown service "nope"/);
        assert.deepStrictEqual(runs, []);
    }),

    test('a script missing from the install is refused before anything runs', async () => {
        const host = scenario();
        const r = await cli(host, 'data', 'provision', 'live');
        assert.strictEqual(r.code, 1, r.out);
        assert.match(r.out, /add-service\.sh is not in the ovhost install/);
    }),


    test('provision refuses an option it does not take, a switch given a value or a second service, before the inventory', async () => {
        const host = scenario();
        const runs = installScripts(host);
        const cases = [
            // The output destination is not an option: it used to be ignored and the default env file written.
            [['data', 'provision', 'live', '--env-file', '/etc/openvibe/other.env'], /data provision does not take --env-file; nothing was done\. It takes: --dry-run/],
            [['data', 'provision', 'live', '--env', 'production'], /does not take --env;/],
            [['data', 'provision', 'live', '--database', 'ov_games'], /does not take --database;/],
            [['data', 'provision', 'live', '--dryrun'], /does not take --dryrun;/],
            // --dry-run=false used to turn the dry run on; --dry-run=0 must not be read as a real run either.
            [['data', 'provision', 'live', '--dry-run=false'], /--dry-run=false: a switch takes no value/],
            [['data', 'provision', 'live', 'media'], /data provision takes one service, not 2 \(live media\)/],
            [['data', 'provision', 'Live'], /"Live" is not a service id/],
        ];
        for (const [argv, pattern] of cases) await refused(host, runs, argv, pattern);
    }),

    test('provision refuses a service whose inventory database is not the one add-service.sh creates, even as a dry run', async () => {
        const host = scenario();
        const runs = installScripts(host);
        // The entry names another database: provisioning would make ov_live and point DATABASE_URL at it.
        editInventory(host, (d) => { d.services.live.databases = [{ name: 'world', engine: 'postgresql', database: 'ov_games' }]; });
        await refused(host, runs, ['data', 'provision', 'live'], /live runs against ov_games, but add-service\.sh creates ov_live \(owner ov_live\) and would point DATABASE_URL in \/etc\/openvibe\/live\.env at it/);
        await refused(host, runs, ['data', 'provision', 'live', '--dry-run'], /runs against ov_games/);
        editInventory(host, (d) => { d.services.live.databases = [{ name: 'live', engine: 'postgresql', database: 'ov_live', role: 'ov_live_owner' }]; });
        await refused(host, runs, ['data', 'provision', 'live'], /runs against ov_live \(role ov_live_owner\)/);
        editInventory(host, (d) => { d.services.live.databases = [{ name: 'live', engine: 'postgresql', database: 'ov_live' }, { name: 'archive', engine: 'postgresql', database: 'ov_live_archive' }]; });
        await refused(host, runs, ['data', 'provision', 'live'], /runs against ov_live_archive/);
        editInventory(host, (d) => { delete d.services.live.databases; });
        await refused(host, runs, ['data', 'provision', 'live'], /services\.live\.databases declares no database, so add-service\.sh would create ov_live with no backup or drill/);
        // The owner role is the database name: an explicit role equal to it is the same identity.
        editInventory(host, (d) => { d.services.live.databases = [{ name: 'live', engine: 'postgresql', database: 'ov_live', role: 'ov_live' }]; });
        assert.strictEqual((await cli(host, 'data', 'provision', 'live')).code, 0);
        assert.strictEqual(runs.length, 1);
    }),

    test('provision refuses a missing or shared env file: the output has one destination, the service\'s own', async () => {
        const host = scenario();
        const runs = installScripts(host);
        editInventory(host, (d) => { d.services.media.envFile = '/etc/openvibe/live.env'; });
        await refused(host, runs, ['data', 'provision', 'live'], /\/etc\/openvibe\/live\.env is also the env file of media, which would then run against ov_live/);
        editInventory(host, (d) => { d.services.media.envFile = '/etc/openvibe/media.env'; delete d.services.live.envFile; });
        await refused(host, runs, ['data', 'provision', 'live'], /services\.live names no envFile/);
    }),

    test('a dry run names the env file and the database it would write', async () => {
        const host = scenario();
        const runs = installScripts(host);
        editInventory(host, (d) => { d.services.live.envFile = '/etc/openvibe/live-prod.env'; });
        const r = await cli(host, 'data', 'provision', 'live', '--dry-run');
        assert.strictEqual(r.code, 0, r.out);
        assert.match(r.out, /would run: .*add-service\.sh "live" "--env-file" "\/etc\/openvibe\/live-prod\.env"/);
        assert.deepStrictEqual(runs, []);
        const j = JSON.parse((await cli(host, 'data', 'provision', 'live', '--dry-run', '--json')).out);
        assert.strictEqual(j.database, 'ov_live');
        assert.strictEqual(j.envFile, '/etc/openvibe/live-prod.env');
    }),

    test('add-service.sh stops on an argument it does not take before it checks root or writes anything', () => {
        const script = path.join(__dirname, '..', 'roles', 'data', 'add-service.sh');
        for (const args of [['live', '--env', 'production'], ['live', '--env-file'], ['live', '--env-file', 'live.env'], ['live', '--env-file', '--force'], ['live', '--env-file', '/etc/openvibe/live.env', 'media'], ['live', 'media'], ['live', '']]) {
            const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
            assert.strictEqual(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
            assert.match(r.stderr, /^usage: add-service\.sh <service> \[--env-file <path>\]/);
        }
    }),
]);
