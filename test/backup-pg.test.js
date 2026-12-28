'use strict';
/**
 * The PostgreSQL side of `ovhost backup`: every run verifies pgBackRest (a fresh stanza, and a WAL
 * archiver failed_count that has not risen), and a per-service pg_dump -Fc only on a slower cadence
 * (the weekly one, or --logical). All declared databases use PostgreSQL. Against the fake host; no
 * pg_dump, pgbackrest or psql ever runs for real.
 */
const assert = require('assert');
const path = require('path');
const { scenario, test, runTests } = require('./helpers');
const { normalise } = require('../lib/inventory');
const lock = require('../lib/lock');

const DAY = 86400000;
const GB = 1e9;
const STATE = '/var/lib/openvibe-host';
const PROM = '/var/lib/prometheus/node-exporter/openvibe_backup.prom';

/** The standard fake host plus a PostgreSQL-only service "trade", and a fresh nightly differential. */
function pgHost() {
    const host = scenario();
    const doc = JSON.parse(host.read('/etc/openvibe/host.json'));
    doc.services.trade = { repo: '/opt/openvibe.trade', units: [], databases: [{ name: 'trade', engine: 'postgresql', database: 'ov_trade' }] };
    host.put('/etc/openvibe/host.json', JSON.stringify(doc, null, 2), { mode: 0o640, owner: 'root' });
    host.inv = normalise(doc);
    host.pgDatabases.add('ov_trade');
    host.pgBackups = [{ type: 'diff', timestamp: { stop: Math.floor(host.exec.now() / 1000) - 3600 } }];
    return host;
}

/** The newest record in a service's backup log. */
function lastRecord(host, id) {
    const lines = host.read(`${STATE}/backups/${id}.jsonl`).trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
}

/** A prior GOOD logical-dump record `ageMs` old, as an earlier weekly run would have written. */
function seedDump(host, ageMs, { bytes = 1 } = {}) {
    const dir = '/var/backups/openvibe/trade/20200101-000000';
    const rec = {
        service: 'trade', at: new Date(host.exec.now() - ageMs).toISOString(), reason: 'scheduled', engine: 'postgresql', ok: true, dir,
        files: [{ name: 'trade', source: 'ov_trade', dest: `${dir}/trade.dump`, file: 'trade.dump', check: 'pg_dump -Fc', bytes }],
    };
    host.put(`${STATE}/backups/trade.jsonl`, `${JSON.stringify(rec)}\n`);
}

