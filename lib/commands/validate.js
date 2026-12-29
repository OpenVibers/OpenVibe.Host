'use strict';
/**
 * ovhost validate <service>: is the host set up the way the inventory says?
 *
 *   env      the env file exists, is not world-readable, and every required NAME is present and
 *            non-empty (names from the unit's Environment= lines count as present). Values are
 *            never read into the result — only { name, empty }.
 *   units    every unit is loaded from a unit file; the socket unit is active; repo unit files that
 *            differ from the installed ones are reported. Instances of workerUnits are listed (a warning
 *            when none runs); they are never started, stopped or restarted.
 *   port     free (service down) or held by the service / its socket — nothing else.
 *   nginx    the vhost is in sites-available and linked in sites-enabled; `nginx -t` is clean.
 *   checkout owned by the declared owner, on the declared branch, no tracked changes.
 *   deps     every dependency resolves (the Tools rule).
 *   lifecycle the service's lifecycle declaration (WS-P task 1; lib/lifecycle.js): from the inventory,
 *            --manifest <file> or the installed openvibe-contracts manifest. Every required field is
 *            present (the finding names the service and the field); the shutdown deadline is within
 *            each unit's stop timeout (systemd's effective TimeoutStopUSec, else TimeoutStopSec in the
 *            unit source) and the unit's KillSignal is the declared signal; worker units that drain
 *            longer than their stop timeout are a warning (ovhost never stops them); the checkout's
 *            installed openvibe-contracts is inside contracts.range.
 *   firewall (validate host only, docs/host-firewall.md) the inventory's `firewall` block: a warning when the
 *            outside TCP probe (firewall.verify.argv[0]) is not a file that verify.as (root without it) may
 *            execute (and read, for a `#!` script), when that user does not exist, when anyone but root or that
 *            user can rewrite the probe or replace it through a directory on its way (its symlinks' targets
 *            included), when no probe is declared, or when no out-of-band recovery path is named. Nothing is
 *            applied or run.
 *
 * Every finding is { level: error|warn|ok|info, area, message }. Exit 2 if any error.
 */
const path = require('path');
const { service } = require('../inventory');
const envfile = require('../envfile');
const systemd = require('../systemd');
const nginx = require('../nginx');
const deps = require('../deps');
const lifecycle = require('../lifecycle');
const { git } = require('../git');

const secs = (n) => (n === Infinity ? 'infinity' : `${n} s`);

/**
 * The wire's version a release's protocol file exports: the top-level `const PROTOCOL = <n>` (or `export const`, or
 * `exports.PROTOCOL = <n>`) that the file exports. Comments and strings that mention it are not read; null when the
 * file declares none or does not export it.
 */
function protocolOf(text) {
    const src = String(text || '').replace(/\/\*[\s\S]*?\*\//g, '');
    const decl = /^(export\s+)?(?:const|let|var)\s+PROTOCOL\s*=\s*(\d+)\s*[;,]?\s*(?:\/\/.*)?$/m.exec(src);
    const direct = /^(?:module\.)?exports\.PROTOCOL\s*=\s*(\d+)\s*;?\s*(?:\/\/.*)?$/m.exec(src);
    if (direct) return Number(direct[1]);
    if (!decl) return null;
    const exported = !!decl[1] || /^module\.exports\s*=\s*\{[^}]*\bPROTOCOL\b(?!\s*:)[^}]*\}/m.test(src) || /^(?:module\.)?exports\.PROTOCOL\s*=\s*PROTOCOL\b/m.test(src);
    return exported ? Number(decl[2]) : null;
}

