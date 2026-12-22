'use strict';
/**
 * The component drill in docs/restore-drills.md ("Component drill: one optional check down and back"):
 * an inert fixture that walks one optional check of one service from ready to degraded and back to ready.
 *
 * Nothing here is a real service. `drill-cam` and `drill-peer` are loopback servers in this process that
 * answer with the real openvibe-shared/ready handler and a fixed clock; no inventory names them. Each step
 * is observed the two ordinary ways Host already has: deploy/scripts/ready-health.sh (the 5-minute
 * readiness metric) and lib/readiness.probe (what `ovhost deploy` waits on). The records the walk produces
 * must equal the records block in the doc, so the doc cannot drift from what the code does.
 *
 * What must hold, beyond matching the doc: the degraded step names only `media` on `drill-cam`; the peer
 * never changes; every answer stays HTTP 200 and the readiness metric stays 1 (one optional check is not an
 * outage, so nothing pages and no incident is opened); every check's time is the time of its own step (the
 * recovery rests on a fresh check, not an old one); and no failure text reaches a record.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { createReadiness } = require('openvibe-shared/ready');
const { test, runTests } = require('./helpers');
const readiness = require('../lib/readiness');
const { createSystemExecutor } = require('../lib/executor');

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'restore-drills.md');
const SCRIPT = path.join(ROOT, 'deploy', 'scripts', 'ready-health.sh');
const MARK = '<!-- component-drill-records -->';

// The walk: the media check answers, then refuses, then answers again; db always answers.
const STEPS = [
    { at: '2026-12-21T12:00:00.000Z', mediaUp: true },
    { at: '2026-12-21T12:05:00.000Z', mediaUp: false },
    { at: '2026-12-21T12:10:00.000Z', mediaUp: true },
];
const FAILURE_TEXT = 'connect ECONNREFUSED 127.0.0.1:9 token=fixture-secret';

/** The records block of the doc: the JSON lines in the fenced block right after the marker. */
function docRecords() {
    const text = fs.readFileSync(DOC, 'utf8');
    const at = text.indexOf(MARK);
    assert.ok(at >= 0, `docs/restore-drills.md has no ${MARK} block`);
    const m = /^```jsonl\n([\s\S]*?)^```$/m.exec(text.slice(at + MARK.length));
    assert.ok(m, 'the marker is followed by a ```jsonl block');
    return m[1].trim().split('\n').map((line) => JSON.parse(line));
}

function fixtureService(name, clock, { optionalCheck = null } = {}) {
    const checks = [{ name: 'db', required: true, check: () => true }];
    if (optionalCheck) checks.push({ name: 'media', required: false, check: optionalCheck });
    const ready = createReadiness({ service: name, release: 'f1x7ure', checks, now: () => new Date(clock.at) });
    const s = http.createServer((req, res) => {
        if (req.url === '/api/ready') return ready.handler(req, res);
        res.statusCode = 404;
        res.end();
    });
    return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
}

const readyUrl = (s) => `http://127.0.0.1:${s.address().port}/api/ready`;