runTests([
    test('a fresh pgBackRest backup: verified, recorded on the run, and left for Prometheus', async () => {
        const host = pgHost();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        const r = await host.cli('backup', '--all');
        assert.strictEqual(r.code, 0, r.out);

        const rec = lastRecord(host, 'trade');
        assert.strictEqual(rec.engine, 'postgresql');
        assert.strictEqual(rec.verified.ok, true);
        assert.strictEqual(rec.verified.type, 'diff');
        assert.strictEqual(rec.verified.walOk, true);
        assert.strictEqual(rec.verified.stop, new Date((Math.floor(host.exec.now() / 1000) - 3600) * 1000).toISOString());
        // No prior record: a logical dump was due on the first run.
        assert.ok(rec.dir);
        assert.strictEqual(host.dumps.length, 3);
        assert.ok(host.files.has(`${rec.dir}/trade.dump`));

        const prom = host.read(PROM);
        assert.match(prom, /^openvibe_backup_pg_verified\{service="trade"\} 1$/m);
        assert.match(prom, /^openvibe_backup_services\{status="verified"\} 0$/m);
        assert.match(prom, /^openvibe_pgbackrest_last_backup_age_seconds 3600$/m);
    }),

    test('a stale pgBackRest backup: the run is failed, never skipped, and the summary says so', async () => {
        const host = pgHost();
        host.pgBackups = [{ type: 'full', timestamp: { stop: Math.floor(host.exec.now() / 1000) - 27 * 3600 } }];
        const r = await host.cli('backup', '--all', '--json');
        assert.strictEqual(r.code, 2, r.out);
        const s = JSON.parse(r.out);
        assert.strictEqual(s.ok, false);
        const trade = s.services.find((x) => x.service === 'trade');
        assert.strictEqual(trade.status, 'failed', 'a verification failure is failed, not skipped');
        assert.strictEqual(trade.verified.ok, false);
        assert.match(trade.error, /stopped 27\.0h ago/);

        const rec = lastRecord(host, 'trade');
        assert.strictEqual(rec.ok, false);
        assert.strictEqual(rec.verified.ok, false);
        assert.match(rec.verified.error, /stopped 27\.0h ago/);
        assert.ok(!('dir' in rec), 'a failed verification leaves no directory');
        assert.strictEqual(host.dumps.length, 0);
    }),

    test('the WAL archiver failed_count: a rise fails the run, an unchanged value does not', async () => {
        const host = pgHost();
        const first = await host.cli('backup', 'trade');
        assert.strictEqual(first.code, 0, first.out);
        assert.strictEqual(lastRecord(host, 'trade').verified.walOk, true);
        const state = host.files.get(`${STATE}/pgbackrest-archiver.json`);
        assert.strictEqual(JSON.parse(state.content).failedCount, 0);
        assert.strictEqual(state.mode, 0o640, 'the recorded count is root-only 0640');

        // The same value: still ok.
        host.advance(1000);
        const same = await host.cli('backup', 'trade');
        assert.strictEqual(same.code, 0, same.out);
        assert.strictEqual(lastRecord(host, 'trade').verified.walOk, true);

        // It rose: failed, and the new value is remembered for the next run.
        host.advance(1000);
        host.pgArchiver.failed_count = 3;
        const risen = await host.cli('backup', 'trade');
        assert.strictEqual(risen.code, 2, risen.out);
        const rec = lastRecord(host, 'trade');
        assert.strictEqual(rec.ok, false);
        assert.strictEqual(rec.verified.walOk, false);
        assert.match(rec.verified.error, /failed_count rose from 0 to 3/);
        assert.strictEqual(JSON.parse(host.files.get(`${STATE}/pgbackrest-archiver.json`).content).failedCount, 3);
    }),

    test('weekly cadence: no dump while the last good one is recent, a dump when it is stale, --logical forces one', async () => {
        const host = pgHost();

        seedDump(host, 3 * DAY);
        const recent = await host.cli('backup', 'trade');
        assert.strictEqual(recent.code, 0, recent.out);
        assert.strictEqual(host.dumps.length, 0, 'no pg_dump three days after the last good one');
        const rec = lastRecord(host, 'trade');
        assert.strictEqual(rec.ok, true);
        assert.deepStrictEqual(rec.files, []);
        assert.strictEqual(rec.verified.ok, true);
        assert.ok(!('dir' in rec), 'a verification-only run writes no directory');
        assert.ok(!('empty' in rec), 'a verification-only run is never empty');

        seedDump(host, 8 * DAY);
        host.advance(1000);
        const stale = await host.cli('backup', 'trade');
        assert.strictEqual(stale.code, 0, stale.out);
        assert.strictEqual(host.dumps.length, 1);
        assert.strictEqual(host.dumps[0].database, 'ov_trade');
        assert.strictEqual(host.dumps[0].as, 'postgres');
        const dumped = lastRecord(host, 'trade');
        assert.strictEqual(dumped.files.length, 1);
        assert.strictEqual(dumped.files[0].file, 'trade.dump');
        assert.strictEqual(dumped.files[0].check, 'pg_dump -Fc');
        assert.ok(host.files.has(`${dumped.dir}/trade.dump`));

        // --logical ignores the cadence.
        seedDump(host, 3 * DAY);
        host.advance(1000);
        const forced = await host.cli('backup', 'trade', '--logical');
        assert.strictEqual(forced.code, 0, forced.out);
        assert.strictEqual(host.dumps.length, 2);
    }),

    test('a dump that would not leave 15 GiB free waits: nothing is started, the run stays good and says so, and it runs once there is room', async () => {
        const host = pgHost();
        host.psqlHandler = (database, sql) => (/pg_database_size\('ov_trade'\)/.test(sql) ? [{ bytes: String(54 * GB) }] : undefined);
        host.statfsFree = 25 * GB;
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        const r = await host.cli('backup', '--all');
        assert.strictEqual(r.code, 0, r.out);
        assert.ok(!host.dumps.some((d) => d.database === 'ov_trade'), 'pg_dump never started');
        assert.strictEqual(host.dumps.length, 2, 'the ones that fit are not held up');
        const rec = lastRecord(host, 'trade');
        assert.deepStrictEqual([rec.ok, rec.dir, rec.files.length, rec.files[0].postponed], [true, null, 1, true]);
        assert.match(rec.files[0].skipped, /may need 54\.0 GB and 25\.0 GB is free/);
        assert.match(r.out, /POSTPONED ov_trade/);
        assert.match(host.read('/var/lib/prometheus/node-exporter/openvibe_backup.prom'), new RegExp(`^openvibe_backup_dump_waiting_since_timestamp_seconds\\{service="trade",database="ov_trade"\\} ${Math.floor(host.exec.now() / 1000)}$`, 'm'));
        assert.ok(![...host.files.keys()].some((k) => k.includes('/trade/')), 'no empty backup directory is left');
        // Still due on the next run, and taken when it fits (54 GB and the 15 GiB).
        host.statfsFree = 80 * GB;
        assert.strictEqual((await host.cli('backup', 'trade')).code, 0);
        assert.ok(host.dumps.some((d) => d.database === 'ov_trade'));
    }),

    test('the last dump says how much room the next one may need: twice as much, never more than the database', async () => {
        for (const [bytes, free, dumped] of [[4 * GB, 26 * GB, true], [19 * GB, 50 * GB, false], [19 * GB, 56 * GB, true], [40 * GB, 69 * GB, false], [40 * GB, 72 * GB, true]]) {
            const host = pgHost();
            host.pgDatabaseBytes = 54 * GB;
            seedDump(host, 8 * DAY, { bytes });
            host.statfsFree = free;
            const r = await host.cli('backup', 'trade');
            assert.strictEqual(r.code, 0, r.out);
            assert.strictEqual(host.dumps.length === 1, dumped, `${bytes / GB} GB last time, ${free / GB} GB free`);
            if (dumped) assert.strictEqual(host.dumps[0].maxFileBytes, free - 16 * 1024 ** 3, 'and it may never take more than leaves 15 GiB and the watch\'s 1 GiB');
        }
    }),

    test('a small dump waits as well when the floor is already gone, and so does one whose size or free space nobody can read', async () => {
        const cases = {
            floor: (host) => { host.statfsFree = 10 * GB; },
            size: (host) => { host.psqlHandler = (database, sql) => { if (/pg_database_size/.test(sql)) throw new Error('no answer'); return undefined; }; },
            space: (host) => { host.exec.statfs = async () => { throw new Error('EIO'); }; },
        };
        for (const [name, breakIt] of Object.entries(cases)) {
            const host = pgHost();
            breakIt(host);
            const r = await host.cli('backup', 'trade');
            assert.strictEqual(r.code, 0, `${name}: ${r.out}`);
            assert.deepStrictEqual([host.dumps.length, lastRecord(host, 'trade').files[0].postponed], [0, true], name);
        }
    }),

    test('a dump that outgrows its estimate is ended at the floor, leaves nothing behind, and is not started again for the same room', async () => {
        const host = pgHost();
        host.pgDatabaseBytes = 54 * GB;
        seedDump(host, 8 * DAY, { bytes: 4 * GB });
        host.statfsFree = 30 * GB;                     // 8 GB expected; it really takes 37
        host.dumpBytes = () => 37 * GB;
        const r = await host.cli('backup', 'trade');
        assert.strictEqual(r.code, 0, r.out);
        const [f] = lastRecord(host, 'trade').files;
        assert.deepStrictEqual([f.postponed, f.cutAt], [true, 30 * GB - 16 * 1024 ** 3]);
        assert.ok(![...host.files.keys()].some((k) => /\/trade(-|\/)\d{8}.*trade\.dump$/.test(k)), 'the part that was written is gone');
        await host.cli('backup', 'trade');
        assert.strictEqual(host.dumps.length, 1, 'the next night does not write it all over again');
        host.statfsFree = 80 * GB;
        await host.cli('backup', 'trade');
        assert.strictEqual(host.dumps.length, 2);
        assert.ok(lastRecord(host, 'trade').files[0].file, 'taken');
    }),

    test('the limit is real: a command that writes past maxFileBytes is ended there', async () => {
        const fs = require('fs');
        const file = require('path').join(fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'ovhost-limit-')), 'out');
        const { createSystemExecutor } = require('../lib/executor');
        const run = (n) => createSystemExecutor().run('sh', ['-c', `head -c 300000 /dev/zero > '${file}'`], { maxFileBytes: n });
        assert.notStrictEqual((await run(100000)).code, 0);
        assert.strictEqual(fs.statSync(file).size, 100000);
        assert.strictEqual((await run(400000)).code, 0);
    }),

    test('two databases in one service: the one that fits is dumped, the other stays due and counted', async () => {
        const host = pgHost();
        host.pgDatabases.add('ov_ledger');
        host.inv.services.trade.databases.push({ ...host.inv.services.trade.databases[0], name: 'ledger', database: 'ov_ledger' });
        const doc = JSON.parse(host.read('/etc/openvibe/host.json'));
        doc.services.trade.databases.push({ name: 'ledger', engine: 'postgresql', database: 'ov_ledger' });
        host.put('/etc/openvibe/host.json', JSON.stringify(doc), { mode: 0o640, owner: 'root' });
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        host.psqlHandler = (database, sql) => (/pg_database_size\('ov_ledger'\)/.test(sql) ? [{ bytes: String(54 * GB) }] : undefined);
        host.statfsFree = 25 * GB;
        for (const again of [false, true]) {
            const before = host.dumps.length;
            const r = await host.cli('backup', '--all');
            assert.strictEqual(r.code, 0, r.out);
            const took = host.dumps.slice(before).map((d) => d.database);
            assert.ok(!took.includes('ov_ledger'));
            assert.strictEqual(took.includes('ov_trade'), !again, 'only what is due');
            assert.match(host.read('/var/lib/prometheus/node-exporter/openvibe_backup.prom'), /^openvibe_backup_dump_waiting_since_timestamp_seconds\{service="trade",database="ov_ledger"\} \d+$/m, 'still waiting');
            await host.exec.sleep(3600_000);
        }
    }),

    test('pruning keeps the newest good dump of each database, whatever newer runs hold', async () => {
        const { prune } = require('../lib/commands/backup');
        const host = pgHost(), base = '/var/backups/openvibe/trade', lines = [];
        const add = (stamp, file, ok = true) => {
            host.put(`${base}/${stamp}/${file}`, 'x');
            lines.push(JSON.stringify({ service: 'trade', at: '2026-09-01T00:00:00Z', ok, dir: `${base}/${stamp}`, files: [{ name: 'x', file, bytes: 1 }] }));
        };
        add('20260801-030000', 'trade.dump');
        add('20260808-030000', 'trade.dump');
        for (const d of ['01', '02', '03', '04', '05']) add(`202609${d}-030000`, 'objects.tar.gz');
        add('20260906-030000', 'trade.dump', false);
        lines.push(JSON.stringify({ service: 'trade', at: '2026-09-07T03:00:00Z', ok: true, dir: `${base}/20260907-030000`, files: [{ name: 'x', file: 'trade.dump', bytes: 1 }] }));   // its directory is gone
        host.put(`${STATE}/backups/trade.jsonl`, `${lines.join('\n')}\n`);
        const { kept, removed } = await prune({ exec: host.exec, inv: host.inv, log: () => {} }, 'trade', { daily: 2, weekly: 1 });
        assert.ok(kept.includes('20260808-030000'), `the only usable dump: ${kept}`);
        assert.ok(removed.includes('20260801-030000') && removed.includes('20260901-030000'), `older ones still go: ${removed}`);
    }),

    test('others writing while a dump runs: the dump is ended once the free space falls toward 15 GiB, and waits', async () => {
        const host = pgHost();
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        host.statfsFree = 60 * GB;                     // it fits when it starts, with 42 GB to spare
        host.dumpBytes = () => 20 * GB;
        host.whileDumping = (db) => { if (db === 'ov_trade') host.statfsFree = 15.5 * 1024 ** 3; };   // recordings take the rest meanwhile
        const r = await host.cli('backup', '--all');
        assert.strictEqual(r.code, 0, r.out);
        assert.ok(host.dumps.every((d) => d.watched), 'every dump runs under the watch');
        const [f] = lastRecord(host, 'trade').files;
        assert.deepStrictEqual([f.postponed, f.endedAt, f.cutAt, f.file], [true, 10 * GB, undefined, undefined]);
        assert.match(f.skipped, /free disk space fell to 16\.6 GB while it ran/);
        assert.ok(![...host.files.keys()].some((k) => /\/trade(-|\/)\d{8}.*trade\.dump$/.test(k)), 'the part that was written is gone');
        assert.match(host.read(PROM), /^openvibe_backup_dump_waiting_since_timestamp_seconds\{service="trade",database="ov_trade"\} \d+$/m);
        // A free space the watch cannot read ends it as well.
        const again = pgHost();
        again.whileDumping = () => { again.exec.statfs = async () => ({ free: undefined }); };
        assert.strictEqual((await again.cli('backup', 'trade')).code, 0);
        assert.match(lastRecord(again, 'trade').files[0].skipped, /could not be read while it ran/);
    }),

    test('a free-space read that never answers: the dump waits, and the other services go on', async () => {
        const host = pgHost();
        host.exec.statfs = () => new Promise(() => {});
        host.exec.statfsSilentMs = 20;
        const r = await host.cli('backup', '--all');
        assert.strictEqual(host.dumps.length, 0, 'no dump was started');
        const at = '/var/lib/openvibe-host/backup-runs/20260922-120000.json';
        assert.ok(host.read(at), r.out);
        const summary = JSON.parse(host.read(at));
        const usual = pgHost();
        await usual.cli('backup', '--all');
        const files = summary.services.flatMap((s) => s.files || []);
        assert.ok(files.length && files.every((f) => f.postponed && /cannot be read/.test(f.skipped)), JSON.stringify(files));
        assert.deepStrictEqual(summary.services.map((s) => s.service), JSON.parse(usual.read(at)).services.map((s) => s.service), 'every service had its turn');
    }),

    test('the watch is real: a running command is ended with SIGTERM when it gives a reason, and the limit ends one with SIGXFSZ', async () => {
        const fs = require('fs');
        const file = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'ovhost-watch-')), 'out');
        const { createSystemExecutor } = require('../lib/executor');
        const exec = createSystemExecutor();
        let checks = 0;
        const r = await exec.run('tail', ['-f', '/dev/null'], { watch: { everyMs: 5, check: async () => (++checks >= 2 ? 'room is gone' : null) } });
        assert.deepStrictEqual([r.code, r.signal, r.stopped, checks], [124, 'SIGTERM', 'room is gone', 2]);
        const cut = await exec.run('dd', ['if=/dev/zero', `of=${file}`, 'bs=1000', 'count=300'], { maxFileBytes: 100000 });
        assert.deepStrictEqual([cut.signal, fs.statSync(file).size], ['SIGXFSZ', 100000]);
        const hung = await exec.run('tail', ['-f', '/dev/null'], { watch: { everyMs: 5, silentMs: 40, check: () => new Promise(() => {}) } });
        assert.deepStrictEqual([hung.signal, /did not answer/.test(hung.stopped)], ['SIGTERM', true], 'a check that hangs is not a yes');
        assert.strictEqual((await exec.run('true', [], { watch: { everyMs: 60000, check: async () => 'never asked' } })).stopped, undefined, 'one that ends first is not stopped');
    }),

    test('a size or free space that is not a byte count is not room: the dump waits', async () => {
        const cases = {
            'NULL size': (host) => { host.psqlHandler = (d, sql) => (/pg_database_size/.test(sql) ? [{ bytes: '' }] : undefined); },
            'negative size': (host) => { host.pgDatabaseBytes = -1; },
            'fractional size': (host) => { host.pgDatabaseBytes = 0.5; },
            'zero size': (host) => { host.pgDatabaseBytes = 0; },
            'no free figure': (host) => { host.exec.statfs = async () => ({}); },
            'negative free': (host) => { host.statfsFree = -1; },
        };
        for (const [name, breakIt] of Object.entries(cases)) {
            const host = pgHost();
            breakIt(host);
            const r = await host.cli('backup', 'trade');
            assert.strictEqual(r.code, 0, `${name}: ${r.out}`);
            const [f] = lastRecord(host, 'trade').files;
            assert.deepStrictEqual([host.dumps.length, f.postponed], [0, true], name);
            assert.match(f.skipped, /cannot be read/, name);
        }
    }),

    test('a dump ended at its limit is not started again under that limit, even when the database looks smaller', async () => {
        const host = pgHost();
        host.pgDatabaseBytes = 10 * GB;                // pg_dump's archive can come out larger than the database
        seedDump(host, 8 * DAY, { bytes: 4 * GB });
        host.statfsFree = 30 * GB;
        host.dumpBytes = () => 20 * GB;
        await host.cli('backup', 'trade');
        const cut = lastRecord(host, 'trade').files[0].cutAt;
        assert.strictEqual(cut, 30 * GB - 16 * 1024 ** 3);
        const r = await host.cli('backup', 'trade');
        assert.strictEqual(r.code, 0, r.out);
        assert.strictEqual(host.dumps.length, 1, 'the same room does not start it again');
        assert.match(lastRecord(host, 'trade').files[0].skipped, new RegExp(`may need ${(Math.ceil(cut * 1.25) / 1e9).toFixed(1)} GB`));
    }),

    test('only the limit, or the watch, makes an ended dump a wait: a timeout or another signal is a failure, whatever the file size', async () => {
        for (const [end, failed] of [
            [(d, o) => ({ signal: 'SIGKILL', bytes: Math.floor(o.maxFileBytes) }), true],   // the 6 h timeout, at the limit by chance
            [(d, o) => ({ signal: 'SIGTERM', bytes: Math.floor(o.maxFileBytes) + 1 }), true],
            [() => ({ signal: 'SIGXFSZ', bytes: null }), false],                              // the limit, size unknown
            [() => ({ signal: null, bytes: null, stderr: 'pg_dump: error: could not write to output file: File too large' }), false],
        ]) {
            const host = pgHost();
            host.dumpEnd = end;
            const r = await host.cli('backup', 'trade');
            const [f] = lastRecord(host, 'trade').files;
            assert.deepStrictEqual([r.code !== 0, !!f.error, !!f.postponed], [failed, failed, !failed], `${end.toString()}: ${r.out}`);
            if (!failed) assert.strictEqual(f.cutAt, host.dumps[0].maxFileBytes && Math.floor(host.dumps[0].maxFileBytes));
            if (failed) assert.match(f.error, /ended by SIG(KILL|TERM)/);
        }
    }),

    test('pruning keeps the newest dump of each database that is really on disk, not one whose file is gone or changed', async () => {
        const { prune } = require('../lib/commands/backup');
        const host = pgHost(), base = '/var/backups/openvibe/trade', lines = [];
        const add = (stamp, file, { put = true, size = 1 } = {}) => {
            if (put) host.put(`${base}/${stamp}/${file}`, 'x'.repeat(size));
            else host.put(`${base}/${stamp}/objects.tar.gz`, 'x');
            lines.push(JSON.stringify({ service: 'trade', at: '2026-09-01T00:00:00Z', ok: true, dir: `${base}/${stamp}`, files: [{ name: 'x', file, bytes: 1 }] }));
        };
        add('20260801-030000', 'trade.dump');                       // the last one that is really there
        add('20260808-030000', 'trade.dump', { put: false });       // its directory is there, its dump is not
        add('20260815-030000', 'trade.dump', { size: 3 });          // a different file from the one recorded
        for (const d of ['01', '02', '03', '04', '05']) add(`202609${d}-030000`, 'objects.tar.gz');
        host.put(`${STATE}/backups/trade.jsonl`, `${lines.join('\n')}\n`);
        const { kept } = await prune({ exec: host.exec, inv: host.inv, log: () => {} }, 'trade', { daily: 2, weekly: 1 });
        assert.ok(kept.includes('20260801-030000'), `the only dump on disk: ${kept}`);
    }),

    test('pruning keeps the newest directory a drill can restore whole, although newer partial runs hold each part', async () => {
        const { prune } = require('../lib/commands/backup');
        const host = pgHost(), base = '/var/backups/openvibe/trade', lines = [];
        const svc = host.inv.services.trade;
        svc.databases.push({ ...svc.databases[0], name: 'ledger', database: 'ov_ledger' });
        const objects = (svc.objects || []).map((o) => `${o.name}.tar.gz`);
        const add = (stamp, ...names) => {
            for (const file of names) host.put(`${base}/${stamp}/${file}`, 'x');
            lines.push(JSON.stringify({ service: 'trade', at: '2026-09-01T00:00:00Z', ok: true, dir: `${base}/${stamp}`, files: names.map((file) => ({ name: 'x', file, bytes: 1 })) }));
        };
        add('20260701-030000', 'trade.dump', 'ledger.dump', ...objects);
        add('20260801-030000', 'trade.dump', 'ledger.dump', ...objects);   // the last whole one
        add('20260808-030000', 'trade.dump', ...objects);                  // ledger had to wait
        add('20260815-030000', 'ledger.dump', ...objects);                 // trade had to wait
        for (const d of ['01', '02', '03', '04', '05']) add(`202609${d}-030000`, 'objects.tar.gz');
        host.put(`${STATE}/backups/trade.jsonl`, `${lines.join('\n')}\n`);
        const { kept, removed } = await prune({ exec: host.exec, inv: host.inv, log: () => {} }, 'trade', { daily: 2, weekly: 1 });
        assert.deepStrictEqual(['20260801-030000', '20260808-030000', '20260815-030000'].filter((d) => !kept.includes(d)), [], `kept: ${kept}`);
        assert.ok(removed.includes('20260701-030000'), 'an older whole one still goes');
    }),

    test('each waiting database reports its own wait, from its first postponement since its last good dump', async () => {
        const host = pgHost();
        host.pgDatabases.add('ov_ledger');
        host.inv.services.trade.databases.push({ ...host.inv.services.trade.databases[0], name: 'ledger', database: 'ov_ledger' });
        const doc = JSON.parse(host.read('/etc/openvibe/host.json'));
        doc.services.trade.databases.push({ name: 'ledger', engine: 'postgresql', database: 'ov_ledger' });
        host.put('/etc/openvibe/host.json', JSON.stringify(doc), { mode: 0o640, owner: 'root' });
        host.put('/var/lib/prometheus/node-exporter/.keep', '');
        host.psqlHandler = (database, sql) => (/pg_database_size\('ov_ledger'\)/.test(sql) ? [{ bytes: String(54 * GB) }] : undefined);
        host.statfsFree = 25 * GB;
        const t0 = host.exec.now();
        await host.cli('backup', '--all');                          // ledger waits from t0; trade is dumped
        await host.exec.sleep(8 * DAY);
        host.pgBackups = [{ type: 'diff', timestamp: { stop: Math.floor(host.exec.now() / 1000) - 3600 } }];
        host.statfsFree = 10 * GB;
        await host.cli('backup', '--all');                          // trade is due again and waits from t0 + 8 days
        const since = (db) => Number(new RegExp(`^openvibe_backup_dump_waiting_since_timestamp_seconds\\{service="trade",database="${db}"\\} (\\d+)$`, 'm').exec(host.read(PROM))?.[1]);
        assert.deepStrictEqual([since('ov_ledger'), since('ov_trade')], [Math.floor(t0 / 1000), Math.floor((t0 + 8 * DAY) / 1000)]);
        assert.ok(!/openvibe_backup_dumps_postponed/.test(host.read(PROM)), 'no count of all the waiting ones');
    }),

    test('one dump on the host at a time: a backup started while another dump runs waits, and the first one is kept', async () => {
        const host = pgHost();
        host.alivePids.add(process.pid);
        const lockFile = `${STATE}/locks/_dump.lock`;
        host.statfsFree = 60 * GB;                                   // room for either dump alone, not for both
        host.psqlHandler = (database, sql) => (/pg_database_size/.test(sql) ? [{ bytes: String(25 * GB) }] : undefined);
        host.dumpBytes = () => 25 * GB;
        let inner = null;
        host.whileDumping = async (db) => {
            if (db === 'ov_trade' && !inner) {
                assert.ok(host.files.has(lockFile), 'the dump lock is held while pg_dump runs');
                inner = await host.cli('backup', 'live');            // a manual or pre-deploy backup, started meanwhile
            }
            if (db === 'ov_live') host.statfsFree = 10 * GB;         // both writing at once would take the 15 GiB
        };
        const r = await host.cli('backup', 'trade');
        assert.strictEqual(r.code, 0, r.out);
        assert.strictEqual(inner && inner.code, 0, inner && inner.out);
        assert.deepStrictEqual(host.dumps.map((d) => d.database), ['ov_trade'], 'the second dump never started');
        const [live] = lastRecord(host, 'live').files;
        assert.deepStrictEqual([live.postponed, live.file, live.endedAt], [true, undefined, undefined]);
        assert.match(live.skipped, /another database dump is running on this host/);
        const trade = lastRecord(host, 'trade');
        assert.ok(trade.files[0].file && host.files.has(`${trade.dir}/trade.dump`), 'the first dump finished and is kept');
        assert.ok(!host.files.has(lockFile), 'the lock is let go after the dump');
        // Still due: the next run dumps it.
        host.whileDumping = null;
        assert.strictEqual((await host.cli('backup', 'live')).code, 0);
        assert.ok(lastRecord(host, 'live').files[0].file, 'live is dumped once the other dump is done');
        assert.ok(!host.files.has(lockFile));
    }),

    test('the dump lock: held by another running ovhost it waits, left by a dead one it is taken, and one that cannot be taken is a failure', async () => {
        const lockFile = `${STATE}/locks/_dump.lock`;
        const held = pgHost();
        held.alivePids.add(4242);
        held.put(lockFile, JSON.stringify({ pid: 4242, at: new Date(held.exec.now()).toISOString() }));
        assert.strictEqual((await held.cli('backup', 'trade')).code, 0);
        assert.strictEqual(held.dumps.length, 0, 'no pg_dump while another one runs');
        assert.match(lastRecord(held, 'trade').files[0].skipped, /another database dump is running on this host/);
        assert.ok(held.files.has(lockFile), 'the other one keeps its lock');

        const dead = pgHost();
        dead.put(lockFile, JSON.stringify({ pid: 4243, at: new Date(dead.exec.now()).toISOString() }));
        assert.strictEqual((await dead.cli('backup', 'trade')).code, 0);
        assert.ok(lastRecord(dead, 'trade').files[0].file, 'a lock left by a process that is gone does not hold a dump up');
        assert.ok(!dead.files.has(lockFile));

        const broken = pgHost();
        const create = broken.exec.createExclusive;
        broken.exec.createExclusive = async (p, body) => { if (p === lockFile) throw new Error('EROFS: read-only file system'); return create(p, body); };
        const b = await broken.cli('backup', 'trade');
        assert.strictEqual(b.code, 2, b.out);
        assert.strictEqual(broken.dumps.length, 0, 'no pg_dump without the lock');
        const [f] = lastRecord(broken, 'trade').files;
        assert.deepStrictEqual([f.postponed, f.file], [undefined, undefined]);
        assert.match(f.error, /the dump lock could not be taken: EROFS/);
    }),

    test('two concurrent stale-lock recoveries: one takes the dump lock, the other is held off, and a late release leaves the next owner\'s lock', async () => {
        const lockFile = `${STATE}/locks/_dump.lock`;
        const stale = () => JSON.stringify({ pid: 4243, at: new Date(host.exec.now()).toISOString() });   // left by a dump that died
        // The second of two that found the same stale record decides only once the first has made its own lock: the
        // interleaving in which a blind remove takes the first one's lock away.
        const interleave = () => {
            let tookLock;
            const took = new Promise((resolve) => { tookLock = resolve; });
            let staleChecks = 0;
            const { pidAlive, createExclusive } = host.exec;
            host.exec.pidAlive = async (pid) => { if (pid === 4243 && ++staleChecks === 2) await took; return pidAlive(pid); };
            host.exec.createExclusive = async (p, body) => { const ok = await createExclusive(p, body); if (ok && p === lockFile) tookLock(); return ok; };
            return () => Object.assign(host.exec, { pidAlive, createExclusive });
        };
        const host = pgHost();
        host.alivePids.add(5001);
        host.alivePids.add(5002);
        host.put(lockFile, stale());
        let undo = interleave();
        const tries = await Promise.allSettled([lock.acquire(host.exec, host.inv, '_dump', 5001), lock.acquire(host.exec, host.inv, '_dump', 5002)]);
        undo();
        const won = tries.filter((t) => t.status === 'fulfilled');
        assert.strictEqual(won.length, 1, 'exactly one of the two holds the lock');
        const lost = tries.find((t) => t.status === 'rejected');
        assert.ok(lost.reason instanceof lock.LockedError, String(lost.reason));
        assert.match(lost.reason.message, /another ovhost operation on _dump is running \(pid 5001/);
        assert.strictEqual(JSON.parse(host.read(lockFile)).pid, 5001);
        await assert.rejects(lock.acquire(host.exec, host.inv, '_dump', 5002), lock.LockedError, 'a later try is held off by the live owner');
        assert.ok(![...host.files.keys()].some((p) => p.includes('_dump.lock.claim-')), 'no claim is left behind');

        // The owner dies with the lock; the next one takes it over; the first one's late release must not remove it.
        host.alivePids.delete(5001);
        const next = await lock.acquire(host.exec, host.inv, '_dump', 5002);
        assert.strictEqual(next.recoveredStale, true);
        await won[0].value.release();
        assert.strictEqual(host.read(lockFile) && JSON.parse(host.read(lockFile)).pid, 5002, 'the next owner keeps its lock');
        await next.release();
        assert.ok(!host.files.has(lockFile), 'its own release lets go');

        // A lock that cannot be read is not a free one: the error comes back and the record stays.
        host.put(lockFile, stale());
        const { readFile } = host.exec;
        host.exec.readFile = async (p) => { if (p === lockFile) throw new Error('EIO: i/o error'); return readFile(p); };
        await assert.rejects(lock.acquire(host.exec, host.inv, '_dump', 5002), (err) => !(err instanceof lock.LockedError) && /EIO/.test(err.message));
        host.exec.readFile = readFile;
        assert.strictEqual(JSON.parse(host.read(lockFile)).pid, 4243, 'the unread lock is left as it was');
        host.files.delete(lockFile);

        // Through ovhost itself: two backups that find the same stale lock at once run one dump; the other waits.
        host.put(lockFile, stale());
        host.alivePids.add(process.pid);
        host.psqlHandler = (database, sql) => (/pg_database_size/.test(sql) ? [{ bytes: String(1 * GB) }] : undefined);
        host.dumpBytes = () => 1 * GB;
        undo = interleave();
        let secondDump;
        const secondDumped = new Promise((resolve) => { secondDump = resolve; });
        const runs = { trade: host.cli('backup', 'trade'), live: host.cli('backup', 'live') };
        let first = null;
        host.whileDumping = async (db) => {
            // The first dump runs until the other backup is done or dumps beside it.
            if (first) { secondDump(); return; }
            first = db;
            await Promise.race([secondDumped, db === 'ov_trade' ? runs.live : runs.trade]);
        };
        const done = await Promise.all([runs.trade, runs.live]);
        undo();
        for (const r of done) assert.strictEqual(r.code, 0, r.out);
        assert.strictEqual(host.dumps.length, 1, 'one pg_dump on the host at a time');
        const waited = ['trade', 'live'].find((id) => lastRecord(host, id).files[0].postponed);
        assert.match(lastRecord(host, waited).files[0].skipped, /another database dump is running on this host/);
        assert.ok(!host.files.has(lockFile), 'the dump that ran let go');
    }),

    test('staging ownership: postgres owns the directory while pg_dump runs; all dumps use postgres', async () => {
        const host = pgHost();
        const stages = [];
        const mkdir = host.exec.mkdir;
        host.exec.mkdir = async (p, o) => { if (String(p).startsWith('/var/backups/openvibe.staging/')) stages.push([path.basename(p), o && o.owner]); return mkdir(p, o); };

        await host.cli('backup', 'trade');
        assert.deepStrictEqual(stages, [['trade-20260922-120000', 'postgres']], 'pg_dump must have a postgres-owned staging directory');
        assert.strictEqual(host.dumps[0].as, 'postgres');

        await host.cli('backup', 'live');
        assert.strictEqual(stages[1][1], 'postgres', 'every database dump uses postgres');
        assert.strictEqual(stages[1][0], 'live-20260922-120000');

        // Root takes every copy back once the staging directory is back to root:root.
        const copy = host.files.get(`${lastRecord(host, 'trade').dir}/trade.dump`);
        assert.deepStrictEqual([copy.owner, copy.mode], ['root', 0o600]);
    }),

    test('backup --all: PostgreSQL services in one run; verified differs from ok and failed', async () => {
        const host = pgHost();
        seedDump(host, 3 * DAY); // the weekly dump is not due: trade is verification-only this run
        const r = await host.cli('backup', '--all', '--json');
        assert.strictEqual(r.code, 0, r.out);
        const s = JSON.parse(r.out);
        assert.strictEqual(s.ok, true);
        assert.deepStrictEqual(s.services.map((x) => [x.service, x.status]), [['live', 'ok'], ['media', 'ok'], ['trade', 'verified']]);
        const trade = s.services.find((x) => x.service === 'trade');
        assert.strictEqual(trade.dir, null);
        assert.deepStrictEqual(trade.files, []);
        assert.strictEqual(trade.verified.ok, true);

        // A stale stanza then fails that service; the others are unaffected and the run exits 2.
        host.advance(1000);
        host.pgBackups = [{ type: 'full', timestamp: { stop: Math.floor(host.exec.now() / 1000) - 30 * 3600 } }];
        const bad = await host.cli('backup', '--all', '--json');
        assert.strictEqual(bad.code, 2);
        const s2 = JSON.parse(bad.out);
        assert.strictEqual(s2.ok, false);
        assert.deepStrictEqual(s2.services.map((x) => [x.service, x.status]), [['live', 'failed'], ['media', 'failed'], ['trade', 'failed']]);
    }),
]);