/** An installed pinned unit (Live's media plane): its link names a release, its secret is set, it speaks the service's wire. */
async function checkPinned(ctx, svc, a, add) {
    const { exec } = ctx;
    const pin = a.pinned;
    const fix = `sudo ovhost install ${pin.name}; docs/live-media-plane.md`;
    const target = await exec.readlink(pin.link);
    const dir = target ? path.resolve(path.dirname(pin.link), target) : null;
    const st = dir ? await exec.stat(dir) : null;
    if (!target) add('warn', 'units', `${pin.link} does not exist: ${a.unit} has no release to start from (${fix})`);
    else if (!st || !st.isDir) add('warn', 'units', `${pin.link} points at ${target}, which does not exist: ${a.unit} cannot start again (${fix})`);
    if (pin.secret && svc.envFile) {
        const n = envfile.parseNames((await exec.readFile(svc.envFile, { privileged: true })) || '').find((e) => e.name === pin.secret);
        if (!n || n.empty) add('warn', 'env', `${pin.secret} is ${n ? 'empty' : 'missing'} in ${svc.envFile}: ${a.unit} and ${svc.id} refuse each other (${fix})`);
    }
    if (pin.protocolFile && st && st.isDir) {
        const have = protocolOf(await exec.readFile(path.join(dir, pin.protocolFile)));
        const want = protocolOf(await exec.readFile(path.join(svc.codeDir, pin.protocolFile)));
        // Any difference: a plane and a service that speak different versions refuse each other. Ahead happens after a
        // rollback of the service while the plane stays on its newer release.
        if (have != null && want != null && have !== want) {
            const d = Math.abs(want - have);
            add('warn', 'units', have < want
                ? `${a.unit} speaks protocol ${have}, ${svc.id}'s current release ${want}: they refuse each other until the plane is updated to a release with ${want} (${d} version${d === 1 ? '' : 's'} behind)`
                : `${a.unit} speaks protocol ${have}, ${svc.id}'s current release ${want}: the plane is ${d} version${d === 1 ? '' : 's'} ahead (${svc.id} rolled back?), and they refuse each other until the plane runs a release with ${want} or ${svc.id} one with ${have}`);
        }
    }
}

