'use strict';
/**
 * The readiness check (deploy/scripts/ready-health.sh, docs/ready-health.md): every service in the host
 * inventory with a ready.url gets one GET with its ready.headers — 1 for a 2xx, 0 for any other answer or
 * no answer at all, no line without a ready URL — plus the last-run timestamp. The textfile collector's
 * file is replaced in one rename, and an inventory it cannot read leaves the previous file alone, so a
 * broken list is never green. The script runs for real here; the services are local HTTP servers.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');
const { createReadiness, skip } = require('openvibe-shared/ready');
const { test, runTests } = require('./helpers');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'scripts', 'ready-health.sh');
const PROM = 'openvibe_service_ready.prom';

function service(status, { location } = {}) {
    const s = http.createServer((req, res) => {
        s.hits.push({ url: req.url, headers: req.headers });
        res.statusCode = status;
        if (location) res.setHeader('location', location);
        res.end(status >= 500 ? 'not ready' : 'ok');
    });
    s.hits = [];
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
}

/** A service answering with the real openvibe-shared/ready handler and these checks. */
function sharedService(name, checks) {
    const ready = createReadiness({ service: name, checks });
    const s = http.createServer((req, res) => { s.hits.push({ url: req.url }); ready.handler(req, res); });
    s.hits = [];
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
}

/** A service answering this status with this JSON body. */
function jsonService(status, body) {
    const s = http.createServer((req, res) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
    });
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
}

/** A service answering this status with `chunk` written `times` times, so a body can be any size. */
function rawService(status, chunk, times = 1) {
    const s = http.createServer((req, res) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        let i = 0;
        const write = () => {
            while (i < times) {
                i += 1;
                if (!res.write(chunk)) { res.once('drain', write); return; }
            }
            res.end();
        };
        res.on('error', () => {});
        write();
    });
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
}

/**
 * A 200 that sends `bytes` of body and then never finishes (`end: 'stall'`, curl's 5 s limit ends it) or
 * drops the connection (`end: 'abort'`); `end: 'finish'` completes it.
 */
function unfinishedService(bytes, end) {
    const s = http.createServer((req, res) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/plain');
        res.on('error', () => {});
        res.write('x'.repeat(bytes), () => {
            if (end === 'finish') res.end();
            else if (end === 'abort') res.socket.destroy();
        });
    });
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
}

/**
 * A `date` for the script that reads the clock from the file $FAKE_CLOCK (epoch ms), so a test decides
 * what time the script sees without waiting; anything but +%s%3N and +%s goes to the real date.
 */
function fakeDate(dirPath) {
    const real = spawnSync('sh', ['-c', 'command -v date'], { encoding: 'utf8' }).stdout.trim();
    const bin = path.join(dirPath, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'date'), `#!/bin/sh
ms=$(cat "$FAKE_CLOCK")
case "$1" in
    +%s%3N) echo "$ms" ;;
    +%s) echo $((ms / 1000)) ;;
    *) exec ${real} "$@" ;;
esac
`, { mode: 0o755 });
    return bin;
}

/** An openvibe-shared/ready body written by hand: `service`, its time and checks (each checked at `at`). */
function readyBody(service, at, { degraded = [], failed = [], checks = {}, ...rest } = {}) {
    const all = Object.fromEntries(Object.entries(checks).map(([name, c]) => [name, { checked_at: at, latency_ms: 1, ...c }]));
    const status = failed.length ? 'not_ready' : degraded.length ? 'degraded' : 'ready';
    return { ready: !failed.length, status, service, checked_at: at, failed, degraded, skipped: [], checks: all, ...rest };
}

const originOf = (s) => `http://127.0.0.1:${s.address().port}`;

/** A port nothing listens on: the check is asked to meet a service that does not answer. */
function closedPort() {
    return new Promise((resolve) => {
        const s = http.createServer();
        s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
    });
}

function base() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'ready-health-'));
}

function textfileDir(dirPath) {
    const d = path.join(dirPath, 'textfile');
    fs.mkdirSync(d);
    return d;
}

function inventoryFile(dirPath, services) {
    const file = path.join(dirPath, 'host.json');
    fs.writeFileSync(file, JSON.stringify({ host: 'test-host', services }));
    return file;
}

function inventoryRaw(dirPath, body) {
    const file = path.join(dirPath, 'host.json');
    fs.writeFileSync(file, body);
    return file;
}

