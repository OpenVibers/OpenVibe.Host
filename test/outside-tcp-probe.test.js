'use strict';
/**
 * The approved outside TCP probe (deploy/scripts/outside-tcp-probe.sh, docs/host-firewall.md): run on the host, it
 * has an observer reached over SSH open one plain TCP connection to the management port, and exits 0 reached,
 * 1 refused, 3 no answer, 2 usage. `ssh` here is a fake on PATH that hands the probe's check to a local sh, the
 * way the observer's sh gets it, with the documentation address pointed at 127.0.0.1 and /etc/machine-id at a
 * file of the test's: so the check itself runs for real against a local listener and a closed port.
 */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { test, runTests } = require('./helpers');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'scripts', 'outside-tcp-probe.sh');
const ADDR = '203.0.113.10';

const FAKE_SSH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done; shift
printf 'target %s\\n' "$1" >> "$FAKE_LOG"; shift
case "\${FAKE_SSH:-run}" in
  down) cat >/dev/null; exit 255 ;;
  hang) cat >/dev/null; exec sleep 60 ;;
  say) cat >/dev/null; printf '%b' "$FAKE_SAY"; exit "\${FAKE_RC:-0}" ;;
esac
args=()
for a in "$@"; do [ "$a" = "${ADDR}" ] && a=127.0.0.1; args+=("$a"); done
if [ -n "\${FAKE_MID:-}" ]; then sed "s#/etc/machine-id#$FAKE_MID#g" | "\${args[@]}"; else "\${args[@]}"; fi
`;

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-probe-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
    const mid = path.join(dir, 'observer-machine-id');
    fs.writeFileSync(mid, 'observer0000000000000000000000ff\n');
    return { dir, bin, mid, log: path.join(dir, 'ssh.log') };
}

function envFor(s, extra = {}) {
    return { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, FAKE_LOG: s.log, FAKE_MID: s.mid, ...extra };
}

/** Async, so a listener in this process can accept while the probe runs. */
function probe(s, args, extra) {
    return new Promise((resolve) => {
        const started = Date.now();
        const p = spawn('bash', [SCRIPT, ...args], { env: envFor(s, extra) });
        let stdout = '', stderr = '';
        p.stdout.on('data', (d) => { stdout += d; });
        p.stderr.on('data', (d) => { stderr += d; });
        p.on('close', (status) => resolve({ status, stdout, stderr, ms: Date.now() - started }));
    });
}

const sshLog = (s) => (fs.existsSync(s.log) ? fs.readFileSync(s.log, 'utf8') : '');

function listener() {
    return new Promise((resolve) => {
        const srv = net.createServer((sock) => {
            srv.connections += 1;
            sock.on('data', (d) => { srv.bytes += d.length; });
        });
        srv.connections = 0;
        srv.bytes = 0;
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}

function closedPort() {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    });
}

runTests([
    test('reached: the observer opens the management port, sends nothing, and the probe exits 0', async () => {
        const s = setup();
        const srv = await listener();
        const r = await probe(s, [ADDR, String(srv.address().port)]);
        assert.strictEqual(r.status, 0, r.stdout + r.stderr);
        assert.match(r.stdout, new RegExp(`^reached ${ADDR.replace(/\./g, '\\.')} port \\d+ from ov-outside-probe$`, 'm'));
        await new Promise((ok) => setTimeout(ok, 50));
        assert.strictEqual(srv.connections, 1, 'one connection, no retry');
        assert.strictEqual(srv.bytes, 0, 'a plain connect: no data sent');
        const log = sshLog(s);
        assert.match(log, /-o BatchMode=yes/);
        assert.match(log, /-o StrictHostKeyChecking=yes/);
        assert.match(log, /^target ov-outside-probe$/m, 'the default observer is the ssh config alias');
        srv.close();
    }),
    test('refused: a closed port on the observer\'s side is exit 1; --via names the observer', async () => {
        const s = setup();
        const r = await probe(s, ['--via', 'probe@observer.example', ADDR, String(await closedPort())]);
        assert.strictEqual(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stdout, /^refused 203\.0\.113\.10 port \d+ from probe@observer\.example$/m);
        assert.match(sshLog(s), /^target probe@observer\.example$/m);
    }),
    test('no answer: an observer that cannot be reached, or answers what the probe did not send, is never 0 or 1', async () => {
        const s = setup();
        const cases = [
            [{ FAKE_SSH: 'down' }, /could not be reached over SSH \(exit 255\)/],
            // ssh exit 1 is the observer's own failure, not a refusal from the host
            [{ FAKE_SSH: 'say', FAKE_SAY: 'OV-PROBE-ID x\\nOV-PROBE-RESULT refused\\n', FAKE_RC: '1' }, /could not be reached over SSH \(exit 1\)/],
            [{ FAKE_SSH: 'say', FAKE_SAY: 'Welcome to the observer\\n' }, /did not answer with one result/],
            [{ FAKE_SSH: 'say', FAKE_SAY: '' }, /did not answer with one result/],
            [{ FAKE_SSH: 'say', FAKE_SAY: 'OV-PROBE-ID x\\nOV-PROBE-RESULT reached\\nOV-PROBE-RESULT reached\\n' }, /did not answer with one result/],
            [{ FAKE_SSH: 'say', FAKE_SAY: 'OV-PROBE-RESULT reached\\n' }, /did not answer with one result/],
            [{ FAKE_SSH: 'say', FAKE_SAY: 'OV-PROBE-ID x\\nOV-PROBE-RESULT reached yes\\n' }, /could not open the connection/],
            [{ FAKE_SSH: 'say', FAKE_SAY: 'OV-PROBE-ID x\\nOV-PROBE-RESULT timeout\\n' }, /did not answer ov-outside-probe in 5 s/],
            [{ FAKE_SSH: 'say', FAKE_SAY: 'OV-PROBE-ID x\\nOV-PROBE-RESULT unable\\n' }, /has no bash or timeout/],
            [{ FAKE_SSH: 'say', FAKE_SAY: 'OV-PROBE-ID x\\nOV-PROBE-RESULT error\\n' }, /could not open the connection \(not a refusal\)/],
        ];
        for (const [extra, why] of cases) {
            const r = await probe(s, [ADDR, '22'], extra);
            assert.strictEqual(r.status, 3, `${JSON.stringify(extra)}: ${r.stdout}${r.stderr}`);
            assert.match(r.stdout, why, JSON.stringify(extra));
        }
    }),
    test('an observer that is this host itself is no answer: its connection never crosses the firewall', async () => {
        if (!fs.existsSync('/etc/machine-id') || !fs.readFileSync('/etc/machine-id', 'utf8').trim()) return;
        const s = setup();
        const srv = await listener();
        const r = await probe(s, [ADDR, String(srv.address().port)], { FAKE_MID: '' });
        assert.strictEqual(r.status, 3, r.stdout + r.stderr);
        assert.match(r.stdout, /is this host/);
        srv.close();
    }),
    test('a host without its own machine-id cannot tell an observer that is itself apart: no answer, ssh never runs', async () => {
        // The real script, with only the host's own read of /etc/machine-id pointed at a file of the test's (the
        // observer's read, inside the check, is pointed by the fake ssh as everywhere else).
        const s = setup();
        const hostMid = path.join(s.dir, 'host-machine-id');
        const HOST_READ = 'mine=$(cat /etc/machine-id 2>/dev/null)';
        const text = fs.readFileSync(SCRIPT, 'utf8');
        assert.strictEqual(text.split(HOST_READ).length, 2, 'the host reads its machine-id exactly once');
        const copy = path.join(s.dir, 'outside-tcp-probe.sh');
        fs.writeFileSync(copy, text.replace(HOST_READ, `mine=$(cat '${hostMid}' 2>/dev/null)`), { mode: 0o755 });
        const run = (extra) => new Promise((resolve) => {
            const p = spawn('bash', [copy, ADDR, String(srv.address().port)], { env: envFor(s, extra) });
            let stdout = '';
            p.stdout.on('data', (d) => { stdout += d; });
            p.on('close', (status) => resolve({ status, stdout }));
        });
        const srv = await listener();
        // The observer is this same host: it reads the same (missing or empty) file the host does.
        for (const [label, prepare] of [['missing', () => fs.rmSync(hostMid, { force: true })], ['empty', () => fs.writeFileSync(hostMid, '')], ['blank line', () => fs.writeFileSync(hostMid, '\n')]]) {
            prepare();
            fs.rmSync(s.log, { force: true });
            const r = await run({ FAKE_MID: hostMid });
            assert.strictEqual(r.status, 3, `${label}: ${r.stdout}`);
            assert.match(r.stdout, /no readable \/etc\/machine-id/, label);
            assert.strictEqual(sshLog(s), '', `${label}: ssh never ran`);
        }
        assert.strictEqual(srv.connections, 0, 'nothing connected');
        // With an id of its own the same host is still told apart, and another observer still reaches it.
        fs.writeFileSync(hostMid, 'host00000000000000000000000000aa\n');
        const self = await run({ FAKE_MID: hostMid });
        assert.strictEqual(self.status, 3, self.stdout);
        assert.match(self.stdout, /is this host/);
        const other = await run({});
        assert.strictEqual(other.status, 0, other.stdout);
        srv.close();
    }),
    test('an observer that never finishes is ended in time: no answer before ovhost\'s 20 s default', async () => {
        const s = setup();
        const r = await probe(s, ['--timeout', '1', ADDR, '22'], { FAKE_SSH: 'hang' });
        assert.strictEqual(r.status, 3, r.stdout + r.stderr);
        assert.match(r.stdout, /did not finish in 13 s/);
        assert.ok(r.ms < 20000, `took ${r.ms} ms`);
    }),
    test('usage: loopback, names, ambiguous IPv4 forms and option-like targets are refused before ssh runs', () => {
        const s = setup();
        const bad = [
            ['127.0.0.1', '22'], ['127.9.9.9', '22'], ['0.0.0.0', '22'], ['::1', '22'], ['::', '22'],
            ['0:0:0:0:0:0:0:1', '22'], ['::ffff:7f00:1', '22'], ['0177.0.0.1', '22'], ['127.1', '22'],
            ['2130706433', '22'], ['localhost', '22'], ['observer.example', '22'], ['1::2::3', '22'],
            [ADDR, '0'], [ADDR, '65536'], [ADDR, '022'], [ADDR, '22x'], [ADDR], [ADDR, '22', 'extra'],
            ['--via', '-oProxyCommand=touch /tmp/x', ADDR, '22'], ['--via', 'a b', ADDR, '22'],
            ['--timeout', '0', ADDR, '22'], ['--timeout', '61', ADDR, '22'], ['--bogus', ADDR, '22'],
        ];
        for (const args of bad) {
            const r = spawnSync('bash', [SCRIPT, ...args], { env: envFor(s), encoding: 'utf8' });
            assert.strictEqual(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
        }
        assert.strictEqual(sshLog(s), '', 'ssh never ran');
        for (const ok of ['2001:db8::1', '1:2:3:4:5:6:7:8', '198.51.100.7']) {
            const r = spawnSync('bash', [SCRIPT, ok, '22'], { env: envFor(s, { FAKE_SSH: 'down' }), encoding: 'utf8' });
            assert.strictEqual(r.status, 3, `${ok}: ${r.stdout}${r.stderr}`);
        }
        const help = spawnSync('bash', [SCRIPT, '--help'], { encoding: 'utf8' });
        assert.strictEqual(help.status, 0);
        assert.match(help.stdout, /Exit: 0 reached .* 1 refused .* 3 no answer/);
        assert.match(help.stdout, /firewall\.verify\.timeoutSeconds must be larger\.\n$/, 'the whole header, and no code after it');
    }),
    test('it is executable, parses, and the firewall doc names it', () => {
        assert.ok(fs.statSync(SCRIPT).mode & 0o111, 'executable');
        const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
        const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'host-firewall.md'), 'utf8');
        assert.match(doc, /deploy\/scripts\/outside-tcp-probe\.sh/);
    }),
    test('the doc and host.example.json install it as a root-owned copy at the path verify names, never a link', () => {
        // `ovhost validate host` warns when anyone but root or verify.as can rewrite the probe or a directory on its
        // way, a symlink's target included: a link into a checkout would never validate as present.
        const root = path.join(__dirname, '..');
        const doc = fs.readFileSync(path.join(root, 'docs', 'host-firewall.md'), 'utf8');
        const example = JSON.parse(fs.readFileSync(path.join(root, 'host.example.json'), 'utf8'));
        const target = example.firewall.verify.argv[0];
        const install = `sudo install -o root -g root -m 0755 deploy/scripts/outside-tcp-probe.sh ${target}`;
        assert.ok(doc.includes(install), 'the doc installs a root-owned copy where firewall.verify.argv[0] points');
        assert.ok(example._firewall.includes(install), 'host.example.json says the same');
        for (const text of [ doc, example._firewall ]) {
            assert.doesNotMatch(text, /ships no probe/, 'this repository ships the probe');
            assert.doesNotMatch(text, /link it as/i, 'a link into a checkout fails validate');
        }
    }),
]);