async function validate(ctx, id, opts = {}) {
    const { exec, inv } = ctx;
    const svc = service(inv, id);
    const findings = [];
    const add = (level, area, message) => findings.push({ level, area, message });

    // ── checkout ──
    const repoStat = await exec.stat(svc.repo);
    if (!repoStat || !repoStat.isDir) add('error', 'checkout', `${svc.repo} does not exist`);
    else if (svc.layout === 'release') {
        // Release layout: <repo>/current -> <repo>/releases/<id>, owned by root or the checkout owner
        // (like every git checkout here), never by anyone else.
        const cur = svc.codeDir;
        const releasesDir = svc.release ? svc.release.releasesDir : `${svc.repo}/releases`;
        const target = await exec.readlink(cur);
        const st = target ? await exec.stat(cur) : null;
        const resolved = target ? require('path').resolve(path.dirname(cur), target) : '';
        if (!target || !st || !st.isDir) add('error', 'checkout', `${cur} is not a symlink to a release directory`);
        else if (!resolved.startsWith(`${releasesDir}/`)) add('error', 'checkout', `${cur} points outside ${releasesDir} (${target})`);
        else if (![ 'root', svc.owner, svc.release && svc.release.chown && svc.release.chown.split(':')[0] ].includes(st.owner)) add('error', 'checkout', `the current release is owned by ${st.owner}, expected root or ${svc.owner}${svc.release && svc.release.chown ? ` or ${svc.release.chown.split(':')[0]} (release.chown)` : ''}`);
        else add('ok', 'checkout', `release layout: current -> ${target}`);
        if (svc.release) {
            const gs = await exec.stat(svc.release.git);
            add(gs && gs.isDir ? 'ok' : 'error', 'checkout', gs && gs.isDir ? `strategy release-layout: releases are made from ${svc.release.git}` : `${svc.release.git} (release.git) does not exist; ovhost deploy ${svc.id} needs it`);
        }
    } else {
        if (repoStat.owner !== svc.owner) add('error', 'checkout', `${svc.repo} is owned by ${repoStat.owner}, expected ${svc.owner}`);
        else add('ok', 'checkout', `${svc.repo} owned by ${svc.owner}`);
        try {
            const g = git(exec, svc);
            const [branch, head, dirty] = [await g.branch(), await g.head(), await g.dirty()];
            // A checkout reached through <dir>/current -> <dir>/releases/<id> is a deployed release:
            // detached by design, so the branch is not checked; changes still are.
            const link = branch === 'HEAD' && svc.repo.endsWith('/current') ? await exec.readlink(svc.repo) : null;
            const release = link && path.resolve(path.dirname(svc.repo), link).startsWith(`${path.dirname(svc.repo)}/releases/`);
            if (release) add('ok', 'checkout', `release ${link} (detached)`);
            else if (branch !== svc.branch) add('error', 'checkout', `on branch "${branch}", expected "${svc.branch}"`);
            const own = dirty.filter((f) => !require('../release-ops').matchesPath(f, svc.generated));
            if (own.length < dirty.length) add('info', 'checkout', `${dirty.length - own.length} tracked build output file(s) differ from git (${svc.generated.join(', ')}); a deploy restores them first`);
            add(own.length ? 'error' : 'ok', 'checkout', own.length ? `tracked local changes: ${own.slice(0, 8).join(', ')}` : `clean at ${head.slice(0, 12)}`);
        } catch (err) {
            add('error', 'checkout', err.message);
        }
    }

    // ── env ──
    const unitEnvNames = await unitEnvironmentNames(exec, svc);
    if (svc.envFile) {
        const st = await exec.stat(svc.envFile);
        if (!st) add('error', 'env', `${svc.envFile} does not exist`);
        else {
            if (st.mode & 0o004) add('error', 'env', `${svc.envFile} is world-readable (mode ${(st.mode & 0o777).toString(8)}); chmod 600`);
            else if (st.mode & 0o040) add('warn', 'env', `${svc.envFile} is group-readable (mode ${(st.mode & 0o777).toString(8)})`);
            else add('ok', 'env', `${svc.envFile} mode ${(st.mode & 0o777).toString(8)}`);
            if (st.mode & 0o002) add('error', 'env', `${svc.envFile} is world-writable`);
            const present = new Map(envfile.parseNames(await exec.readFile(svc.envFile, { privileged: true })).map((e) => [e.name, e]));
            for (const n of unitEnvNames) if (!present.has(n)) present.set(n, { name: n, empty: false, fromUnit: true });
            const example = await exec.readFile(path.join(svc.codeDir, svc.env.example));
            const exampleNames = example ? envfile.parseExample(example).declared : [];
            let required = svc.env.required;
            if (required === 'from-example') {
                required = exampleNames;
                if (!example) add('warn', 'env', `${svc.env.example} not found in the checkout; no required names`);
            }
            if (!required.length) add('info', 'env', 'no required names declared (env.required)');
            const missing = required.filter((n) => !present.has(n));
            const empty = required.filter((n) => present.has(n) && present.get(n).empty);
            if (missing.length) add('error', 'env', `missing: ${missing.join(', ')}`);
            if (empty.length) add('error', 'env', `empty: ${empty.join(', ')}`);
            if (required.length && !missing.length && !empty.length) add('ok', 'env', `${required.length} required name(s) present and non-empty`);
            const notSet = exampleNames.filter((n) => !present.has(n) && !required.includes(n));
            if (notSet.length) add('info', 'env', `in ${svc.env.example} but not set (optional unless declared required): ${notSet.join(', ')}`);
        }
    } else add('info', 'env', 'no env file declared');

    // ── units ──
    const pids = new Set();
    for (const u of svc.units) {
        const st = await systemd.show(exec, u);
        if (st.load !== 'loaded' || !st.fragmentPath) add('error', 'units', `${u} is not loaded (${st.load})`);
        else add(st.active === 'active' ? 'ok' : 'warn', 'units', `${u} ${st.active}/${st.sub} from ${st.fragmentPath}`);
        if (st.mainPid) pids.add(st.mainPid);
    }
    for (const w of svc.workerUnits) {
        let list = [];
        try { list = await systemd.instances(exec, w); } catch (err) { add('warn', 'units', `could not list ${w}: ${err.message}`); continue; }
        const running = list.filter((i) => i.active === 'active');
        if (!running.length) add('warn', 'units', `no running instance of worker unit ${w}`);
        for (const i of list) add('info', 'units', `worker ${i.unit} ${i.active}/${i.sub} (ovhost never starts, stops or restarts it)`);
    }
    for (const a of svc.auxiliaryUnits) {
        const st = await systemd.show(exec, a.unit);
        if (a.pinned && (st.load !== 'loaded' || !st.fragmentPath)) add('warn', 'units', `auxiliary ${a.unit} is not installed (sudo ovhost install ${a.pinned.name})`);
        else if (st.load !== 'loaded' || !st.fragmentPath) add('error', 'units', `auxiliary ${a.unit} is not loaded (${st.load})`);
        else {
            add(st.active === 'active' ? 'ok' : 'warn', 'units', `auxiliary ${a.unit} ${st.active}/${st.sub} (${a.pinned ? `pinned to ${a.pinned.link}; never restarted by a deploy of ${svc.id}` : `restarted with ${svc.id} only when ${a.restartOn.length ? a.restartOn.join(', ') : 'a declared path'} changes`})`);
            if (a.pinned) await checkPinned(ctx, svc, a, add);
        }
    }
    if (svc.socketUnit) {
        const st = await systemd.show(exec, svc.socketUnit);
        if (st.load !== 'loaded') add('error', 'units', `${svc.socketUnit} is not loaded (${st.load})`);
        else add(st.active === 'active' ? 'ok' : 'error', 'units', `${svc.socketUnit} ${st.active}/${st.sub}${st.active === 'active' ? '' : ' — without it a restart refuses connections'}`);
        if (st.partOf.some((u) => svc.units.includes(u))) {
            add('warn', 'units', `${svc.socketUnit} has PartOf=${st.partOf.join(' ')}: systemd propagates a restart of that service to the socket (ovhost itself never stops or restarts it)`);
        }
    }
    // A service that serves HTTP on a port without a socket unit closes that port for its whole restart, and nginx
    // answers 502 to everything in between (2026-10-31: a Codes deploy gave the owner a Cloudflare 502). The fix is
    // the socket-activation lines in its server plus scripts/ov-socketize.sh on the host.
    if (svc.port && !svc.socketUnit) {
        add('warn', 'units', `${svc.units[0] || svc.id} has no socket unit: a restart refuses connections on :${svc.port} (nginx answers 502, the visitor sees the restart page). Switch it over with scripts/ov-socketize.sh ${svc.id} once its server listens on fd 3`);
    }
    for (const [unit, src] of Object.entries(svc.unitSources)) {
        const want = await exec.readFile(path.join(svc.codeDir, src));
        if (want == null) { add('warn', 'units', `unit source ${src} not in the checkout`); continue; }
        const have = await exec.readFile(path.join('/etc/systemd/system', unit), { privileged: true });
        if (have !== want) add('warn', 'units', `${unit} differs from ${src} (${svc.strategy === 'release-layout' || svc.installUnits ? 'the next deploy that restarts installs it' : 'deploy --install-units installs it'})`);
    }

    // ── lifecycle ──
    await checkLifecycle(ctx, svc, repoStat, add, opts);

    // ── port ──
    if (svc.port) {
        try {
            const holders = await exec.listeners(svc.port);
            if (!holders.length) {
                const anyActive = [...pids].length > 0;
                add(anyActive ? 'error' : 'ok', 'port', anyActive ? `${svc.port} has no listener although ${svc.units.join(', ')} is running` : `${svc.port} is free`);
            } else {
                const foreign = holders.filter((h) => !(h.pid && pids.has(h.pid)) && !(svc.socketUnit && h.pid === 1));
                if (foreign.length) add('error', 'port', `${svc.port} is held by ${foreign.map((h) => `${h.process || '?'}(${h.pid || '?'})`).join(', ')}, not by ${svc.units.join(', ') || svc.id}`);
                else add('ok', 'port', `${svc.port} held by ${holders.map((h) => (h.pid === 1 ? `systemd (${svc.socketUnit})` : `${h.process}(${h.pid})`)).join(', ')}`);
            }
        } catch (err) {
            add('warn', 'port', `could not list listeners: ${err.message}`);
        }
    }

    // ── nginx ──
    if (svc.nginx && svc.nginx.vhost) {
        const available = path.join(inv.nginx.sitesAvailable, svc.nginx.vhost);
        const enabled = path.join(inv.nginx.sitesEnabled, svc.nginx.vhost);
        const a = await exec.stat(available);
        const e = await exec.stat(enabled);
        add(a ? 'ok' : 'error', 'nginx', a ? `${available} present` : `${available} missing`);
        add(e ? 'ok' : 'error', 'nginx', e ? `${enabled} enabled` : `${enabled} missing (not enabled)`);
        if (a && svc.nginx.repoVhost) {
            const repoText = await exec.readFile(path.join(svc.codeDir, svc.nginx.repoVhost));
            const live = await exec.readFile(available, { privileged: true });
            if (repoText != null && repoText !== live) add('warn', 'nginx', `${svc.nginx.vhost} differs from ${svc.nginx.repoVhost} in the checkout`);
        }
    }
    if (svc.nginx) {
        const t = await nginx.test(exec, inv);
        add(t.ok ? 'ok' : 'error', 'nginx', t.ok ? 'nginx -t clean' : `nginx -t failed: ${t.output.split('\n').slice(-3).join(' / ')}`);
    }

    // ── firewall ── (the host's own; reported once, with the operator plane's service)
    if (svc.id === 'host') await checkFirewall(exec, inv, add);

    // ── deps ──
    if (repoStat && repoStat.isDir && svc.managed) {
        const code = { ...svc, repo: svc.codeDir };
        const pkgDirs = await deps.expandPackages(exec, code);
        const problems = await deps.verify(exec, code, pkgDirs);
        if (problems.length) for (const p of problems) add('error', 'deps', `${p.pkg}: ${p.dep} — ${p.reason}`);
        else add('ok', 'deps', `every dependency resolves (${pkgDirs.join(', ') || 'no packages'})`);
    }

    const errors = findings.filter((f) => f.level === 'error').length;
    return { service: id, ok: errors === 0, errors, warnings: findings.filter((f) => f.level === 'warn').length, findings };
}

