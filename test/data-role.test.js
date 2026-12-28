'use strict';
// roles/data (ADR-035): the scripts parse, and the settings the ADR fixes are the ones installed: loopback
// only, SCRAM, transaction pooling, volatile-lru, WAL archiving through pgBackRest, exporters on loopback,
// secrets generated into data.env and never echoed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { test, runTests } = require('./helpers');

const DIR = path.join(__dirname, '..', 'roles', 'data');
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');
// Run wal-metric.sh and read what it wrote: { waiting_segments, oldest_waiting_timestamp_seconds, measured_timestamp_seconds }.
const walMetric = (status, out, env = {}) => {
    const r = spawnSync('sh', [path.join(DIR, 'files/wal-metric.sh'), status, out], { encoding: 'utf8', env: { ...process.env, ...env } });
    assert.strictEqual(r.status, 0, r.stderr);
    return Object.fromEntries(fs.readFileSync(path.join(out, 'openvibe_wal_archive.prom'), 'utf8').trim().split('\n').map((l) => l.replace('openvibe_wal_archive_', '').split(' ')).map(([k, v]) => [k, Number(v)]));
};
const behindRule = () => {
    const rules = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'prometheus', 'openvibe-rules.yml'), 'utf8');
    const at = rules.indexOf('- alert: DataWalArchiveBehind');
    return rules.slice(at, rules.indexOf('- alert:', at + 1));
};

