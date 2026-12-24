'use strict';
// promtool over the shipped alert rules: `promtool check rules` on deploy/prometheus/openvibe-rules.yml and
// `promtool test rules` on deploy/prometheus/openvibe-rules.test.yml (a degraded service fires after an hour, an old
// probe file does not). Then the same tests against two broken copies of OpenVibeServiceDegraded, so the cases are
// shown to catch a rule that fires too early or reads an old file. promtool comes from $PROMTOOL (CI fetches a pinned
// one with scripts/promtool.sh) or the PATH; without it only the test file's shape is checked and the file skips.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = path.join(__dirname, '..', 'deploy', 'prometheus');
const rulesFile = path.join(dir, 'openvibe-rules.yml');
const testsFile = path.join(dir, 'openvibe-rules.test.yml');
const rules = fs.readFileSync(rulesFile, 'utf8');
const tests = fs.readFileSync(testsFile, 'utf8');

// The shape, checked everywhere: the tests load the shipped rules and hold both cases.
assert.ok(/^rule_files:\n {2}- openvibe-rules\.yml\n/m.test(tests), 'the tests load the shipped rules file');
const fires = tests.slice(tests.indexOf('- name: a degraded service fires after an hour\n'), tests.indexOf('- name: an old probe file does not fire\n'));
const old = tests.slice(tests.indexOf('- name: an old probe file does not fire\n'));
assert.ok(fires.length > 0 && old.length > 0, 'both cases exist, in order');
assert.ok(/eval_time: 59m\n\s+alertname: OpenVibeServiceDegraded\n\s+exp_alerts: \[\]/.test(fires), 'not before the hour');
assert.ok(/eval_time: 61m\n\s+alertname: OpenVibeServiceDegraded\n\s+exp_alerts:\n\s+- exp_labels: \{ severity: ticket, service: cam \}/.test(fires), 'one ticket for that service after the hour');
assert.ok(/values: '0\+60x\d+ 1800x\d+'/.test(old) && !/alertname: OpenVibeServiceDegraded\n\s+exp_alerts:\n/.test(old), 'a probe that stopped never fires the degraded alert');
assert.ok(/alertname: OpenVibeServiceReadyMissed\n\s+exp_alerts:\n\s+- exp_labels: \{ severity: page \}/.test(old), 'the stopped probe pages as ReadyMissed instead');
assert.ok(fs.readFileSync(path.join(__dirname, '..', 'docs', 'ready-health.md'), 'utf8').includes('promtool test rules deploy/prometheus/openvibe-rules.test.yml'), 'the readiness doc names the tests');

function findPromtool() {
    if (process.env.PROMTOOL) {
        assert.ok(fs.existsSync(process.env.PROMTOOL), `PROMTOOL=${process.env.PROMTOOL} does not exist`);
        return process.env.PROMTOOL;
    }
    const probe = spawnSync('promtool', ['--version'], { encoding: 'utf8' });
    return probe.status === 0 ? 'promtool' : null;
}
const promtool = findPromtool();
if (!promtool) {
    console.log('prometheus rules (promtool): skipped (promtool is not installed here; CI fetches a pinned one)');
    process.exit(0);
}
const run = (...args) => spawnSync(promtool, args, { encoding: 'utf8', timeout: 60000 });
const said = (r) => `${r.stdout || ''}${r.stderr || ''}`;

const check = run('check', 'rules', rulesFile);
assert.strictEqual(check.status, 0, `promtool check rules failed:\n${said(check)}`);
assert.ok(/SUCCESS: \d+ rules found/.test(said(check)), said(check));
const pass = run('test', 'rules', testsFile);
assert.strictEqual(pass.status, 0, `promtool test rules failed:\n${said(pass)}`);

// The cases have teeth: each broken rule fails the case written for it.
const marker = '- alert: OpenVibeServiceDegraded\n';
assert.ok(rules.includes(marker));
const head = rules.slice(0, rules.indexOf(marker));
const degradedRule = rules.slice(rules.indexOf(marker), rules.indexOf('\n      - alert:', rules.indexOf(marker)));
const tail = rules.slice(head.length + degradedRule.length);
const broken = [
    ['no freshness guard', degradedRule.replace(' and on () (time() - openvibe_service_ready_last_run_timestamp < 20 * 60)', ''), 'an old probe file does not fire'],
    ['for: 30m', degradedRule.replace('for: 1h', 'for: 30m'), 'a degraded service fires after an hour'],
];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-promtool-'));
try {
    for (const [label, rule, failing] of broken) {
        assert.notStrictEqual(rule, degradedRule, `${label}: the rule text to break is still there`);
        fs.writeFileSync(path.join(tmp, 'openvibe-rules.yml'), head + rule + tail);
        fs.copyFileSync(testsFile, path.join(tmp, 'openvibe-rules.test.yml'));
        const r = run('test', 'rules', path.join(tmp, 'openvibe-rules.test.yml'));
        assert.notStrictEqual(r.status, 0, `${label}: promtool test rules should fail`);
        assert.ok(said(r).includes(failing), `${label}: the failing case is named\n${said(r)}`);
    }
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('prometheus rules (promtool): rules valid; a degraded service fires after an hour, an old probe file does not, and both broken rules are caught');