/** The firewall block's probe and recovery path, read only: a missing probe means an apply could not verify itself. */
async function checkFirewall(exec, inv, add) {
    const fw = inv.firewall;
    if (!fw) { add('info', 'firewall', 'no firewall block: ovhost applies no firewall policy on this host'); return; }
    const argv = fw.verify && Array.isArray(fw.verify.argv) ? fw.verify.argv : [];
    const probe = argv.length ? String(argv[0]) : '';
    if (!probe) add('warn', 'firewall', 'firewall.verify declares no outside TCP probe: a policy could not be verified, so it would be rolled back');
    else if (!path.isAbsolute(probe)) add('warn', 'firewall', `firewall.verify probe ${probe} is not an absolute path`);
    else {
        // The probe runs as verify.as (root without it): that user must be able to execute it, and nobody else may
        // be able to rewrite it, since whatever it exits decides whether an applied policy is kept.
        const as = fw.verify.as == null || fw.verify.as === '' ? 'root' : String(fw.verify.as);
        const st = await exec.stat(probe);
        const who = st && st.isFile ? await probeUser(exec, as, st) : null;
        const how = st ? `owner ${st.owner}, mode ${(st.mode & 0o777).toString(8)}` : '';
        const replacer = who && who.canRun && !who.unknown ? await probeReplacer(exec, probe, as) : null;
        if (!st) add('warn', 'firewall', `firewall.verify probe ${probe} is missing: install the approved outside TCP probe before applying a policy`);
        else if (!st.isFile || !(st.mode & 0o111)) add('warn', 'firewall', `firewall.verify probe ${probe} is not an executable file`);
        else if (who.unknown) add('warn', 'firewall', `firewall.verify.as user ${as} does not exist on this host: the probe could not run`);
        else if (!who.canRun) add('warn', 'firewall', `firewall.verify probe ${probe} is not executable by ${as}, the user it runs as (${how})`);
        else if (!who.canRead && await isScript(exec, probe)) add('warn', 'firewall', `firewall.verify probe ${probe} is a script ${as} may not read (${how}): its interpreter could not open it, so the probe could not run`);
        else if (st.mode & 0o022 || ![ 'root', as ].includes(st.owner)) add('warn', 'firewall', `firewall.verify probe ${probe} can be changed by ${st.mode & 0o002 ? 'every user' : st.mode & 0o020 ? 'its group' : st.owner} (${how}): it decides whether a policy is kept; make it root-owned and not group/world-writable`);
        else if (replacer) add('warn', 'firewall', `firewall.verify probe ${probe} can be replaced by ${replacer.by}, who may write to ${replacer.dir} (owner ${replacer.st.owner}, mode ${(replacer.st.mode & 0o7777).toString(8)}): it decides whether a policy is kept; keep it in a directory only root can write to`);
        else add('ok', 'firewall', `outside TCP probe ${probe} present`);
    }
    if (!fw.recovery) add('warn', 'firewall', 'firewall.recovery names no out-of-band way back (the provider console) if the rollback fails');
    else add('ok', 'firewall', `recovery path: ${String(fw.recovery)}`);
}