runTests([
    test('the scripts parse', () => {
        for (const f of ['lib.sh', 'provision.sh', 'add-service.sh']) {
            const r = spawnSync('bash', ['-n', path.join(DIR, f)], { encoding: 'utf8' });
            assert.strictEqual(r.status, 0, `${f}: ${r.stderr}`);
        }
    }),
    test('PostgreSQL, PgBouncer and Valkey listen on loopback, with SCRAM and the ADR-035 settings', () => {
        const pg = read('files/postgresql-openvibe.conf');
        assert.match(pg, /^listen_addresses = '127\.0\.0\.1'/m);
        assert.match(pg, /^password_encryption = scram-sha-256/m);
        assert.match(pg, /^shared_buffers = 1GB/m);
        assert.match(pg, /^archive_mode = on/m);
        assert.match(pg, /^shared_preload_libraries = 'pg_stat_statements'/m);
        const hba = read('files/pg_hba.conf').split('\n').filter((l) => l && !l.startsWith('#'));
        assert.ok(hba.every((l) => /peer|scram-sha-256/.test(l)), 'no trust or md5 lines');
        assert.ok(hba.every((l) => !/0\.0\.0\.0|::\/0/.test(l)), 'no open addresses');
        const pb = read('files/pgbouncer.ini');
        assert.match(pb, /^listen_addr = 127\.0\.0\.1/m);
        assert.match(pb, /^pool_mode = transaction/m);
        assert.match(pb, /^auth_type = scram-sha-256/m);
        assert.match(pb, /^log_connections = 0$/m, 'client logins are not logged (journal noise)');
        assert.match(pb, /^log_disconnections = 0$/m);
        const vk = read('files/valkey-openvibe.conf');
        assert.match(vk, /^bind 127\.0\.0\.1 -::1/m);
        assert.match(vk, /^maxmemory-policy volatile-lru/m);
        assert.match(vk, /^aclfile /m);
        assert.ok(vk.split('\n').every((l) => l.startsWith('#') || !/\s#/.test(l)), 'Valkey takes no end-of-line comments');
    }),
    test('alerts cover the data role, and the backup metric is written only after a successful backup', () => {
        const rules = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'prometheus', 'openvibe-rules.yml'), 'utf8');
        for (const a of ['DataPostgresDown', 'DataPgBouncerDown', 'DataValkeyDown', 'DataPostgresConnectionsHigh', 'DataWalArchiveFailing', 'DataWalArchiveBehind', 'DataBackupStale', 'DataValkeyMemoryHigh']) assert.ok(rules.includes(`alert: ${a}`), a);
        const unit = read('files/pgbackrest-backup@.service');
        assert.match(unit, /^ExecStartPost=\+\/usr\/local\/lib\/openvibe-data\/backup-metric\.sh %i$/m, 'ExecStartPost runs only after ExecStart succeeded');
        assert.match(read('files/backup-metric.sh'), /openvibe_pgbackrest_last_success_timestamp_seconds/);
    }),
    test('WAL goes out in parallel and compressed, and its backlog is measured', () => {
        const p = read('provision.sh');
        const conf = p.slice(p.indexOf('pgbackrest.conf" <<CONF'), p.indexOf('\nCONF\n'));
        assert.match(conf, /^archive-async=y$/m);
        assert.match(conf, /^\[global:archive-push\]\nprocess-max=4$/m, 'only the push runs four at a time; a backup keeps two');
        assert.ok(!conf.includes('archive-push-queue-max'), 'pgBackRest drops WAL past that limit');
        assert.match(p, /wal_compression = 'zstd'/);
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wal-metric-'));
        try {
            fs.mkdirSync(path.join(dir, 'status'));
            fs.writeFileSync(path.join(dir, 'status', '00000002000000010000000A.done'), '');
            const before = Math.floor(Date.now() / 1000);
            let got = walMetric(path.join(dir, 'status'), dir);
            assert.strictEqual(got.waiting_segments, 0);
            assert.ok(got.measured_timestamp_seconds >= before && got.measured_timestamp_seconds <= before + 60, 'measured now');
            assert.strictEqual(got.oldest_waiting_timestamp_seconds, got.measured_timestamp_seconds, 'nothing waits: nothing has waited since now');
            for (const [name, age] of [['00000002000000010000000B', 3600], ['00000002000000010000000C', 60]]) {
                const f = path.join(dir, 'status', `${name}.ready`), at = Date.now() / 1000 - age;
                fs.writeFileSync(f, ''); fs.utimesSync(f, at, at);
            }
            got = walMetric(path.join(dir, 'status'), dir);
            assert.strictEqual(got.waiting_segments, 2);
            const age = got.measured_timestamp_seconds - got.oldest_waiting_timestamp_seconds;
            assert.ok(age >= 3599 && age < 3700, `the oldest one: ${age}`);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }),
    test('DataWalArchiveBehind reads an age that keeps growing when wal-metric.timer stops', () => {
        const expr = behindRule().match(/^\s+expr: (.+)$/m)[1];
        const m = expr.match(/^time\(\) - openvibe_wal_archive_oldest_waiting_timestamp_seconds > (\d+)$/);
        assert.ok(m, `the alert computes the age itself from a timestamp: ${expr}`);
        assert.match(behindRule(), /^\s+for: 15m$/m);
        const fires = (metric, nowSeconds) => nowSeconds - metric.oldest_waiting_timestamp_seconds > Number(m[1]);
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wal-metric-'));
        try {
            fs.mkdirSync(path.join(dir, 'status'));
            const got = walMetric(path.join(dir, 'status'), dir);
            assert.strictEqual(fires(got, got.measured_timestamp_seconds), false, 'nothing waits, measured just now');
            // The timer died while nothing waited; segments pile up unmeasured. The file it left must page within the hour.
            assert.strictEqual(fires(got, got.measured_timestamp_seconds + 1800 + 1), true, 'a measure 30 minutes old pages like a backlog');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }),
    test('a failed scan keeps the last sample: the collector exits nonzero and the old backlog still ages', () => {
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wal-metric-'));
        try {
            const status = path.join(dir, 'status'), prom = path.join(dir, 'openvibe_wal_archive.prom');
            fs.mkdirSync(status);
            const f = path.join(status, '000000020000000100000020.ready'), at = Date.now() / 1000 - 7200;
            fs.writeFileSync(f, ''); fs.utimesSync(f, at, at);
            const backlog = walMetric(status, dir);
            assert.strictEqual(backlog.waiting_segments, 1);
            const sample = fs.readFileSync(prom, 'utf8');
            const scan = () => spawnSync('sh', [path.join(DIR, 'files/wal-metric.sh'), status, dir], { encoding: 'utf8' });
            const kept = (r, why) => {
                assert.notStrictEqual(r.status, 0, `${why}: the collector must fail`);
                assert.match(r.stderr, /the last sample is kept/);
                assert.strictEqual(fs.readFileSync(prom, 'utf8'), sample, `${why}: the old backlog sample is not replaced by "nothing waits since now"`);
                assert.ok(!fs.existsSync(`${prom}.tmp`), `${why}: no half-written file is left`);
            };
            // An unreadable directory (root reads it anyway, so only as another user).
            if (process.getuid && process.getuid() !== 0) {
                fs.chmodSync(status, 0o000);
                try { kept(scan(), 'unreadable archive_status'); } finally { fs.chmodSync(status, 0o755); }
            }
            fs.rmSync(status, { recursive: true, force: true });
            kept(scan(), 'missing archive_status');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }),
    test('the metric reads PostgreSQL\'s own pg_wal/archive_status by default, the queue async pgBackRest works from', () => {
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wal-metric-'));
        try {
            const bin = path.join(dir, 'bin'), data = path.join(dir, 'data');
            fs.mkdirSync(bin); fs.mkdirSync(path.join(data, 'pg_wal', 'archive_status'), { recursive: true });
            fs.mkdirSync(path.join(dir, 'spool', 'archive', 'openvibe', 'out'), { recursive: true });
            // runuser -u postgres -- psql … 'show data_directory'
            fs.writeFileSync(path.join(bin, 'runuser'), `#!/bin/sh\n[ "$*" = "-u postgres -- psql -XqAt -d postgres -c show data_directory" ] || exit 9\necho '${data}'\n`, { mode: 0o755 });
            const at = Date.now() / 1000 - 7200;
            for (const n of ['000000020000000100000010', '000000020000000100000011', '000000020000000100000012']) {
                const f = path.join(data, 'pg_wal', 'archive_status', `${n}.ready`);
                fs.writeFileSync(f, ''); fs.utimesSync(f, at, at);
            }
            // The spool's answer for a segment the async process sent ahead: PostgreSQL still holds its .ready until archive-push returns.
            fs.writeFileSync(path.join(dir, 'spool', 'archive', 'openvibe', 'out', '000000020000000100000010.ok'), '');
            const got = walMetric('', dir, { PATH: `${bin}:${process.env.PATH}` });
            assert.strictEqual(got.waiting_segments, 3);
            assert.ok(got.measured_timestamp_seconds - got.oldest_waiting_timestamp_seconds >= 7199);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }),
    test('provision.sh --check changes nothing: no directory, no secret, no installed file', () => {
        const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'data-check-'));
        try {
            const role = path.join(root, 'role'), bin = path.join(root, 'bin'), calls = path.join(root, 'calls.log');
            fs.mkdirSync(role); fs.mkdirSync(bin); fs.mkdirSync(path.join(root, 'etc', 'openvibe'), { recursive: true });
            // The role's absolute paths moved under the sandbox; every command that writes is a stub that only records.
            const jail = (t) => t.replace(/(["'= (])\/(etc|var|usr\/local)\//g, `$1${root}/$2/`);
            for (const f of ['provision.sh', 'lib.sh']) fs.writeFileSync(path.join(role, f), jail(read(f)), { mode: 0o755 });
            fs.symlinkSync(path.join(DIR, 'files'), path.join(role, 'files'));
            for (const f of ['provision.sh', 'lib.sh']) assert.ok(!/["'= (>]\/(etc|var|usr\/local)\//.test(fs.readFileSync(path.join(role, f), 'utf8')), `every path in ${f} is in the sandbox`);
            fs.writeFileSync(path.join(bin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
            fs.writeFileSync(path.join(bin, 'dpkg'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            for (const c of ['install', 'mkdir', 'touch', 'chmod', 'chown', 'openssl', 'systemctl', 'runuser', 'sysctl', 'apt-get', 'psql', 'mv', 'cp', 'tee']) {
                fs.writeFileSync(path.join(bin, c), `#!/bin/sh\necho "${c} $*" >> '${calls}'\n`, { mode: 0o755 });
            }
            fs.writeFileSync(path.join(root, 'etc', 'openvibe', 'backup.env'), 'BACKUP_S3_BUCKET=b\nBACKUP_S3_ENDPOINT=https://s3.example\nBACKUP_S3_KEY_ID=k\nBACKUP_S3_SECRET=s\n');
            const run = () => spawnSync('bash', [path.join(role, 'provision.sh'), '--check'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
            let r = run();
            assert.strictEqual(r.status, 0, r.stderr + r.stdout);
            assert.ok(!fs.existsSync(calls), `--check ran: ${fs.existsSync(calls) && fs.readFileSync(calls, 'utf8')}`);
            assert.ok(!fs.existsSync(path.join(root, 'etc', 'openvibe', 'data.env')), 'no secret generated');
            assert.match(r.stderr, /would generate PGBACKREST_CIPHER_PASS/);
            assert.match(r.stdout, new RegExp(`would create ${root}/etc/pgbackrest\\n`));
            assert.match(r.stdout, new RegExp(`would create ${root}/var/spool/pgbackrest\\n`));
            assert.match(r.stdout, /check done/);
            // With the secret there, it is read and left as it was.
            const env = path.join(root, 'etc', 'openvibe', 'data.env');
            fs.writeFileSync(env, 'PGBACKREST_CIPHER_PASS=x\n', { mode: 0o600 });
            fs.utimesSync(env, 1000, 1000);
            r = run();
            assert.strictEqual(r.status, 0, r.stderr + r.stdout);
            assert.ok(!fs.existsSync(calls), `--check ran: ${fs.existsSync(calls) && fs.readFileSync(calls, 'utf8')}`);
            assert.doesNotMatch(r.stderr, /would generate/);
            assert.strictEqual(fs.statSync(env).mtimeMs, 1000 * 1000);
            assert.strictEqual(fs.statSync(env).mode & 0o777, 0o600);
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }),
    test('add-service.sh leaves the env file root\'s alone (0600), also when it was there before with a wider mode', () => {
        const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'data-add-'));
        try {
            const role = path.join(root, 'role'), bin = path.join(root, 'bin'), calls = path.join(root, 'calls.log');
            fs.mkdirSync(role); fs.mkdirSync(bin);
            for (const d of ['openvibe', 'valkey']) fs.mkdirSync(path.join(root, 'etc', d), { recursive: true });
            const jail = (t) => t.replace(/(["'= (])\/(etc|var|usr\/local)\//g, `$1${root}/$2/`);
            for (const f of ['add-service.sh', 'lib.sh']) fs.writeFileSync(path.join(role, f), jail(read(f)), { mode: 0o755 });
            for (const f of ['add-service.sh', 'lib.sh']) assert.ok(!/["'= (>]\/(etc|var|usr\/local)\//.test(fs.readFileSync(path.join(role, f), 'utf8')), `every path in ${f} is in the sandbox`);
            // root without being root: id says 0, ownership changes are recorded, the database and Valkey only listen.
            const realInstall = spawnSync('sh', ['-c', 'command -v install'], { encoding: 'utf8' }).stdout.trim();
            fs.writeFileSync(path.join(bin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
            fs.writeFileSync(path.join(bin, 'chown'), `#!/bin/sh\necho "chown $*" >> '${calls}'\n`, { mode: 0o755 });
            fs.writeFileSync(path.join(bin, 'runuser'), '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
            fs.writeFileSync(path.join(bin, 'valkey-cli'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            fs.writeFileSync(path.join(bin, 'install'), `#!/usr/bin/env bash\na=(); while [ $# -gt 0 ]; do case $1 in -o|-g) shift 2;; *) a+=("$1"); shift;; esac; done\nexec '${realInstall}' "\${a[@]}"\n`, { mode: 0o755 });
            const run = (env) => spawnSync('bash', [path.join(role, 'add-service.sh'), 'live', '--env-file', env], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
            const settled = (env, why) => {
                const r = run(env);
                assert.strictEqual(r.status, 0, `${why}: ${r.stderr}${r.stdout}`);
                assert.strictEqual(fs.statSync(env).mode & 0o777, 0o600, `${why}: mode`);
                assert.ok(fs.readFileSync(calls, 'utf8').split('\n').includes(`chown root:root ${env}`), `${why}: owned by root`);
                const text = fs.readFileSync(env, 'utf8');
                for (const k of ['DATABASE_URL', 'DATABASE_DIRECT_URL', 'VALKEY_URL', 'VALKEY_PREFIX']) assert.match(text, new RegExp(`^${k}=.+$`, 'm'), `${why}: ${k}`);
                assert.doesNotMatch(r.stdout + r.stderr, /postgresql:\/\/|redis:\/\//, `${why}: no URL is printed`);
                return { r, text };
            };
            // A file the operator made by hand with the usual 0644: the settings land in it and it is root's alone.
            const open = path.join(root, 'etc', 'openvibe', 'live.env');
            fs.writeFileSync(open, 'NODE_ENV=production\nDATABASE_URL=postgresql://old\n'); fs.chmodSync(open, 0o644);
            const { r, text } = settled(open, 'a 0644 file');
            assert.match(text, /^NODE_ENV=production$/m, 'the other settings stay');
            assert.doesNotMatch(text, /postgresql:\/\/old/, 'the old URL is replaced in place');
            assert.match(r.stdout, /live\.env is now root:root 600 \(was \S+ 644\)/, 'the operator is told');
            // A group-readable one too; running again leaves it as it is.
            const grp = path.join(root, 'etc', 'openvibe', 'live-prod.env');
            fs.writeFileSync(grp, 'NODE_ENV=production\n'); fs.chmodSync(grp, 0o640);
            settled(grp, 'a 0640 file');
            settled(grp, 'a second run');
            // A missing file is created that way, as before.
            settled(path.join(root, 'etc', 'openvibe', 'new.env'), 'a new file');
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }),
    test('exporters bind loopback, archiving goes through pgBackRest, and secrets are never echoed', () => {
        const p = read('provision.sh');
        for (const port of ['9187', '9121', '9127']) assert.match(p, new RegExp(`127\\.0\\.0\\.1:${port}|127\\.0\\.0\\.1 *:?${port}`));
        assert.match(p, /pgbackrest --stanza=openvibe archive-push %p/);
        assert.match(p, /repo1-cipher-type=aes-256-cbc/);
        assert.match(p, /repo1-path=\/openvibe-pgbackrest/, 'beside, never under, the pruned backup prefix');
        assert.match(p, /^archive-timeout=300$/m, 'a backup waits up to five minutes for its last WAL segment (the 11-07 diff failed at 60 s)');
        assert.match(p, /REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;/, 'service roles cannot reach the maintenance database');
        const lib = read('lib.sh');
        assert.match(lib, /SCRAM-SHA-256\$\{it\}/, 'passwords reach SQL as SCRAM secrets');
        // A secret may be hashed (sha256hex, scram) or written into a file by redirection; never printed to the output.
        const SECRET_VAR = /\$\{?[A-Z_]*(PW|PASSWORD|CIPHER|SECRET)\b/;
        for (const f of ['lib.sh', 'provision.sh', 'add-service.sh']) {
            read(f).split('\n').forEach((line, i) => {
                if (!/\b(echo|printf)\b/.test(line) || !SECRET_VAR.test(line)) return;
                const stripped = line.replace(/\$\((sha256hex|scram) "\$\{?[A-Z_]+\}?"\)/g, '');
                const toFile = /(>>?)\s*"?\$?[\w{}\/.\-"$]+"?\s*;?\s*(\}|$)/.test(line) || /\}\s*>\s*"/.test(line);
                assert.ok(!SECRET_VAR.test(stripped) || toFile, `${f}:${i + 1} prints a secret: ${line.trim()}`);
            });
        }
        const add = read('add-service.sh');
        assert.match(add, /ALTER ROLE \$APP SET statement_timeout = '15s'/);
        assert.match(add, /~\$\{PREFIX\}\*/, 'the Valkey user is confined to its prefix');
    }),
]);