// execFile, not spawnSync: the services are servers in this process, and a blocked event loop could not
// answer them (every service would meet a timeout instead).
function run(inventory, textfile, env = {}) {
    return new Promise((resolve) => {
        execFile('bash', [SCRIPT], {
            timeout: 120000,
            env: { ...process.env, OVHOST_INVENTORY: inventory, TEXTFILE_DIR: textfile, ...env },
        }, (err, stdout, stderr) => resolve({ status: err ? (err.code == null ? null : err.code) : 0, stdout, stderr }));
    });
}

const prom = (textfile) => {
    try { return fs.readFileSync(path.join(textfile, PROM), 'utf8'); } catch { return null; }
};

runTests([
    test('every service with a ready URL is probed once; 2xx is 1, everything else 0, headers are sent', async () => {
        const ok = await service(200);
        const created = await service(201);
        const refused = await service(503);
        const broken = await service(500);
        const redirect = await service(302, { location: '/sign-in' });
        const gate = await service(401);
        const tools = await service(200);
        const dead = await closedPort();
        const dir = base();
        const textfile = textfileDir(dir);
        const inventory = inventoryFile(dir, {
            live: { ready: { url: `${originOf(ok)}/api/ready` } },
            codes: { ready: { url: `${originOf(created)}/api/ready` } },
            cam: { ready: { url: `${originOf(refused)}/api/ready` } },
            chat: { ready: { url: `${originOf(broken)}/api/ready` } },
            blog: { ready: { url: `${originOf(redirect)}/api/ready` } },
            ai: { ready: { url: `${originOf(gate)}/api/ready` } },
            work: { ready: { url: `http://127.0.0.1:${dead}/api/ready` } },
            tools: {
                ready: {
                    url: `${originOf(tools)}/api/ready`,
                    headers: { Host: 'openvibe.tools', Authorization: 'Bearer test-secret' },
                },
            },
            sites: { repo: '/opt/openvibe.sites' },
        });
        const r = await run(inventory, textfile);
        for (const s of [ok, created, refused, broken, redirect, gate, tools]) s.close();
        assert.strictEqual(r.status, 1, r.stderr);
        for (const s of [ok, created, refused, broken, redirect, gate, tools]) {
            assert.deepStrictEqual(s.hits.map((h) => h.url), ['/api/ready'], 'exactly one probe per service');
        }
        assert.strictEqual(tools.hits[0].headers.host, 'openvibe.tools', 'the inventory ready.headers are sent');
        assert.strictEqual(tools.hits[0].headers.authorization, 'Bearer test-secret');
        const file = prom(textfile);
        assert.match(file, /^# TYPE openvibe_service_ready gauge$/m);
        for (const id of ['live', 'codes', 'tools']) assert.match(file, new RegExp(`^openvibe_service_ready\\{service="${id}"\\} 1$`, 'm'));
        for (const id of ['cam', 'chat', 'blog', 'ai', 'work']) assert.match(file, new RegExp(`^openvibe_service_ready\\{service="${id}"\\} 0$`, 'm'), id);
        assert.ok(!/service="sites"/.test(file), 'a service with no ready URL gets no line');
        assert.match(file, /^openvibe_service_ready_last_run_timestamp \d+$/m);
        const lines = r.stdout.trim().split('\n');
        assert.deepStrictEqual(lines.slice(0, 8), [
            'openvibe_service_ready{service="ai"} 0',
            'openvibe_service_ready{service="blog"} 0',
            'openvibe_service_ready{service="cam"} 0',
            'openvibe_service_ready{service="chat"} 0',
            'openvibe_service_ready{service="codes"} 1',
            'openvibe_service_ready{service="live"} 1',
            'openvibe_service_ready{service="tools"} 1',
            'openvibe_service_ready{service="work"} 0',
        ]);
        assert.match(lines[8], /^openvibe_service_ready_last_run_timestamp \d+$/);
        assert.ok(Math.abs(Date.now() / 1000 - Number(lines[8].split(' ')[1])) < 60, 'the run timestamp is now');
        assert.ok(!/test-secret/.test(r.stdout) && !/test-secret/.test(r.stderr), 'a header secret is never printed');
        assert.deepStrictEqual(fs.readdirSync(textfile), [PROM], 'no temp file is left behind');
    }),
    test('a 200 "degraded" answer stays ready and writes openvibe_service_degraded for its own checks only', async () => {
        const healthy = await sharedService('live', [{ name: 'db', check: () => true }]);
        const optional = await sharedService('cam', [
            { name: 'db', check: () => true },
            { name: 'media', required: false, check: () => 'relay https://user:pw@relay.example/x?token=s3cret down' },
        ]);
        const skippedRequired = await sharedService('chat', [
            { name: 'db', check: () => true },
            { name: 'valkey', check: () => skip('not configured') },
        ]);
        const unverified = await sharedService('blog', [{ name: 'search', required: false, check: () => skip('not configured') }]);
        const down = await sharedService('games', [
            { name: 'db', check: () => 'no connection' },
            { name: 'media', required: false, check: () => false },
        ]);
        const odd = await jsonService(200, { status: 'degraded', degraded: ['ok', 'Bad Name', 'x"} 0\nopenvibe_service_ready{service="live"', 7, 'ok'] });
        const plain = await service(200);
        const servers = [healthy, optional, skippedRequired, unverified, down, odd, plain];
        const dir = base();
        const textfile = textfileDir(dir);
        const inventory = inventoryFile(dir, {
            live: { ready: { url: `${originOf(healthy)}/api/ready` } },
            cam: { ready: { url: `${originOf(optional)}/api/ready` } },
            chat: { ready: { url: `${originOf(skippedRequired)}/api/ready` } },
            blog: { ready: { url: `${originOf(unverified)}/api/ready` } },
            games: { ready: { url: `${originOf(down)}/api/ready` } },
            odd: { ready: { url: `${originOf(odd)}/api/ready` } },
            tools: { ready: { url: `${originOf(plain)}/api/ready` } },
        });
        const r = await run(inventory, textfile);
        for (const s of servers) s.close();
        assert.strictEqual(r.status, 1, 'only games (503) fails the run');
        const lines = r.stdout.trim().split('\n');
        assert.deepStrictEqual(lines.filter((l) => l.startsWith('openvibe_service_ready{')), [
            'openvibe_service_ready{service="blog"} 1',
            'openvibe_service_ready{service="cam"} 1',
            'openvibe_service_ready{service="chat"} 1',
            'openvibe_service_ready{service="games"} 0',
            'openvibe_service_ready{service="live"} 1',
            'openvibe_service_ready{service="odd"} 1',
            'openvibe_service_ready{service="tools"} 1',
        ], 'a degraded 200 is ready; only the 503 is 0');
        assert.deepStrictEqual(lines.filter((l) => l.startsWith('openvibe_service_degraded')), [
            'openvibe_service_degraded{service="blog",check="_unverified"} 1',
            'openvibe_service_degraded{service="cam",check="media"} 1',
            'openvibe_service_degraded{service="chat",check="valkey"} 1',
        ], 'each degraded check of its own service, nothing for healthy, plain or not-ready answers');
        assert.deepStrictEqual(lines.filter((l) => l.startsWith('openvibe_service_ready_state')), [
            'openvibe_service_ready_state{service="blog",state="degraded"} 1',
            'openvibe_service_ready_state{service="cam",state="degraded"} 1',
            'openvibe_service_ready_state{service="chat",state="degraded"} 1',
            'openvibe_service_ready_state{service="odd",state="unverified"} 1',
        ], 'a degraded list with no service, time or checks is unverified, not degraded checks of odd');
        const file = prom(textfile);
        assert.match(file, /^# TYPE openvibe_service_degraded gauge$/m);
        assert.strictEqual(file.match(/^openvibe_service_ready\{service="live"\}/gm).length, 1, 'a body cannot add a line');
        assert.ok(!/relay|s3cret|pw@|not configured|no connection/.test(file + r.stdout + r.stderr), 'no detail or error text');
        assert.match(lines[lines.length - 1], /^openvibe_service_ready_last_run_timestamp \d+$/);
        assert.deepStrictEqual(fs.readdirSync(textfile), [PROM], 'no temp file is left behind');
    }),
    test('only degraded services exit 0: degraded is not an outage', async () => {
        const optional = await sharedService('cam', [
            { name: 'db', check: () => true },
            { name: 'media', required: false, check: () => false },
        ]);
        const dir = base();
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, { cam: { ready: { url: originOf(optional) } } }), textfile);
        optional.close();
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(prom(textfile), /^openvibe_service_ready\{service="cam"\} 1$/m);
        assert.match(prom(textfile), /^openvibe_service_degraded\{service="cam",check="media"\} 1$/m);
    }),
    test('review: another service\'s answer is wrong_service, never the probed service\'s degraded checks; ready gauge and exit stay HTTP-only', async () => {
        // Synthetic Gallery's ready URL reaches Board (a mixed-up port): Board's degraded queue is not Gallery's.
        const board = await sharedService('board', [
            { name: 'db', check: () => true },
            { name: 'queue', required: false, check: () => false },
        ]);
        const boardDown = await sharedService('board', [{ name: 'db', check: () => false }]);
        const dir = base();
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, {
            gallery: { ready: { url: `${originOf(board)}/api/ready` } },
            photos: { ready: { url: `${originOf(boardDown)}/api/ready` } },
        }), textfile);
        board.close();
        boardDown.close();
        assert.strictEqual(r.status, 1, 'the exit code follows the HTTP code only: photos got a 503');
        const lines = r.stdout.trim().split('\n').filter((l) => !l.startsWith('openvibe_service_ready_last_run_timestamp'));
        assert.deepStrictEqual(lines, [
            'openvibe_service_ready{service="gallery"} 1',
            'openvibe_service_ready{service="photos"} 0',
            'openvibe_service_ready_state{service="gallery",state="wrong_service"} 1',
            'openvibe_service_ready_state{service="photos",state="wrong_service"} 1',
        ], 'wrong service, not gallery/queue');
        assert.ok(!/queue|board/.test(prom(textfile)), 'none of the other service\'s checks or names are written');
    }),
    test('review: the configured ready.service alias binds the body; an alias that is not a service id reads no body', async () => {
        const aliased = await sharedService('openvibe-gallery', [
            { name: 'db', check: () => true },
            { name: 'queue', required: false, check: () => false },
        ]);
        const unaliased = await sharedService('openvibe-gallery', [
            { name: 'db', check: () => true },
            { name: 'queue', required: false, check: () => false },
        ]);
        const badAlias = await sharedService('gallery', [
            { name: 'db', check: () => true },
            { name: 'queue', required: false, check: () => false },
        ]);
        const dir = base();
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, {
            gallery: { ready: { url: originOf(aliased), service: 'openvibe-gallery' } },
            board: { ready: { url: originOf(unaliased) } },
            cam: { ready: { url: originOf(badAlias), service: 'Not An Id' } },
        }), textfile);
        for (const s of [aliased, unaliased, badAlias]) s.close();
        assert.strictEqual(r.status, 0, r.stderr);
        const lines = r.stdout.trim().split('\n').filter((l) => !l.startsWith('openvibe_service_ready{') && !l.startsWith('openvibe_service_ready_last'));
        assert.deepStrictEqual(lines, [
            'openvibe_service_ready_state{service="board",state="wrong_service"} 1',
            'openvibe_service_ready_state{service="gallery",state="degraded"} 1',
            'openvibe_service_degraded{service="gallery",check="queue"} 1',
        ]);
        assert.match(r.stderr, /cam: ready\.service is not a service id; its ready body is not read/);
        assert.match(r.stdout, /^openvibe_service_ready\{service="cam"\} 1$/m, 'the HTTP gauge is unchanged');
    }),
    test('review: stale, incomplete and contradictory 2xx bodies are read as ovhost status reads them; only a fresh own body is degraded', async () => {
        const now = Date.now();
        const fresh = new Date(now - 1000).toISOString();
        const old = new Date(now - 3600e3).toISOString();
        const queueDown = { db: { status: 'ok', required: true }, queue: { status: 'fail', required: false } };
        const servers = {
            fresh: await jsonService(200, readyBody('fresh', fresh, { degraded: ['queue'], checks: queueDown })),
            stale: await jsonService(200, readyBody('stale', old, { degraded: ['queue'], checks: queueDown })),
            nochecks: await jsonService(200, { status: 'degraded', service: 'nochecks', checked_at: fresh, degraded: ['queue'] }),
            notime: await jsonService(200, { ...readyBody('notime', fresh, { degraded: ['queue'], checks: queueDown }), checked_at: 'yesterday' }),
            contra: await jsonService(200, readyBody('contra', fresh, { failed: ['db'], degraded: ['queue'], checks: { db: { status: 'fail', required: true } } })),
            healthy: await jsonService(200, readyBody('healthy', fresh, { checks: { db: { status: 'ok', required: true } } })),
            plain: await service(200),
        };
        const dir = base();
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, Object.fromEntries(Object.entries(servers).map(([id, s]) => [id, { ready: { url: originOf(s) } }]))), textfile);
        for (const s of Object.values(servers)) s.close();
        assert.strictEqual(r.status, 0, 'every answer was 2xx: the exit code is unchanged');
        const lines = r.stdout.trim().split('\n');
        assert.strictEqual(lines.filter((l) => / 1$/.test(l) && l.startsWith('openvibe_service_ready{')).length, 7, 'every 2xx is still openvibe_service_ready 1');
        assert.deepStrictEqual(lines.filter((l) => l.startsWith('openvibe_service_ready_state') || l.startsWith('openvibe_service_degraded')), [
            'openvibe_service_ready_state{service="contra",state="not_ready"} 1',
            'openvibe_service_ready_state{service="fresh",state="degraded"} 1',
            'openvibe_service_degraded{service="fresh",check="queue"} 1',
            'openvibe_service_ready_state{service="nochecks",state="unverified"} 1',
            'openvibe_service_ready_state{service="notime",state="unverified"} 1',
            'openvibe_service_ready_state{service="stale",state="stale"} 1',
        ], 'only the fresh, complete, own body names degraded checks; healthy and plain write nothing more');
    }),
    test('review follow-up: at most 256 KiB of a body is kept; a cut JSON body is unverified, the HTTP code still counts', async () => {
        const fresh = new Date(Date.now() - 1000).toISOString();
        // A body whose first part is a valid degraded answer, then 4 MiB more: it cannot be read whole.
        const head = JSON.stringify(readyBody('big', fresh, { degraded: ['queue'], checks: { db: { status: 'ok', required: true }, queue: { status: 'fail', required: false } } }));
        const big = await rawService(200, `${head.slice(0, -1)},"pad":"${'x'.repeat(4 * 1024 * 1024)}"}`);
        const bigText = await rawService(200, 'x'.repeat(64 * 1024), 64);
        const dir = base();
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, { big: { ready: { url: originOf(big) } }, text: { ready: { url: originOf(bigText) } } }), textfile);
        big.close();
        bigText.close();
        assert.strictEqual(r.status, 0, r.stderr);
        const lines = r.stdout.trim().split('\n').filter((l) => !l.startsWith('openvibe_service_ready_last'));
        assert.deepStrictEqual(lines, [
            'openvibe_service_ready{service="big"} 1',
            'openvibe_service_ready{service="text"} 1',
            'openvibe_service_ready_state{service="big",state="unverified"} 1',
        ], 'a cut JSON body is never read by its first part; a long plain 2xx stays plain');
        const script = fs.readFileSync(SCRIPT, 'utf8');
        assert.match(script, /^BODY_MAX=262144$/m);
        assert.match(script, /\| \{ head -c \$\(\(BODY_MAX \+ 1\)\) > "\$body"; cat > \/dev\/null; \}/, 'curl writes through head, so no more than BODY_MAX+1 bytes reach the disk; the rest is read and dropped');
    }),
    test('timeout-parity: a capped 2xx body keeps at most 256 KiB, and an answer that never finishes is still 0 as before', async () => {
        // 1 MiB (more than the 256 KiB kept) of a 200, then: nothing more until curl's 5 s limit, a dropped
        // connection, or a proper end. Before the body was kept, curl read all of it: the first two were a
        // timeout or a broken answer (0), the last a 2xx (1). Keeping the first 256 KiB changes none of that.
        const stall = await unfinishedService(1024 * 1024, 'stall');
        const abort = await unfinishedService(1024 * 1024, 'abort');
        const finish = await unfinishedService(1024 * 1024, 'finish');
        const dir = base();
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, {
            stall: { ready: { url: originOf(stall) } },
            abort: { ready: { url: originOf(abort) } },
            finish: { ready: { url: originOf(finish) } },
        }), textfile);
        for (const s of [stall, abort, finish]) { s.closeAllConnections(); s.close(); }
        assert.strictEqual(r.status, 1, 'an answer that never finished fails the run, as before');
        const lines = r.stdout.trim().split('\n').filter((l) => !l.startsWith('openvibe_service_ready_last'));
        assert.deepStrictEqual(lines, [
            'openvibe_service_ready{service="abort"} 0',
            'openvibe_service_ready{service="finish"} 1',
            'openvibe_service_ready{service="stall"} 0',
        ], 'the HTTP result is the legacy one; the kept bytes add nothing for a plain body');
        const script = fs.readFileSync(SCRIPT, 'utf8');
        assert.doesNotMatch(script, /-ne 23/, 'curl\'s "could not write the rest" is never taken for a finished answer');
    }),
    test('component-evidence: a fresh body names a degraded check only with its own fresh, agreeing evidence, judged when the answer completed', async () => {
        // The script's clock is a file: T0 when the run starts. The `edge` service moves it 4 s on while it
        // answers (an answer that took 4 s), so its body, 898 s old when asked, is 902 s old when it completed.
        const T0 = Date.parse('2026-12-22T12:00:00.000Z');
        const iso = (ms) => new Date(ms).toISOString();
        const dir = base();
        const clock = path.join(dir, 'clock');
        fs.writeFileSync(clock, String(T0));
        const fresh = iso(T0 - 1000);
        const old = iso(T0 - 3600e3);
        const db = { status: 'ok', required: true };
        const failedMedia = { status: 'fail', required: false };
        const bodies = {
            // Current evidence: named.
            current: readyBody('current', fresh, { degraded: ['media'], checks: { db, media: failedMedia } }),
            // The service is fresh; the optional check's own evidence is stale, missing or contradicts the list.
            stalemedia: readyBody('stalemedia', fresh, { degraded: ['media'], checks: { db, media: { ...failedMedia, checked_at: old } } }),
            notime: readyBody('notime', fresh, { degraded: ['media'], checks: { db, media: { ...failedMedia, checked_at: undefined } } }),
            noentry: readyBody('noentry', fresh, { degraded: ['media'], checks: { db } }),
            saysok: readyBody('saysok', fresh, { degraded: ['media'], checks: { db, media: { status: 'ok', required: false } } }),
            unlisted: readyBody('unlisted', fresh, { checks: { db, media: failedMedia } }),
            // Listed, fresh, optional, but the check states no status: no evidence that it failed.
            nostatus: readyBody('nostatus', fresh, { degraded: ['media'], checks: { db, media: { required: false } } }),
            // Its check failed explicitly and freshly, but the body has no `degraded` list to agree with it.
            nolist: { ...readyBody('nolist', fresh, { degraded: ['media'], checks: { db, media: failedMedia } }), degraded: undefined },
            edge: readyBody('edge', iso(T0 - 898e3), { degraded: ['media'], checks: { db, media: failedMedia } }),
            // Two listed checks: media's evidence is current, cache's is an hour old. media is named, and cache,
            // which is not known to be degraded now, is _unverified instead of its name (not dropped).
            mixed: readyBody('mixed', fresh, { degraded: ['cache', 'media'], checks: { db, media: failedMedia, cache: { ...failedMedia, checked_at: old } } }),
        };
        const servers = {};
        for (const [id, body] of Object.entries(bodies)) {
            const s = http.createServer((req, res) => {
                if (id === 'edge') fs.writeFileSync(clock, String(T0 + 4000));
                res.statusCode = 200;
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify(body));
            });
            await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
            servers[id] = s;
        }
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, Object.fromEntries(Object.keys(bodies).map((id) => [id, { ready: { url: originOf(servers[id]) } }]))), textfile, {
            PATH: `${fakeDate(dir)}:${process.env.PATH}`,
            FAKE_CLOCK: clock,
        });
        for (const s of Object.values(servers)) s.close();
        assert.strictEqual(r.status, 0, r.stderr);
        const lines = r.stdout.trim().split('\n');
        assert.strictEqual(lines.filter((l) => /^openvibe_service_ready\{.*\} 1$/.test(l)).length, 10, 'every 2xx is still ready 1');
        assert.deepStrictEqual(lines.filter((l) => l.startsWith('openvibe_service_ready_state') || l.startsWith('openvibe_service_degraded')), [
            'openvibe_service_ready_state{service="current",state="degraded"} 1',
            'openvibe_service_degraded{service="current",check="media"} 1',
            'openvibe_service_ready_state{service="edge",state="stale"} 1',
            'openvibe_service_ready_state{service="mixed",state="degraded"} 1',
            'openvibe_service_degraded{service="mixed",check="media"} 1',
            'openvibe_service_degraded{service="mixed",check="_unverified"} 1',
            'openvibe_service_ready_state{service="noentry",state="degraded"} 1',
            'openvibe_service_degraded{service="noentry",check="_unverified"} 1',
            'openvibe_service_ready_state{service="nolist",state="degraded"} 1',
            'openvibe_service_degraded{service="nolist",check="_unverified"} 1',
            'openvibe_service_ready_state{service="nostatus",state="degraded"} 1',
            'openvibe_service_degraded{service="nostatus",check="_unverified"} 1',
            'openvibe_service_ready_state{service="notime",state="degraded"} 1',
            'openvibe_service_degraded{service="notime",check="_unverified"} 1',
            'openvibe_service_ready_state{service="saysok",state="degraded"} 1',
            'openvibe_service_degraded{service="saysok",check="_unverified"} 1',
            'openvibe_service_ready_state{service="stalemedia",state="degraded"} 1',
            'openvibe_service_degraded{service="stalemedia",check="_unverified"} 1',
            'openvibe_service_ready_state{service="unlisted",state="degraded"} 1',
            'openvibe_service_degraded{service="unlisted",check="_unverified"} 1',
        ], 'only current evidence names media; the rest stay degraded with no component named');
        // The same reading `ovhost status` makes, at the time each answer completed.
        const { readyState } = require('../lib/ready-state');
        for (const [id, body] of Object.entries(bodies)) {
            const nowMs = id === 'current' ? T0 : T0 + 4000;   // services run in id order; edge moved the clock
            const st = readyState({ ok: true, status: 200, body: JSON.stringify(body) }, { nowMs, service: id });
            const state = lines.find((l) => l.startsWith(`openvibe_service_ready_state{service="${id}"`));
            assert.ok(state && state.includes(`state="${st.state}"`), `${id}: the script says what status says (${st.state})`);
            const named = lines.filter((l) => l.startsWith(`openvibe_service_degraded{service="${id}"`)).map((l) => l.match(/check="([^"]+)"/)[1]);
            assert.deepStrictEqual(named, st.state === 'degraded' ? [...st.degraded, ...(!st.degraded.length || st.unconfirmed.length ? ['_unverified'] : [])] : [], id);
        }
        assert.ok(!/check="media"\} 1$/m.test(lines.filter((l) => !l.includes('service="current"') && !l.includes('service="mixed"')).join('\n')), 'no other service names media');
    }),
    test('merge with main\'s synthetic rule: a demo/QA check never writes a degraded line and never keeps a service from ready', async () => {
        const fresh = new Date().toISOString();
        const db = { status: 'ok', required: true };
        const failedMedia = { status: 'fail', required: false };
        const demo = { status: 'fail', required: false, synthetic: true, error: 'demo-secret-detail' };
        const bodies = {
            // Only a synthetic check is listed: not degraded (lib/ready-state.js, #671), so no line beyond ready 1.
            demoonly: readyBody('demoonly', fresh, { degraded: ['demo'], checks: { db, demo } }),
            // A synthetic check beside a real one: the real one is named, the synthetic one is neither named
            // nor read as unconfirmed evidence (_unverified).
            demobeside: readyBody('demobeside', fresh, { degraded: ['demo', 'media'], checks: { db, media: failedMedia, demo } }),
            // A `synthetic` map that is not a map of named results is unverified and hides nothing.
            badmap: readyBody('badmap', fresh, { degraded: ['media'], checks: { db, media: failedMedia }, synthetic: 'demo' }),
        };
        const servers = {};
        for (const [id, body] of Object.entries(bodies)) servers[id] = await jsonService(200, body);
        // openvibe-shared/ready itself: the failing synthetic check goes to its own map, never `degraded`.
        servers.cam = await sharedService('cam', [
            { name: 'db', check: async () => true },
            { name: 'media', required: false, check: async () => { throw new Error('media-secret-detail'); } },
            { name: 'demo', synthetic: true, check: async () => { throw new Error('demo-secret-detail'); } },
        ]);
        const dir = base();
        const textfile = textfileDir(dir);
        const r = await run(inventoryFile(dir, Object.fromEntries(Object.keys(servers).map((id) => [id, { ready: { url: originOf(servers[id]) } }]))), textfile);
        for (const s of Object.values(servers)) s.close();
        assert.strictEqual(r.status, 0, r.stderr);
        const lines = r.stdout.trim().split('\n');
        assert.strictEqual(lines.filter((l) => /^openvibe_service_ready\{.*\} 1$/.test(l)).length, 4, 'every 2xx is still ready 1');
        assert.deepStrictEqual(lines.filter((l) => l.startsWith('openvibe_service_ready_state') || l.startsWith('openvibe_service_degraded')), [
            'openvibe_service_ready_state{service="badmap",state="unverified"} 1',
            'openvibe_service_ready_state{service="cam",state="degraded"} 1',
            'openvibe_service_degraded{service="cam",check="media"} 1',
            'openvibe_service_ready_state{service="demobeside",state="degraded"} 1',
            'openvibe_service_degraded{service="demobeside",check="media"} 1',
        ], 'a synthetic check is never a degraded component, and alone it leaves the service ready');
        assert.ok(!/check="demo"|secret-detail/.test(prom(textfile) + r.stdout + r.stderr), 'no synthetic name or detail text is written');
    }),
    test('all 2xx exits 0, a service without a ready URL is skipped, and the file is replaced in one rename', async () => {
        const live = await service(200);
        const blog = await service(204);
        const dir = base();
        const textfile = textfileDir(dir);
        const inventory = inventoryFile(dir, {
            live: { ready: { url: originOf(live) } },
            blog: { ready: { url: `${originOf(blog)}/api/ready` } },
            sites: { repo: '/opt/openvibe.sites' },
        });
        let r = await run(inventory, textfile);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(prom(textfile), /^openvibe_service_ready\{service="live"\} 1$/m);
        assert.match(prom(textfile), /^openvibe_service_ready\{service="blog"\} 1$/m);
        assert.ok(!/service="sites"/.test(prom(textfile)));
        const first = fs.statSync(path.join(textfile, PROM)).ino;
        const firstTs = Number(prom(textfile).match(/last_run_timestamp (\d+)/)[1]);
        await new Promise((resolve) => setTimeout(resolve, 1100));
        r = await run(inventory, textfile);
        assert.strictEqual(r.status, 0, r.stderr);
        const second = fs.statSync(path.join(textfile, PROM)).ino;
        const secondTs = Number(prom(textfile).match(/last_run_timestamp (\d+)/)[1]);
        assert.notStrictEqual(second, first, 'a rename, not a rewrite in place');
        assert.ok(secondTs > firstTs, 'the run timestamp moves');
        assert.deepStrictEqual([live.hits.length, blog.hits.length], [2, 2]);
        live.close();
        blog.close();
    }),
    test('an inventory it cannot read, is not JSON, or names no ready URL keeps the previous file', async () => {
        const dir = base();
        const textfile = textfileDir(dir);
        fs.writeFileSync(path.join(textfile, PROM), 'openvibe_service_ready{service="live"} 1\n');
        const before = prom(textfile);
        let r = await run(path.join(dir, 'absent.json'), textfile);
        assert.strictEqual(r.status, 2);
        assert.match(r.stderr, /cannot read the inventory file/);
        r = await run(inventoryRaw(dir, '<html>502</html>'), textfile);
        assert.strictEqual(r.status, 2);
        assert.match(r.stderr, /is not JSON/);
        r = await run(inventoryFile(dir, { live: { repo: '/opt/openvibe.live' } }), textfile);
        assert.strictEqual(r.status, 2);
        assert.match(r.stderr, /names no service with a ready URL/);
        r = await run(inventoryFile(dir, {}), textfile);
        assert.strictEqual(r.status, 2);
        assert.match(r.stderr, /names no service with a ready URL/);
        assert.strictEqual(prom(textfile), before, 'an inventory that cannot be checked is not green');
    }),
    test('without the collector directory nothing is written, and the lines are still printed', async () => {
        const ok = await service(200);
        const dir = base();
        const inventory = inventoryFile(dir, { live: { ready: { url: originOf(ok) } } });
        const absent = path.join(dir, 'no-collector-here');
        const r = await run(inventory, absent);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(r.stdout, /^openvibe_service_ready\{service="live"\} 1$/m);
        assert.match(r.stdout, /^openvibe_service_ready_last_run_timestamp \d+$/m);
        assert.ok(!fs.existsSync(path.join(absent, PROM)), 'nothing to write to, nothing written');
        ok.close();
    }),
    test('the timer is every 5 minutes, the rules page on a service that stays not ready or a check that stops', () => {
        const root = path.join(__dirname, '..');
        const timer = fs.readFileSync(path.join(root, 'deploy', 'systemd', 'openvibe-readyhealth.timer'), 'utf8');
        assert.match(timer, /^OnBootSec=5min$/m);
        assert.match(timer, /^OnUnitActiveSec=5min$/m);
        assert.match(timer, /^WantedBy=timers\.target$/m);
        const unit = fs.readFileSync(path.join(root, 'deploy', 'systemd', 'openvibe-readyhealth.service'), 'utf8');
        assert.match(unit, /^ExecStart=\/usr\/local\/lib\/openvibe-host\/deploy\/scripts\/ready-health\.sh$/m);
        assert.match(unit, /^Environment=OVHOST_INVENTORY=\/etc\/openvibe\/host\.json$/m);
        assert.match(unit, /^User=root$/m);
        const rules = fs.readFileSync(path.join(root, 'deploy', 'prometheus', 'openvibe-rules.yml'), 'utf8');
        assert.match(rules, /- alert: OpenVibeServiceNotReady\n\s+expr: openvibe_service_ready == 0\n\s+for: 15m\n\s+labels: \{ severity: page \}/);
        const notReady = rules.slice(rules.indexOf('alert: OpenVibeServiceNotReady'), rules.indexOf('alert: OpenVibeServiceReadyMissed'));
        assert.match(notReady, /summary: ".*\$labels\.service.*\/api\/ready/);
        assert.match(rules, /- alert: OpenVibeServiceReadyMissed\n\s+expr: time\(\) - openvibe_service_ready_last_run_timestamp > 20 \* 60 or absent\(openvibe_service_ready_last_run_timestamp\)\n\s+for: 5m\n\s+labels: \{ severity: page \}/);
        const doc = fs.readFileSync(path.join(root, 'docs', 'ready-health.md'), 'utf8');
        assert.match(doc, /openvibe_service_ready_last_run_timestamp/);
        assert.match(doc, /openvibe-readyhealth\.timer/);
        const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
    }),
]);