/**
 * Whether `as` may execute (and read) a file with stat `st`, by the kernel's rule: the owner's bits for its owner, the
 * group's for a member of its group (primary or listed in /etc/group), the others' for everyone else; root needs any
 * x bit and reads anything. `unknown` when /etc/passwd is readable and has no such user (an unreadable one is not held
 * against it).
 */
async function probeUser(exec, as, st) {
    if (as === 'root') return { canRun: !!(st.mode & 0o111), canRead: true };
    const lines = (text) => String(text || '').split('\n').map((l) => l.split(':')).filter((f) => f.length >= 4);
    const passwd = await exec.readFile('/etc/passwd');
    const pw = lines(passwd).find((f) => f[0] === as);
    if (passwd != null && !pw) return { unknown: true, canRun: false, canRead: false };
    const shift = st.owner === as ? 6
        : (pw && Number(pw[3]) === st.gid)
            || lines(await exec.readFile('/etc/group')).some((f) => Number(f[2]) === st.gid && f[3].split(',').map((m) => m.trim()).includes(as)) ? 3 : 0;
    return { canRun: !!(st.mode & (0o1 << shift)), canRead: !!(st.mode & (0o4 << shift)) };
}

/**
 * A script (`#!`) is opened by its interpreter as the user it runs as, so that user needs the read bit too; a compiled
 * probe does not. A probe this cannot read is taken for a script (the stricter reading).
 */