function readyHealth(inventory, textfile) {
    return new Promise((resolve) => {
        execFile('bash', [SCRIPT], { timeout: 60000, env: { ...process.env, OVHOST_INVENTORY: inventory, TEXTFILE_DIR: textfile } },
            (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
    });
}

/** One ordinary record: names, states and times from the service's own answer, never its failure text. */
function record(observedAt, service, answer, metric, probe) {
    const body = JSON.parse(answer.body);
    return {
        observed_at: observedAt,
        service,
        http: answer.status,
        status: body.status,
        failed: body.failed,
        degraded: body.degraded,
        checks: Object.fromEntries(Object.entries(body.checks).map(([k, c]) => [k, { status: c.status, required: c.required, checked_at: c.checked_at }])),
        ready_metric: metric,
        deploy_probe_ok: probe.ok,
    };
}

async function walk() {
    const clock = { at: STEPS[0].at, mediaUp: true };
    const cam = await fixtureService('drill-cam', clock, { optionalCheck: () => (clock.mediaUp ? true : FAILURE_TEXT) });
    const peer = await fixtureService('drill-peer', clock);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'component-drill-'));
    const textfile = path.join(dir, 'textfile');
    fs.mkdirSync(textfile);
    const inventory = path.join(dir, 'host.json');
    fs.writeFileSync(inventory, JSON.stringify({
        host: 'drill-fixture',
        services: { 'drill-cam': { ready: { url: readyUrl(cam) } }, 'drill-peer': { ready: { url: readyUrl(peer) } } },
    }));
    const exec = createSystemExecutor();
    const records = [];
    const runs = [];
    try {
        for (const step of STEPS) {
            clock.at = step.at;
            clock.mediaUp = step.mediaUp;
            const run = await readyHealth(inventory, textfile);
            runs.push(run);
            for (const [id, s] of [['drill-cam', cam], ['drill-peer', peer]]) {
                const m = new RegExp(`^openvibe_service_ready\\{service="${id}"\\} ([01])$`, 'm').exec(run.stdout);
                const probe = await readiness.probe(exec, { ready: { url: readyUrl(s) } });
                const answer = await exec.http(readyUrl(s), { timeoutMs: 5000 });
                records.push(record(step.at, id, answer, m ? Number(m[1]) : null, probe));
            }
        }
    } finally {
        cam.close();
        peer.close();
    }
    return { records, runs };
}

runTests([
    test('the walk produces exactly the records in docs/restore-drills.md', async () => {
        const expected = docRecords();
        const { records } = await walk();
        assert.deepStrictEqual(records, expected);
    }),
    test('one optional check goes degraded and back; scope, times and status stay ordinary', async () => {
        const { records, runs } = await walk();
        const cam = records.filter((r) => r.service === 'drill-cam');
        const peer = records.filter((r) => r.service === 'drill-peer');
        assert.deepStrictEqual(cam.map((r) => r.status), ['ready', 'degraded', 'ready'], 'ready, degraded, ready again');
        assert.deepStrictEqual(cam.map((r) => r.degraded), [[], ['media'], []], 'only the optional check is named');
        assert.deepStrictEqual(cam[1].checks.media, { status: 'fail', required: false, checked_at: STEPS[1].at });
        assert.deepStrictEqual(peer.map((r) => r.status), ['ready', 'ready', 'ready'], 'the other service is untouched');
        for (const r of records) {
            assert.strictEqual(r.http, 200, `${r.service} at ${r.observed_at}: a degraded service still answers 200`);
            assert.deepStrictEqual(r.failed, [], 'no required check failed');
            assert.strictEqual(r.ready_metric, 1, 'the readiness metric never drops, so nothing pages');
            assert.strictEqual(r.deploy_probe_ok, true, 'a deploy would not roll back');
            for (const [name, c] of Object.entries(r.checks)) {
                assert.strictEqual(c.checked_at, r.observed_at, `${r.service}.${name}: the evidence is from its own step`);
            }
        }
        for (const run of runs) assert.strictEqual(run.status, 0, `ready-health exits 0, nothing is down: ${run.stderr}`);
        const all = JSON.stringify(records) + runs.map((r) => r.stdout + r.stderr).join('');
        assert.ok(!/ECONNREFUSED|fixture-secret|token=/.test(all), 'no failure text reaches a record or the metric');
    }),
    test('the fixture stays inert: its services are in no inventory and the doc says no incident is opened', () => {
        const example = fs.readFileSync(path.join(ROOT, 'host.example.json'), 'utf8');
        assert.ok(!/drill-cam|drill-peer/.test(example), 'the example inventory names no fixture service');
        const text = fs.readFileSync(DOC, 'utf8');
        const section = text.slice(text.indexOf('## Component drill'), text.indexOf(MARK));
        assert.match(section, /no incident/i);
        assert.match(section, /test\/component-drill\.test\.js/);
    }),
]);