async function isScript(exec, probe) {
    try {
        const text = await exec.readFile(probe);
        return text == null || String(text).startsWith('#!');
    } catch { return true; }
}

/**
 * Who, other than root and `as`, may replace the probe by writing to a directory on its way: every directory above
 * the declared path and above each file its symlinks point to. A world- or group-writable directory with the sticky
 * bit (like /tmp) lets nobody rename over a file they do not own. Null when nobody may.
 */
async function probeReplacer(exec, probe, as) {
    const dirs = [];
    const above = (p) => { for (let d = path.dirname(p); ; d = path.dirname(d)) { if (!dirs.includes(d)) dirs.push(d); if (d === path.dirname(d)) break; } };
    let cur = probe;
    above(cur);
    for (let hops = 0; hops < 40; hops++) {
        const target = await exec.readlink(cur);
        if (target == null) break;
        cur = path.resolve(path.dirname(cur), target);
        above(cur);
    }
    for (const dir of dirs) {
        const st = await exec.stat(dir);
        if (!st || !st.isDir) continue;
        const sticky = !!(st.mode & 0o1000);
        if (![ 'root', as ].includes(st.owner)) return { dir, st, by: st.owner };
        if (!sticky && st.mode & 0o002) return { dir, st, by: 'every user' };
        if (!sticky && st.mode & 0o020) return { dir, st, by: 'its group' };
    }
    return null;
}

async function checkLifecycle({ exec }, svc, repoStat, add, opts) {
    const { lifecycle: lc, source } = lifecycle.resolve(svc, { manifestFile: opts.manifestFile, contracts: opts.contracts });
    if (!lc) {
        add('error', 'lifecycle', `${svc.id}: no lifecycle declared (looked at ${source}); the manifest needs its lifecycle block (openvibe-contracts ≥ 0.55.0), or set services.${svc.id}.lifecycle`);
        return;
    }
    const problems = lifecycle.check(lc, { runs: svc.units.length > 0 });
    for (const p of problems) add('error', 'lifecycle', `${svc.id}: ${p.field} ${p.problem} (from ${source})`);
    if (!problems.length) add('ok', 'lifecycle', `${svc.id}: liveness, shutdown, startupRecovery, rollback, contracts and leases declared by ${source}`);

    const sd = lc.shutdown;
    if (sd && !lifecycle.isNone(sd) && typeof sd.deadlineSeconds === 'number') {
        for (const u of svc.units) {
            const st = await systemd.show(exec, u);
            let timeout = null;
            let from = null;
            if (st.load === 'loaded' && st.timeoutStop) {
                timeout = lifecycle.parseSeconds(st.timeoutStop);
                from = `systemd TimeoutStopUSec=${st.timeoutStop}`;
            }
            if (timeout == null && svc.unitSources[u]) {
                const t = lifecycle.unitFileTimeout(await exec.readFile(path.join(svc.codeDir, svc.unitSources[u])));
                if (t != null) { timeout = t; from = `TimeoutStopSec in ${svc.unitSources[u]}`; }
            }
            if (timeout == null) add('info', 'lifecycle', `${u}: stop timeout unknown (unit not loaded, no TimeoutStopSec in a unit source); deadlineSeconds ${sd.deadlineSeconds} not compared`);
            else if (sd.deadlineSeconds > timeout) add('error', 'lifecycle', `${svc.id}: lifecycle.shutdown.deadlineSeconds ${sd.deadlineSeconds} exceeds the ${u} stop timeout of ${secs(timeout)} (${from}); systemd would kill it mid-drain`);
            else add('ok', 'lifecycle', `${u}: shutdown deadline ${sd.deadlineSeconds} s within its stop timeout of ${secs(timeout)}`);
            const sig = st.load === 'loaded' ? lifecycle.signalName(st.killSignal) : null;
            if (sig && sd.signal && sig !== sd.signal) add('error', 'lifecycle', `${svc.id}: ${u} stops with ${sig} (KillSignal) but lifecycle.shutdown.signal is ${sd.signal}`);
        }
        if (sd.workers && typeof sd.workers.deadlineSeconds === 'number') {
            for (const w of svc.workerUnits) {
                let list = [];
                try { list = await systemd.instances(exec, w); } catch { list = []; }
                for (const i of list) {
                    const st = await systemd.show(exec, i.unit);
                    const timeout = lifecycle.parseSeconds(st.timeoutStop);
                    if (timeout != null && sd.workers.deadlineSeconds > timeout) {
                        add('warn', 'lifecycle', `${i.unit}: workers drain for up to ${sd.workers.deadlineSeconds} s (lifecycle.shutdown.workers) but the unit stops them after ${secs(timeout)}; an explicit stop or a host shutdown kills a worker that is still draining (ovhost never stops worker units)`);
                    }
                }
            }
        }
    }

    const c = lc.contracts;
    if (c && !lifecycle.isNone(c) && typeof c.range === 'string' && repoStat && repoStat.isDir) {
        const root = svc.codeDir;
        const pkgDirs = await deps.expandPackages(exec, { ...svc, repo: root });
        let found = 0;
        for (const d of pkgDirs) {
            const text = await exec.readFile(path.join(root, d, 'node_modules', 'openvibe-contracts', 'package.json'));
            if (text == null) continue;
            found += 1;
            let version = null;
            try { version = JSON.parse(text).version; } catch { /* reported below */ }
            if (!version) add('error', 'lifecycle', `${d}: node_modules/openvibe-contracts/package.json has no version`);
            else if (!lifecycle.satisfies(version, c.range)) add('error', 'lifecycle', `${svc.id}: ${d === '.' ? 'the checkout' : d} has openvibe-contracts ${version}, outside lifecycle.contracts.range ${c.range}`);
            else add('ok', 'lifecycle', `${d === '.' ? 'the checkout' : d}: openvibe-contracts ${version} within ${c.range}`);
        }
        if (!found) add('info', 'lifecycle', `openvibe-contracts is not installed in the checkout; contracts.range ${c.range} not compared`);
    }
}

/** Names the service's units set with Environment= (unit files and drop-ins). Names only. */
async function unitEnvironmentNames(exec, svc) {
    let names = [];
    for (const u of svc.units) {
        const st = await systemd.show(exec, u);
        if (st.fragmentPath) names = names.concat(envfile.unitEnvironmentNames(await exec.readFile(st.fragmentPath, { privileged: true })));
        for (const d of st.dropIns) names = names.concat(envfile.unitEnvironmentNames(await exec.readFile(d, { privileged: true })));
    }
    return names;
}

/**
 * Names the running service actually gets: set non-empty in its env file or by its units' Environment=
 * lines, and names its env file leaves empty. Names only — a deploy wrapper compares them with what an
 * incoming release requires (DATABASE_URL before a PostgreSQL cutover) before anything restarts.
 */
async function envSet(ctx, id) {
    const svc = service(ctx.inv, id);
    const file = svc.envFile || null;
    const text = file ? await ctx.exec.readFile(file, { privileged: true }) : null;
    const entries = envfile.parseNames(text);
    const units = [...new Set(await unitEnvironmentNames(ctx.exec, svc))];
    const set = [...new Set([...entries.filter((e) => !e.empty).map((e) => e.name), ...units])].sort();
    const empty = entries.filter((e) => e.empty && !set.includes(e.name)).map((e) => e.name).sort();
    return { service: id, file, found: text != null, set, empty, fromUnits: units.sort() };
}

/** Names declared in the checkout's .env.example — to help write env.required. Names only. */
async function envNames(ctx, id) {
    const svc = service(ctx.inv, id);
    const file = path.join(svc.codeDir, svc.env.example);
    const text = await ctx.exec.readFile(file);
    if (text == null) return { service: id, file, found: false, declared: [], commented: [] };
    return { service: id, file, found: true, ...envfile.parseExample(text) };
}

module.exports = { validate, envNames, envSet, protocolOf };
