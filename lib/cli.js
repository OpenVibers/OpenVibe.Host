'use strict';
/**
 * ovhost command line. main(argv, { exec, out, env }) returns the exit code, so the tests drive the
 * whole CLI against the fake host.
 */
const lib = require('./index');
const { InventoryError } = require('./inventory');
const { LockedError } = require('./lock');
const { SocketGuardError } = require('./systemd');
const { runBrowserCheck } = require('./browser-check-hook');
const { readyLabel, syntheticLine } = require('./ready-state');
const { componentLines } = require('./ready-components');
const { datastoreLabel } = require('./datastore');

const VERSION = require('../package.json').version;
// Keep the capabilities command for deployed wrappers that still call it.
const DEPLOY_API = 1; // 1: strategies, capabilities, deploy --prepare-only

const USAGE = `ovhost — OpenVibe.Host operator plane (Stage A)

Usage: ovhost <command> [args] [--inventory <file>] [--json]

  status [<service>...]                  unit state, sha, readiness, protected sessions (all services);
                                         code, release, pins, the process's release and the descriptor's
  status [<service>...] --checks         also each named check under its service: healthy, degraded,
                                         stale, unavailable, skipped or unverified, with its own time
  logs <service> [--tail <n>]            the journal of the service's units, newest last
                                         (journalctl -u <unit>… -n <n> --no-pager -o short-iso; default 200, max 2000)
  validate <service> [--manifest <file>] env names, unit files, port, nginx vhost + nginx -t, deps, and the
                                         lifecycle declaration (inventory, --manifest or the installed
                                         openvibe-contracts manifest): every field, the shutdown deadline
                                         within the unit's TimeoutStopSec, contracts.range
  env-names <service> [--set]            variable NAMES declared in the checkout's .env.example; --set: the
                                         names the service gets (non-empty in its env file or set by its
                                         units' Environment=) and the names its env file leaves empty
  show [<service>...]                    the inventory as ovhost reads it: repo, owner, units, socket,
                                         workers, port, ready URL, protected probe (no values)
  plan <service> [--to <sha>] [--no-fetch]
                                         what a deploy would do (fetches the remote; changes nothing else)
                                         by the service's strategy: git-checkout, multi-app, static-build,
                                         pnpm-build or release-layout (docs/deploy-strategies.md)
  deploy <service> [--wait-idle] [--force] [--restart] [--to <sha>] [--install-units] [--ready-timeout <s>]
         [--browser-check]               then check the service's public site in headless Chrome
                                         (scripts/browser-check.js; report only, never changes the exit code)
         [--no-announce]                 a deploy that went live is announced (see announce) unless this is set
         [--prepare-only]                release-layout: make the new release (worktree, dependencies,
                                         preflight) and stop; deploy --to <sha> later switches to it
  rollback <service> [--to <sha>] [--wait-idle] [--force] [--no-announce]
                                         release-layout: --to <release id|sha>; default the release the
                                         current one replaced (release log), with its own node_modules
                                         plan, deploy and rollback refuse an option they do not take, a
                                         switch given a value (--force=false), a blank or malformed --to
                                         or service, a second service, or a --ready-timeout outside
                                         1-3600 seconds (exit 1, before the lock or a fetch: nothing is
                                         done); a --to naming no commit or release is refused before
                                         the lock
  capabilities [<service>]               key=value lines for deploy wrappers: ovhost version, strategies,
                                         and whether <service> is managed and by which strategy
  self-update [--dry-run]                update the ovhost CLI install itself (/usr/local/lib/openvibe-host,
                                         from its own real path): fetch origin main, merge --ff-only,
                                         npm ci --omit=dev; refuses a dirty tree, a branch other than
                                         main, or a non-fast-forward; --dry-run prints the plan (root)
  service add <id> [--dry-run]           copy the example inventory entry, clone the checkout, create
                                         its 0600 env file, and provision PostgreSQL when declared;
                                         print remaining setup (names only, never values)
  install <name> [--dry-run]             an auxiliary unit pinned to a release of its own (live-media, Live's
                                         media plane): the pinned link, the directories its unit writes, its
                                         secret when missing (never shown), its unit and drop-ins from the
                                         release's examples, enabled and started; restarts nothing that runs,
                                         and run again changes nothing (root; docs/live-media-plane.md)
  restart live-media [--wait-idle] [--to <release>] [--force]
                                         restart Live's media plane on a release (current's by default) with
                                         Live's PROTOCOL, once nobody is on it; the link back and a restart
                                         when it does not start or Live does not attach in 30 s (root)
  data provision <service> [--dry-run]    run roles/data/add-service.sh from the ovhost install: the
                                         service's PostgreSQL database, roles and Valkey user
                                         (idempotent; prints names only, never values)
  access-gate [--user <name>]            read-only (root): is the agent access broker's host side
                                         installed and restricted? the user (default ovbroker) in no
                                         admin group, /usr/local/bin/ovx-gate root's with only
                                         allowlisted commands, every authorized key forced to it with
                                         restrict, sudo for /usr/local/bin/ovhost only. Exit 0 installed,
                                         2 absent (the broker still uses the owner's ssh) or loose
  version | --version                    ovhost's version
  announce <service> [--release <id>] [--commit <sha>] [--origin <url>] [--force] [--dry-run]
                                         publish host.release.published to OpenVibe.Events (public), so open
                                         tabs check /release.json now: for services deployed by their own
                                         scripts. Release: --release, else the service's loopback
                                         /release.json, else the checkout's HEAD; the same release is sent
                                         once (--force again). Credentials: --events-env <file>, else
                                         $OVHOST_EVENTS_ENV, else inventory events.envFile, else
                                         /etc/openvibe/host.env (docs/release-notifications.md)
  releases <service> [--limit <n>]       the release log
  certs [--warn-days <n>]                certificates referenced by enabled nginx vhosts, with expiry
  nginx render <service> [--variant http|sse|websocket] [--manifest <file>] [--install]
                                         print a vhost from the service manifest; --install writes it,
                                         runs nginx -t and reloads only if clean
  snapshot <service> [--out <file>]      config tarball: units, vhost, env NAMES, sha — no secret values
  backup <service> [--logical]           .backup of the declared databases to a dated directory;
                                         --logical also takes a PostgreSQL pg_dump (else weekly)
  backup --all [--offsite] [--no-prune] [--keep-daily <n>] [--keep-weekly <n>] [--logical]
                                         every service with databases; one failure never stops the
                                         others; keeps the last 7 daily + 4 weekly good backups per
                                         service; --logical also dumps every PostgreSQL database;
                                         JSON summary in <stateDir>/backup-runs/<run>.json;
                                         --offsite then encrypts and uploads the run (root)
  backup-metrics [--run <run>]           rewrite the Prometheus textfile (node_exporter collector) from a
                                         recorded backup --all run (default: the latest)
  offsite push [--run <run>]             encrypt + upload a backup --all run (default: the latest)
  offsite list [<service>] [--from-host <name>]
                                         runs stored off-host, newest first
  offsite check                          config, key and bucket access; uploads nothing
  archive push <file>... [--note <text>] encrypt + upload dead or backup database files (closed, not
                                         declared by the inventory) to <prefix>-archive/; never deletes them
  archive list                           the archives off-host
  archive restore <stamp> <path> --out <dir>   one archived file back, checked against the manifest
  firewall check <policy.json>           does the ufw policy keep management access (inventory
                                         firewall.management, default 22/tcp); prints the ufw commands
  firewall apply <policy.json>           (root) refuse a policy without management access; arm a timed
                                         rollback, apply, then run firewall.verify from another machine;
                                         kept only when the live firewall is this revision and was reached
                                         before the deadline; else restore the previous rules (exit 3; 4 if
                                         that fails: the timer retries every minute and it pages)
  firewall rollback [--id <id>]          restore the rules saved by a pending apply (the armed timer runs it
                                         with its own id and leaves any other revision alone)
  firewall status                        the pending change, its decision and the last outcome
  dns list <zone>                        Cloudflare records (run where the token is: --token-file, or
                                         ~/.config/cloudflare-token; the host holds none)
  dns ensure <name> <type> <content> (--proxied|--dns-only) [--ttl <s>] [--apply]   dry run by default
  dns delete <name> <type> [--apply]
  incident open --title <t> --services a,b [--severity minor|major|critical] --message <m>
  incident update <inc_…> --state identified|monitoring|resolved --message <m>
  incident list                          incidents and maintenance on openvibe.network/status
  maintenance schedule --title <t> --services a,b --from <iso> --until <iso> --message <m> [--freeze]
  maintenance start|complete <inc_…> --message <m>   (complete lifts the window's freezes)
  freeze <service|all> --reason <text> [--incident <inc_…>]   deploys refuse it (exit 6) unless --force
  unfreeze <service|all>                 lift a freeze (freeze with no argument lists them)
  browser-watch [--sites live,...] [--force]
                                         check each site in a real browser after every release (and
                                         daily) as ovcheck; metrics for OpenVibeBrowserCheckFailed
                                         (openvibe-browsercheck.timer, every 5 minutes)
  shots [--sites live,blog] [--pages /,/pricing] [--dry-run]
                                         capture each public page at 390x844 and 1440x900 (dark, no
                                         animations, private parts masked) and store the PNG in
                                         OpenVibe.Media, in Host's own tenant; 14 days are kept
                                         (openvibe-shots.timer, every 6 hours)
  alerts relay [--prometheus <url>] [--dry-run]
                                         the alerts firing in Prometheus, sent to Network, which pages
                                         the operator (openvibe-alerts.timer, every 2 minutes)
  headroom [--prometheus <url>]          whether batch work may run here now, from Prometheus's disk,
                                         CPU, event-loop and alert readings (a missing reading defers);
                                         whether finished media should be offloaded; changes nothing.
                                         Exit 0 run, 1 defer, 2 Prometheus did not answer
  headroom-proof --change <iso> [--prometheus <url>]
                                         the seven days before a change beside the seven after it, each
                                         pair the same weekday: CPU, worst event-loop p99, minutes below
                                         the disk alarm line and Media's waiting jobs, only over days
                                         Prometheus fully covers; exit 0 complete, else 2; changes nothing
  errors [<service>...] [--since <hours>] [--stuck-hours <n>] [--top <n>] [--metrics]
                                         each service's journal errors grouped by shape (ids, numbers and
                                         addresses folded); a shape seen every hour is a stuck loop, named
                                         once (exit 1); a failed or partial read, or an inventory
                                         not loaded, is exit 2; --metrics
                                         updates openvibe_error_loops for the services it read
                                         (openvibe-errorgroups.timer, hourly, off until installed)
  perf-window <service> [--method GET] [--route <template>] [--recent 1h] [--baseline 24h]
              [--min-samples 200] [--across-restart] [--prometheus <url>]
                                         request timing (p50, p95) in a recent window and the window
                                         before it, each with its release, restarts and request count;
                                         the change is given only when neither window holds a restart,
                                         a release or too few requests (exit 0), else exit 2.
                                         --across-restart puts the last restart in neither window
  nodes report [--dry-run]              this inventory's machines (host.json "nodes"), each beacon
                                         measured, sent to Network's node registry
                                         (openvibe-nodes.timer, every 5 minutes)
  restore-download <service> <run|latest> [--out <dir>] [--from-host <name>]
                                         download, verify and decrypt one service's databases into a
                                         NEW root-only directory; never touches a live database
                                         (offsite commands: --backup-env <file>, default
                                         /etc/openvibe/backup.env). It refuses an option it does
                                         not take, a word after <run>, and a blank --out,
                                         --from-host or --backup-env (or one that is an option),
                                         before it reads the key or the bucket
  drill <service> [--backup <dir>] [--keep]
                                         restore drill (root): restore the latest backup into a temp
                                         dir, start a sandboxed second instance on the drill port, compare
                                         it with production, stop it, log the result

Inventory: --inventory, else $OVHOST_INVENTORY, else /etc/openvibe/host.json.
Exit codes: 0 ok · 1 usage/precondition · 2 validation failed (nothing restarted) · 3 not ready,
rolled back · 4 rollback failed (manual intervention) · 5 protected sessions active · 6 frozen ·
announce: 0 sent, already sent or dry run · 1 usage or not configured · 2 publishing failed ·
drill: 0 passed · 1 precondition (not root, port in use, no backup, unsupported) · 2 drill failed ·
self-update: 0 updated, up to date or dry run · 1 precondition (not root, dirty, not main, diverged) ·
2 npm ci failed (the checkout is at the new sha; dependencies are not) ·
backup --all / offsite: 0 everything succeeded · 1 precondition (config, key, lock) · 2 something failed
`;

const FLAGS_WITH_VALUE = new Set(['prometheus', 'sites', 'pages', 'token-file', 'ttl', 'title', 'services', 'severity', 'message', 'state', 'from', 'until', 'reason', 'incident', 'inventory', 'to', 'limit', 'warn-days', 'variant', 'manifest', 'out', 'ready-timeout', 'backup', 'run', 'keep-daily', 'keep-weekly', 'from-host', 'backup-env', 'release', 'commit', 'origin', 'events-env', 'note', 'tail', 'since', 'stuck-hours', 'top', 'method', 'route', 'recent', 'baseline', 'min-samples', 'id', 'change', 'user']);

function parseArgs(argv) {
    const pos = [];
    const opts = {};
    // A switch written with a value (--force=false, --no-fetch=0) still turns it on here; the value is kept so
    // plan/deploy/rollback can refuse it instead of doing the opposite of what was written.
    const switchValues = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '-h' || a === '--help') { opts.help = true; continue; }
        if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
            if (FLAGS_WITH_VALUE.has(name)) {
                const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
                if (v === undefined) throw new UsageError(`--${name} needs a value`);
                opts[name] = v;
            } else {
                opts[name] = true;
                if (eq > 0) switchValues[name] = a.slice(eq + 1);
            }
        } else pos.push(a);
    }
    return { pos, opts, switchValues };
}

class UsageError extends Error {}

// The options each command that fetches, switches or restarts a service reads. Anything else (a typo such as
// --wait-idel, --dry-run, a second service) used to be ignored, so the deploy went ahead without it; now it is
// refused before the inventory, the deploy lock, a fetch or a freeze check.
const COMMON_FLAGS = ['json', 'inventory', 'help', 'version'];
const TARGET_FLAGS = {
    plan: ['to', 'no-fetch', 'restart'],
    deploy: ['wait-idle', 'force', 'restart', 'to', 'install-units', 'ready-timeout', 'prepare-only', 'no-announce', 'browser-check', 'events-env'],
    rollback: ['to', 'wait-idle', 'force', 'restart', 'install-units', 'ready-timeout', 'no-announce', 'events-env'],
    // restore-download used to ignore what it did not read: --host openvibe-oregon restored this host's run, and a
    // directory written after <run> was dropped, so the copy went to the default directory instead.
    'restore-download': ['out', 'from-host', 'backup-env'],
};
// What each of those commands takes after its name; anything more is refused, not dropped.
const TARGET_ARGS = { 'restore-download': ['<service>', '<run>'] };
// A value option given a blank value (--out=) or the next option as its value (--out --json) is refused: a blank --out
// meant the default directory, a blank --from-host this host, and a blank --backup-env the default env file.
const VALUE_FLAGS = ['events-env', 'inventory', 'out', 'from-host', 'backup-env'];
// The shape of a --from-host value: one host name, so ".." or "a/b" never becomes part of an object key.
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const READY_TIMEOUT_MAX = 3600;
// The shape of a --to value: a sha, a ref name or a release id (lib/release-ops.js REF_RE). A blank value or the next
// option taken as the value (--to --force) does not match, so it is refused instead of meaning "the default target".
const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SERVICE_RE = /^[a-z][a-z0-9-]{0,39}$/;

function checkTarget(cmd, pos, opts, switchValues = {}) {
    const allowed = TARGET_FLAGS[cmd];
    if (!allowed) return;
    const unknown = Object.keys(opts).filter((k) => !allowed.includes(k) && !COMMON_FLAGS.includes(k));
    if (unknown.length) {
        throw new UsageError(`${cmd} does not take ${unknown.map((k) => `--${k}`).join(', ')}; nothing was done. It takes: ${allowed.map((k) => `--${k}`).join(' ')}${cmd === 'deploy' ? ' (ovhost plan <service> shows a deploy without doing it)' : ''}${cmd === 'restore-download' && unknown.includes('host') ? ' (--from-host <name> reads another host\'s runs)' : ''}`);
    }
    const given = Object.keys(switchValues);
    if (given.length) {
        throw new UsageError(`${given.map((k) => `--${k}=${switchValues[k]}`).join(', ')}: ${given.length > 1 ? 'these are switches and take' : 'a switch takes'} no value; leave ${given.length > 1 ? 'them' : 'it'} out to keep ${given.length > 1 ? 'them' : 'it'} off, write ${given.map((k) => `--${k}`).join(' ')} to turn ${given.length > 1 ? 'them' : 'it'} on; nothing was done.`);
    }
    // Before the word count: --from-host --out /root/x left /root/x over; the cause is the option taken as a value.
    for (const name of VALUE_FLAGS) {
        if (opts[name] === undefined) continue;
        const v = String(opts[name]);
        if (!v.trim() || v.startsWith('-')) throw new UsageError(`--${name} needs a value, not ${v.trim() ? `the option ${v}` : 'a blank one'}; nothing was done.`);
    }
    const args = TARGET_ARGS[cmd];
    if (args && pos.length > args.length + 1) {
        throw new UsageError(`${cmd} takes ${args.join(' ')}, not ${pos.slice(1).join(' ')}; nothing was done.${cmd === 'restore-download' ? ' Use --out <dir> to choose the directory.' : ''}`);
    }
    if (!args && pos.length > 2) {
        throw new UsageError(`${cmd} takes one service, not ${pos.length - 1} (${pos.slice(1).join(' ')}); nothing was done. Run ovhost ${cmd} once per service.`);
    }
    if (pos[1] === undefined || !pos[1].trim()) throw new UsageError(`${cmd} needs a <service>; nothing was done.`);
    if (!SERVICE_RE.test(pos[1])) throw new UsageError(`"${pos[1]}" is not a service id (${SERVICE_RE}); nothing was done.`);
    const missing = (v) => (!v.trim() ? ' (--to needs a value; a blank one is not the default target)' : v.startsWith('-') ? ` (--to needs a value; ${v} is an option)` : '');
    if (opts.to !== undefined && !TARGET_RE.test(String(opts.to))) {
        throw new UsageError(`--to "${opts.to}" is not a sha or ref name${cmd === 'rollback' ? ' or release id' : ''}${missing(String(opts.to))}; nothing was done.`);
    }
    if (opts['from-host'] !== undefined && !HOST_RE.test(String(opts['from-host']))) {
        throw new UsageError(`--from-host "${opts['from-host']}" is not a host name; nothing was done.`);
    }
    if (opts['ready-timeout'] !== undefined) {
        const v = String(opts['ready-timeout']);
        const n = Number(v);
        if (!/^\d+$/.test(v) || n < 1 || n > READY_TIMEOUT_MAX) throw new UsageError(`--ready-timeout must be a whole number of seconds from 1 to ${READY_TIMEOUT_MAX}, not "${v}"; nothing was done.`);
    }
}

// ovhost data provision writes a service's database URLs into an env file. It takes --dry-run and nothing else: an
// option it did not know (--env-file <path>, --env production, --database <name>) used to be ignored, so the real
// run went ahead with the default destination. The refusal comes before the inventory or the data role's script.
// ovhost service add writes the inventory, the env file and runs the same provisioning: its options are checked the
// same way (a typo such as --dryrun did the real run).
function checkProvision(pos, opts, switchValues = {}) {
    const name = pos[0] === 'data' && pos[1] === 'provision' ? 'data provision' : pos[0] === 'service' && pos[1] === 'add' ? 'service add' : null;
    if (!name) return;
    const unknown = Object.keys(opts).filter((k) => k !== 'dry-run' && !COMMON_FLAGS.includes(k));
    if (unknown.length) {
        throw new UsageError(`${name} does not take ${unknown.map((k) => `--${k}`).join(', ')}; nothing was done. It takes: --dry-run. It writes to the service's own services.<id>.envFile and creates the database that inventory entry names.`);
    }
    const given = Object.keys(switchValues);
    if (given.length) throw new UsageError(`${given.map((k) => `--${k}=${switchValues[k]}`).join(', ')}: a switch takes no value; leave it out to keep it off; nothing was done.`);
    if (pos.length > 3) throw new UsageError(`${name} takes one service, not ${pos.length - 2} (${pos.slice(2).join(' ')}); nothing was done.`);
    if (pos[2] !== undefined && !SERVICE_RE.test(pos[2])) throw new UsageError(`"${pos[2]}" is not a service id (${SERVICE_RE}); nothing was done.`);
}

const ICON = { ok: '  ok ', warn: 'WARN ', error: 'FAIL ', info: 'info ' };

function short(sha) { return sha ? sha.slice(0, 12) : '-'; }

/** One worker instance in `ovhost status`: its state, or the health a person must act on, with how often and since when. */
function workerLabel(w) {
    const name = w.unit.replace(/\.service$/, '');
    const since = w.since ? ` since ${w.since.slice(0, 16).replace('T', ' ')} UTC` : '';
    if (w.health === 'restart-loop') return `${name}=restart-loop(${w.restarts == null ? 'restarts unknown' : `${w.restarts} restarts`}${since})`;
    if (w.health === 'failed') return `${name}=failed(${w.result || 'unknown reason'}${since})`;
    if (w.health === 'unknown') return `${name}=unknown${w.active && w.active !== 'unknown' ? `(${w.active})` : ''}`;
    return `${name}=${w.active}${w.restarts ? `(${w.restarts} restarts)` : ''}`;
}

function count(opts, name, dflt) {
    if (opts[name] == null) return dflt;
    const n = Number(opts[name]);
    if (!(Number.isInteger(n) && n >= 1 && n <= 366)) throw new UsageError(`--${name} must be a whole number from 1`);
    return n;
}

function bytes(n) {
    if (n == null) return '?';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
    return `${i ? v.toFixed(1) : v} ${u[i]}`;
}

/** An announce result without the envelope, for --json. */
function announcedSummary(a) {
    const { envelope, ...rest } = a;
    return rest;
}

/** The status row's second line: code on disk, runtime, the verified process, the descriptor and the pins, each apart. */
/** Live's media plane under its service: release, idle or how many streams, attached or not; away is a warning. */
function planeLabel(a) {
    const p = a.plane;
    const parts = [`media plane ${a.active}`];
    if (p.release) parts.push(`release ${p.release}${p.link && !lib.mediaPlane.sameRelease(p.link, p.release) ? ` (the link names ${p.link})` : ''}`);
    else if (p.link) parts.push(`link ${p.link}`);
    if (p.idle === true) parts.push('idle');
    else if (p.idle === false) parts.push(p.streams ? `${p.streams} stream(s) on it` : 'somebody on it');
    else if (p.lookError) parts.push(`look: ${p.lookError}`);
    if (p.attached != null) parts.push(p.attached ? 'Live attached' : 'Live not attached');
    if (p.switch) parts.push(`switch ${p.switch}`);
    return `${parts.join(', ')}${p.warning ? `\n${''.padEnd(10)} warning: ${p.warning}` : ''}`;
}

function revisionsLabel(v) {
    const pin = ([n, p]) => {
        const name = n.replace(/^openvibe-/, '');
        if (p.state === 'installed') return `${name} ${p.locked}`;
        if (p.state === 'not installed') return `${name} ${p.locked || '?'} NOT INSTALLED${p.optional ? ' (optional)' : ''}`;
        if (p.state === 'differs') return `${name} locked ${p.locked} INSTALLED ${p.installed}`;
        return `${name} unknown (${p.error || 'unreadable'})`;
    };
    const libs = v.pins ? Object.entries(v.pins).map(pin).join(' ') || 'none' : `unknown (${v.pinsError})`;
    const p = v.process;
    const proc = p.state === 'verified' ? `${p.release} verified`
        : p.state === 'differs' ? `${p.release} DIFFERS FROM CODE`
        : p.state === 'deleted' ? `${p.release} DELETED (runs from a removed release directory)`
        : `${p.state}${p.reason ? ` (${p.reason})` : ''}`;
    const m = v.manifest;
    const desc = m.state === 'named' ? `${m.release}${m.matchesCode === false ? ' DIFFERS FROM CODE' : ''}` : `${m.state}${m.reason ? ` (${m.reason})` : ''}`;
    return `code ${v.code ? short(v.code) : `unknown (${v.codeError})`}${v.artifact ? ` release ${v.artifact}` : ''} · runtime ${v.runtime} · process ${proc} · descriptor ${desc} · pins ${libs}`;
}

async function main(argv, { exec = lib.createSystemExecutor(), out = (s) => process.stdout.write(`${s}\n`), env = process.env, s3 = lib.offsite.createClient, browserCheck = runBrowserCheck, selfPath = null } = {}) {
    let parsed;
    try { parsed = parseArgs(argv); } catch (err) { out(err.message); out(USAGE); return 1; }
    const { pos, opts, switchValues } = parsed;
    const cmd = pos[0];
    if (opts.version || cmd === 'version') { out(`ovhost ${VERSION}`); return 0; }
    if (!cmd || opts.help) { out(USAGE); return cmd || opts.help ? 0 : 1; }
    const json = !!opts.json;
    const log = json ? () => {} : (s) => out(`[ovhost] ${s}`);
    const emit = (obj) => out(JSON.stringify(obj, null, 2));
    const needService = () => { if (!pos[1]) throw new UsageError(`${cmd} needs a <service>`); return pos[1]; };

    try {
        checkTarget(cmd, pos, opts, switchValues);
        checkProvision(pos, opts, switchValues);
        // The DNS adapter runs on the operator's workstation (where the Cloudflare token is), which has no inventory.
        let inv;
        try { inv = await lib.inventory.load(exec, { file: opts.inventory, env }); } catch (err) {
            const noInventoryOk = cmd === 'dns' || cmd === 'self-update' || cmd === 'access-gate' || (cmd === 'capabilities' && !pos[1]);
            if (!noInventoryOk || opts.inventory || !(err instanceof InventoryError)) throw err;
            inv = { dns: { dnsOnly: lib.dns.DEFAULT_DNS_ONLY }, services: {} };
        }
        const ctx = { exec, inv, log };
        switch (cmd) {
        case 'capabilities': {
            // Older per-repository deploy wrappers still query this command before invoking ovhost.
            const lines = [`ovhost=${VERSION}`, `deploy-api=${DEPLOY_API}`, `strategies=${lib.inventory.STRATEGIES.join(',')}`, 'commands=plan,deploy,rollback,announce,capabilities', 'deploy-flags=--wait-idle,--force,--restart,--to,--install-units,--ready-timeout,--prepare-only,--no-announce'];
            const row = { ovhost: VERSION, deployApi: DEPLOY_API, strategies: lib.inventory.STRATEGIES };
            if (pos[1]) {
                const svc = lib.inventory.service(inv, pos[1]);
                lines.push(`service=${svc.id}`, `strategy=${svc.strategy || 'none'}`, `managed=${svc.managed ? 'yes' : 'no'}`, `layout=${svc.layout}`);
                Object.assign(row, { service: svc.id, strategy: svc.strategy, managed: svc.managed, layout: svc.layout, unmanagedReason: svc.unmanagedReason });
            }
            if (json) emit(row); else for (const l of lines) out(l);
            return 0;
        }
        case 'self-update': {
            // Update the CLI install itself (its own real path), never a service: fetch, --ff-only
            // merge origin/main, npm ci. No unit is touched.
            const r = await lib.selfUpdate(ctx, { selfPath: selfPath || process.argv[1], dryRun: !!opts['dry-run'] });
            if (json) { emit(r); return 0; }
            if (r.upToDate) out(`ovhost ${short(r.oldSha)} is up to date (${r.remote}/${r.branch})`);
            else out(`ovhost ${short(r.oldSha)} to ${short(r.newSha)} (${r.commits} commit${r.commits === 1 ? '' : 's'})${r.dryRun ? ' (dry run: nothing changed)' : ''}`);
            if (r.dryRun && !r.upToDate) out(`  would: git fetch ${r.remote} ${r.branch}; git merge --ff-only ${r.remote}/${r.branch}; npm ci --omit=dev --no-audit --no-fund in ${r.installDir}`);
            else if (r.updated) log(`updated ${r.installDir} (${r.lockfileRestored ? 'lockfile restored; ' : ''}nothing restarted)`);
            return 0;
        }
        case 'service': {
            if (pos[1] !== 'add' || !pos[2] || pos[3]) throw new UsageError('usage: ovhost service add <id> [--dry-run]');
            const r = await lib.serviceAdd.add(ctx, pos[2], { selfPath: selfPath || process.argv[1], dryRun: !!opts['dry-run'] });
            if (json) emit(r);
            else if (r.dryRun) for (const step of r.plan) out(`would: ${step}`);
            else {
                out(`added ${r.service}; inventory backup: ${r.backup}`);
                out(`checkout: ${r.repo}; env file: ${r.envFile} (0600; set ${r.envNames.join(', ')})`);
                if (r.provisioned) out(`data provision ${r.service}: complete`);
                if (r.unset.length) out(`still empty in ${r.envFile}: ${r.unset.join(', ')}`);
                for (const step of r.remaining) out(step);
            }
            return 0;
        }
        case 'install': {
            if (!pos[1] || pos[2] || Object.keys(switchValues).length || Object.keys(opts).some((k) => k !== 'dry-run' && !COMMON_FLAGS.includes(k))) throw new UsageError('usage: ovhost install <name> [--dry-run]; nothing was done');
            let r;
            try { r = await lib.pinnedInstall.install(ctx, pos[1], { dryRun: !!opts['dry-run'] }); } catch (err) {
                if (!(err instanceof lib.pinnedInstall.InstallError)) throw err;
                if (json) emit({ name: pos[1], error: err.message }); else out(`[ovhost] ${err.message}`);
                return 1;
            }
            if (json) { emit(r); return 0; }
            for (const s of r.steps) out(`${s.changes ? (r.dryRun ? 'would' : 'done ') : 'ok   '}  ${s.step}`);
            for (const w of r.warnings) out(`note   ${w}`);
            out(`${r.name}: ${r.dryRun ? (r.changed ? 'dry run, nothing changed' : 'installed already') : r.changed ? `installed from ${r.release}` : 'installed already, nothing changed'}`);
            return 0;
        }
        case 'restart': {
            if (!pos[1] || pos[2] || Object.keys(switchValues).length || Object.keys(opts).some((k) => !['wait-idle', 'force', 'to'].includes(k) && !COMMON_FLAGS.includes(k))) throw new UsageError('usage: ovhost restart <name> [--wait-idle] [--to <release>] [--force]; nothing was done');
            let r;
            try { r = await lib.mediaPlane.restart(ctx, pos[1], { waitIdle: !!opts['wait-idle'], force: !!opts.force, to: opts.to || null }); } catch (err) {
                if (!(err instanceof lib.mediaPlane.PlaneError)) throw err;
                if (json) emit({ name: pos[1], error: err.message, exitCode: err.exitCode }); else out(`[ovhost] ${err.message}`);
                return err.exitCode;
            }
            if (json) emit(r);
            else out(`${r.name}: restarted on ${r.release} (was ${r.was})${r.expectAttach ? ', Live attached' : '; Live\'s switch is off, so nothing attaches'}`);
            return 0;
        }
        case 'data': {
            // The data role's own scripts, run from ovhost's install (ADR-035): the agent pipeline
            // reaches ovhost, not the shell. Output is redacted and the script's exit code passes through.
            const sub = pos[1];
            if (sub !== 'provision') throw new UsageError('usage: ovhost data provision <service> [--dry-run]');
            const id = pos[2];
            if (!id) throw new UsageError(`data ${sub} needs a <service>`);
            const o = { selfPath: selfPath || process.argv[1], dryRun: !!opts['dry-run'] };
            const r = await lib.data.provision(ctx, id, o);
            if (json) { emit(r); return r.code === null ? 0 : r.code; }
            if (r.dryRun) { out(`would run: ${r.command}`); return 0; }
            for (const l of String(r.stdout).split('\n')) if (l) out(l);
            for (const l of String(r.stderr).split('\n')) if (l) out(l);
            if (!r.ok) out(`[ovhost] data ${r.action} ${r.service} failed (exit ${r.code})`);
            return r.code;
        }
        case 'access-gate': {
            // Read-only: the access broker's host-side install (openvibe-agents docs/access.md). Changes nothing.
            if (pos[1] || (opts.user !== undefined && !/^[a-z_][a-z0-9_-]{0,31}$/.test(String(opts.user)))) throw new UsageError('usage: ovhost access-gate [--user <name>]');
            if (!(await exec.isRoot())) { out('[ovhost] access-gate must run as root (sudo ovhost access-gate): it reads the sudoers files'); return 1; }
            const r = await lib.accessGate.check(exec, { user: opts.user || 'ovbroker' });
            if (json) { emit(r); return r.ok ? 0 : 2; }
            for (const f of r.findings) out(`${ICON[f.level]} ${f.area.padEnd(8)} ${f.message}`);
            for (const a of r.allowed) out(`  allow    ${a.action.padEnd(16)} ${a.command}`);
            if (r.state === 'absent') out(`${r.user}: NOT installed: the access broker still reaches this host through the owner's ssh login (install: ov access ssh-setup, openvibe-agents docs/access.md)`);
            else out(`${r.user}: ${r.ok ? 'installed and restricted' : `LOOSE (${r.errors} error(s)): fix before switching the broker to its key`}`);
            return r.ok ? 0 : 2;
        }
        case 'validate': {
            const r = await lib.validate(ctx, needService(), { manifestFile: opts.manifest });
            if (json) emit(r);
            else {
                for (const f of r.findings) out(`${ICON[f.level]} ${f.area.padEnd(8)} ${f.message}`);
                out(`${r.service}: ${r.ok ? 'valid' : 'NOT valid'} (${r.errors} error(s), ${r.warnings} warning(s))`);
            }
            return r.ok ? 0 : 2;
        }
        case 'show': {
            // The inventory as ovhost reads it (defaults applied). It holds no secret values.
            const ids = pos.slice(1);
            const list = ids.length ? ids.map((id) => lib.inventory.service(inv, id)) : Object.values(inv.services);
            const rows = list.map((s) => ({ id: s.id, managed: s.managed, repo: s.repo, owner: s.owner, runAs: s.runAs, branch: s.branch, units: s.units, socketUnit: s.socketUnit || null, workerUnits: s.workerUnits, auxiliaryUnits: s.auxiliaryUnits.map((a) => a.unit), port: s.port || null, ready: s.ready ? s.ready.url : null, protected: s.protected ? s.protected.kind : null, drain: s.drain ? s.drain.policy : null, layout: s.layout }));
            if (json) { emit(ids.length === 1 ? rows[0] : rows); return 0; }
            for (const r of rows) out(`${r.id.padEnd(10)} ${r.repo}  units: ${r.units.join(' ') || '-'}${r.socketUnit ? `  socket: ${r.socketUnit}` : ''}${r.workerUnits.length ? `  workers: ${r.workerUnits.join(' ')}` : ''}${r.auxiliaryUnits.length ? `  auxiliary: ${r.auxiliaryUnits.join(' ')}` : ''}${r.protected ? `  protected: ${r.protected}` : ''}${r.managed ? '' : '  [unmanaged]'}`);
            return 0;
        }
        case 'env-names': {
            if (opts.set) {
                const r = await lib.envSet(ctx, needService());
                if (json) emit(r);
                else {
                    out(`${r.file || 'no env file declared'}${r.file && !r.found ? ' not found' : ''}: ${r.set.length} name(s) set`);
                    if (r.set.length) out(r.set.join('\n'));
                    if (r.empty.length) out(`empty: ${r.empty.join(', ')}`);
                }
                return !r.file || r.found ? 0 : 1;
            }
            const r = await lib.envNames(ctx, needService());
            if (json) emit(r);
            else if (!r.found) out(`${r.file} not found`);
            else {
                out(`${r.file}: ${r.declared.length} declared name(s)`);
                out(r.declared.join('\n'));
                if (r.commented.length) out(`commented out: ${r.commented.join(', ')}`);
            }
            return r.found ? 0 : 1;
        }
        case 'plan': {
            const p = await lib.plan(ctx, needService(), { to: opts.to, fetch: !opts['no-fetch'], restart: !!opts.restart });
            if (json) { emit(p); return 0; }
            out(`${p.service}: ${short(p.from)} to ${short(p.to)}${p.upToDate ? ' (up to date)' : ''} on ${p.branch}${p.branch !== p.expectedBranch ? ` (EXPECTED ${p.expectedBranch})` : ''}`);
            out(`  strategy           ${p.strategy || 'none'}${p.layout === 'release' ? ` (release layout, keep ${p.keep})` : ''}`);
            out(`  repo               ${p.repo}`);
            if (p.envFile) out(`  env                ${p.envFile}`);
            if (p.databases && p.databases.length) out(`  databases          ${p.databases.join(', ')}`);
            if (p.layout === 'release') out(`  release            ${p.fromRelease} to ${p.upToDate ? p.fromRelease : p.reuse ? `${p.toRelease} (exists; reused)` : `${p.toRelease} (new, prepared while ${p.fromRelease} serves)`}`);
            for (const c of p.commits.slice(0, 30)) out(`    ${c}`);
            out(`  files changed      ${p.changedFiles} (${p.codeChanged} outside the no-restart paths)`);
            if (p.layout !== 'release') out(`  tracked changes    ${p.dirty.length ? `${p.dirty.join(', ')} — deploy will refuse` : 'none'}${p.generatedDirty && p.generatedDirty.length ? ` (${p.generatedDirty.length} build output file(s) restored from git first)` : ''}`);
            for (const f of p.untrackedLockfiles || []) out(`  untracked          ${f} is removed before the merge (the release tracks it)`);
            for (const f of p.untrackedGenerated || []) out(`  untracked          ${f} is build output, removed before the merge (the release tracks it)`);
            for (const f of p.untrackedDeleted || []) out(`  untracked          ${f} is untracked before the merge (the release stops tracking it)`);
            for (const i of p.installs) out(`  ${i.pkg.padEnd(18)} ${i.install ? `install (${[i.lockfileChanged && 'lockfile changed', i.depsChanged && 'deps changed', i.missingNodeModules && 'no node_modules'].filter(Boolean).join(', ') || 'always'})` : i.reuse ? `dependencies unchanged — node_modules ${i.reuse === 'its own' ? 'kept (its own)' : `hard-linked from ${i.reuse}`}` : 'dependencies unchanged'}`);
            if (p.build && p.build.length) out(`  build              ${p.build.join(' && ')}`);
            if (p.preflight && p.preflight.length) out(`  preflight          ${p.preflight.join('; ')}`);
            out(`  restart            ${p.restartNeeded ? `yes: ${p.units.join(', ')}${p.socketUnit ? ` (socket ${p.socketUnit} stays up)` : ''}` : p.layout === 'release' && !p.upToDate ? 'no — current switches, the process keeps running' : 'no'}`);
            if (p.auxiliaryUnits && p.auxiliaryUnits.length) out(`  auxiliary          ${p.auxiliaryUnits.join(', ')} (installed with the service; not restarted unless its config changes${p.auxRestartNeeded ? ` — restarting now: ${p.auxRestart.join(', ')}` : ''})`);
            for (const u of p.pinnedUnits || []) out(`  pinned             ${u.unit} runs from ${u.link}, its own release: this deploy neither installs nor restarts it (sudo ovhost install ${u.name})`);
            if (p.extraUnits && p.extraUnits.length) out(`  units              ${p.extraUnits.join(', ')} are not in the inventory but are restarted too (unitsMatch)`);
            if (p.skippedJobs && p.skippedJobs.length) out(`  jobs               ${p.skippedJobs.join(', ')} match unitsMatch but are oneshot jobs: not restarted, not waited on`);
            if (p.socket) out(`  socket             ${p.socket.held ? `held by systemd on :${p.socket.port}` : p.socket.held === false ? `NOT held by systemd on :${p.socket.port} — a restart rebinds it (stop, restart the socket, start)` : 'unknown'}${p.socket.changed ? '; the socket unit file changed — a restart rebinds it' : ''}`);
            if (p.protectedSessions) {
                const s = p.protectedSessions;
                out(`  protected          ${s.count == null ? `UNKNOWN (${s.unknown}) — treated as active` : `${s.count} ${s.label}`}${s.notRunning ? ' (service not running)' : ''}; drain policy ${p.drainPolicy}`);
            }
            if (p.backupNeeded) out('  backup             schema files changed — databases are backed up before the restart');
            if (p.unitDrift.length) out(`  unit files         differ from the repo: ${p.unitDrift.map((u) => u.unit).join(', ')}${p.installUnits ? ' (installed by the deploy)' : ' (--install-units)'}`);
            if (p.installVhosts) out(`  nginx              ${p.nginxVhost ? `${p.nginxVhost.name} from ${p.nginxVhost.source} installed` : 'repo vhosts installed'} (nginx -t, reload) on deploy`);
            for (const v of p.vhostsRemoved || []) out(`  nginx              ${v} left the repository; it stays installed (remove by hand)`);
            if (p.nginxNotInstalled) out('  nginx              the repo vhost changed and is NOT installed by a deploy (by hand: nginx -t, reload)');
            if (p.announceFrom) out(`  announce           one release notification per ${p.announceFrom}`);
            if (!p.managed) out('  NOT MANAGED        deploy/rollback refuse this service');
            return 0;
        }
        case 'deploy':
        case 'rollback': {
            const id = needService();
            const o = { waitIdle: !!opts['wait-idle'], force: !!opts.force, restart: !!opts.restart, to: opts.to, installUnits: !!opts['install-units'], readyTimeout: opts['ready-timeout'] ? Number(opts['ready-timeout']) : undefined, prepareOnly: cmd === 'deploy' && !!opts['prepare-only'] };
            const r = cmd === 'deploy' ? await lib.deploy(ctx, id, o) : await lib.rollback(ctx, id, o);
            // Release notification (lib/announce.js): best effort, never changes the exit code.
            let announced = null;
            if (r.exitCode === 0 && ['deployed', 'rolled-back'].includes(r.record.result) && !opts['no-announce']) {
                if (r.announcements) {
                    // Sites: one notification per placeholder; the first failure stops the rest (they
                    // would fail the same way), and none of it changes the exit code.
                    announced = { service: r.record.service, each: [] };
                    for (const a of r.announcements) {
                        let x;
                        try { x = await lib.announce(ctx, a.service, { release: a.release, origin: a.origin, rollback: cmd === 'rollback', envFile: opts['events-env'], env }); } catch (e) { x = { service: a.service, published: false, error: e.message }; }
                        announced.each.push(x);
                        log(lib.announceSummary(x));
                        if (x.error || x.notConfigured) { if (!x.notConfigured) log('release notifications stopped at the first failure (the deploy stands)'); break; }
                    }
                } else {
                    try {
                        announced = await lib.announce(ctx, r.record.service, { head: r.record.to, rollback: cmd === 'rollback', envFile: opts['events-env'], env });
                    } catch (e) { announced = { service: r.record.service, published: false, error: e.message }; }
                    log(lib.announceSummary(announced));
                }
            }
            // A deployed service is scraped (lib/monitoring.js, 11-16): added to Prometheus when its metrics answer and it
            // has no job yet. Best effort, never changes the exit code.
            if (cmd === 'deploy' && r.exitCode === 0 && r.record.result === 'deployed') {
                try { const m = await lib.ensureScraped(ctx, id); if (m && m.line) log(m.line); } catch (e) { log(`monitoring: ${e.message} (the deploy stands)`); }
            }
            if (json) emit(announced ? { ...r.record, announce: announced.each ? { each: announced.each.map(announcedSummary) } : announcedSummary(announced) } : r.record);
            else if (r.record.result !== 'unchanged') out(`[ovhost] result: ${r.record.result} (release ${r.record.id})`);
            if (cmd === 'deploy' && opts['browser-check'] && !json && r.exitCode === 0 && r.record.result === 'deployed') {
                log(`browser check of ${id}'s public site (report only)…`);
                let b;
                try { b = await browserCheck(id); } catch (e) { b = { code: 2, lines: [], error: e.message }; }
                for (const line of b.lines) log(`  ${line}`);
                log(`browser check ${b.code === 0 ? 'passed' : b.code === 1 ? 'found problems (see above)' : `did not run: ${b.error}`}; the deploy stands`);
            }
            return r.exitCode;
        }
        case 'announce': {
            const id = needService();
            const a = await lib.announce(ctx, id, {
                release: opts.release, commit: opts.commit, origin: opts.origin,
                force: !!opts.force, dryRun: !!opts['dry-run'], envFile: opts['events-env'], env,
            });
            if (json) emit(a.envelope ? { ...announcedSummary(a), envelope: a.envelope } : announcedSummary(a));
            else {
                log(lib.announceSummary(a));
                if (a.envelope) out(JSON.stringify(a.envelope, null, 2));
            }
            if (a.published || (a.skipped && !a.notConfigured)) return 0;
            return a.notConfigured ? 1 : 2;
        }
        case 'status': {
            const rows = await lib.status(ctx, pos.slice(1));
            if (json) { emit(rows); return 0; }
            for (const r of rows) {
                const units = r.units.map((u) => `${u.unit.replace(/\.service$/, '')}=${u.active}${u.restarts ? `(${u.restarts} restarts)` : ''}`).join(' ');
                const sock = r.socket ? ` socket=${r.socket.active}` : '';
                const workers = r.workers && r.workers.length ? ` workers[${r.workers.map(workerLabel).join(' ')}]` : '';
                const auxiliary = r.auxiliary && r.auxiliary.length ? ` aux[${r.auxiliary.map((a) => `${a.unit.replace(/\.service$/, '')}=${a.active}`).join(' ')}]` : '';
                const ready = readyLabel(r.ready);
                const prot = r.protected ? (r.protected.count == null ? ` ${r.protected.label}=unknown` : ` ${r.protected.label}=${r.protected.count}`) : '';
                const store = r.datastore ? ` ${datastoreLabel(r.datastore)}` : '';
                out(`${r.service.padEnd(10)} ${short(r.sha)} ${ready.padEnd(12)} ${units || '(no units)'}${sock}${workers}${auxiliary}${prot}${store}${r.managed ? '' : ' [unmanaged]'}`);
                const demo = syntheticLine(r.ready);
                if (demo) out(`${''.padEnd(10)} ${demo}`);
                for (const a of r.auxiliary || []) if (a.plane) out(`${''.padEnd(10)} ${planeLabel(a)}`);
                out(`${''.padEnd(10)} ${revisionsLabel(r.revisions)}`);
                if (opts.checks) for (const line of componentLines(r.ready)) out(line);
            }
            return 0;
        }
        case 'logs': {
            // Read-only: the journal of the service's units (the inventory's
            // service→unit mapping). journalctl runs with an argv array, never a
            // shell string, so a service id or tail can inject nothing.
            const svc = lib.inventory.service(inv, needService());
            const tail = opts.tail === undefined ? 200 : Number(opts.tail);
            if (!(Number.isInteger(tail) && tail >= 1 && tail <= 2000)) throw new UsageError('--tail must be a whole number from 1 to 2000');
            if (!svc.units.length) throw new UsageError(`${svc.id} declares no units — nothing to read from the journal`);
            const args = [];
            for (const u of svc.units) args.push('-u', u);
            args.push('-n', String(tail), '--no-pager', '-o', 'short-iso');
            const r = await exec.run('journalctl', args, { privileged: true });
            if (json) { emit({ service: svc.id, units: svc.units, tail, code: r.code, lines: String(r.stdout || '').split('\n').filter((l) => l.length) }); return r.code === 0 ? 0 : 1; }
            if (r.code !== 0) { out(`[ovhost] journalctl failed (exit ${r.code}): ${String(r.stderr || '').trim()}`); return 1; }
            if (r.stdout) out(String(r.stdout).replace(/\n$/, ''));
            return 0;
        }
        case 'reconcile': {
            // The deploy controller, phase 1 (WS-X11): auto services follow main at green CI (lib/reconcile.js).
            const only = pos.slice(1).length ? pos.slice(1) : null;
            const pass = await lib.reconcile(ctx, { only, dryRun: !!opts['dry-run'], token: env.OVHOST_GITHUB_TOKEN || env.GITHUB_TOKEN || null, env });
            if (json) { emit(pass); return pass.services.some((x) => x.action === 'failed' || x.action === 'error') ? 1 : 0; }
            for (const x of pass.services) {
                if (x.action === 'current' && !opts.verbose) continue;
                out(`${x.id.padEnd(10)} ${String(x.policy).padEnd(7)} ${x.action}${x.from && x.to && x.from !== x.to ? ` ${short(x.from)} to ${short(x.to)}` : ''}${x.detail ? `: ${x.detail}` : ''}`);
            }
            const n = (a) => pass.services.filter((x) => x.action === a).length;
            out(`[ovhost] reconcile${pass.dryRun ? ' (dry run)' : ''}: ${n('deployed')} deployed, ${n('current')} current, ${n('docs-only')} docs-only, ${n('waiting')} waiting, ${n('blocked')} blocked, ${n('failed') + n('error')} failed`);
            return n('failed') + n('error') ? 1 : 0;
        }
        case 'releases': {
            const id = lib.inventory.service(inv, needService()).id;
            const list = await lib.releases.list(exec, inv, id);
            const limit = Number(opts.limit || 20);
            const shown = list.slice(-limit);
            if (json) { emit(shown); return 0; }
            if (!shown.length) out(`no releases recorded for ${id}`);
            for (const r of shown) {
                out(`${r.startedAt}  ${r.action.padEnd(8)} ${short(r.from)} to ${short(r.to)}  ${String(r.result).padEnd(18)} ${r.operator || ''}${r.forced ? ' FORCED' : ''}${r.lockfileChanged ? ' lockfile' : ''}${r.error ? `  (${r.error.split('\n')[0].slice(0, 100)})` : ''}`);
            }
            return 0;
        }
        case 'certs': {
            if (pos[1]) throw new UsageError('usage: ovhost certs [--warn-days <n>] (certbot.timer renews every certificate)');
            const list = await lib.certs.inventory(exec, inv, { warnDays: Number(opts['warn-days'] || 21) });
            if (json) emit(list);
            else {
                for (const c of list) {
                    out(`${String(c.status).toUpperCase().padEnd(9)} ${c.notAfter ? `${c.notAfter.slice(0, 10)} (${c.daysLeft}d)` : ''.padEnd(10)} ${c.path}${c.names ? `  [${c.names.slice(0, 4).join(', ')}${c.names.length > 4 ? `, +${c.names.length - 4}` : ''}]` : ''}${c.error ? `  ${c.error}` : ''}  used by ${c.vhosts.join(', ')}`);
                }
                out(`${list.length} certificate(s) referenced by ${inv.nginx.sitesEnabled}`);
            }
            return list.some((c) => ['expired', 'missing', 'unreadable'].includes(c.status)) ? 2 : 0;
        }
        case 'nginx': {
            if (pos[1] !== 'render') throw new UsageError('usage: ovhost nginx render <service> [--variant …] [--install]');
            const id = pos[2];
            if (!id) throw new UsageError('nginx render needs a <service>');
            const svc = lib.inventory.service(inv, id);
            const r = lib.nginx.render(inv, svc, { variant: opts.variant, manifestFile: opts.manifest });
            if (!opts.install) { out(r.text); return 0; }
            const res = await lib.nginx.install(exec, inv, [r], { log });
            if (!res.changed.length) log(`${r.name} already installed and enabled; nothing changed`);
            return 0;
        }
        case 'snapshot': {
            const r = await lib.snapshot(ctx, needService(), { out: opts.out });
            if (json) emit(r); else { out(`snapshot: ${r.file}`); out(`  ${r.entries.join('\n  ')}`); }
            return 0;
        }
        case 'backup': {
            if (opts.all) {
                if (pos[1]) throw new UsageError('backup --all takes no <service>');
                const offsiteRun = opts.offsite ? async (summary) => {
                    const cfg = await lib.offsite.loadConfig(exec, { file: opts['backup-env'], env });
                    return lib.offsite.push(ctx, summary, { cfg, client: s3(cfg) });
                } : null;
                const r = await lib.backupAll(ctx, { daily: count(opts, 'keep-daily', 7), weekly: count(opts, 'keep-weekly', 4), prune: !opts['no-prune'], offsite: offsiteRun, logical: !!opts.logical });
                if (json) emit(r);
                else {
                    for (const s of r.services) {
                        const copied = s.files.filter((f) => f.dest && !f.error);
                        const size = copied.reduce((a, f) => a + (f.bytes || 0), 0);
                        const detail = s.status === 'failed' ? s.error : s.status === 'verified' ? 'pgBackRest verified (no dump due)' : `${copied.length} file(s), ${bytes(size)}`;
                        out(`${s.status.toUpperCase().padEnd(8)} ${s.service.padEnd(10)} ${detail}${s.pruned.length ? `; pruned ${s.pruned.length}` : ''}`);
                    }
                    if (r.offsite) {
                        const o = r.offsite;
                        if (o.error) out(`OFFSITE  FAILED: ${o.error}`);
                        else out(`OFFSITE  ${o.ok ? 'ok' : 'FAILED'}: ${o.uploaded.length} file(s) to s3://${o.bucket}/${o.location} (key ${o.keyId})${o.failures.length ? `; ${o.failures.length} failure(s): ${o.failures.map((f) => `${f.service ? `${f.service}/` : ''}${f.file}: ${f.error}`).join('; ')}` : ''}${o.pruned.length ? `; pruned ${o.pruned.length} old run(s)` : ''}`);
                    }
                    out(`run ${r.run}: ${r.ok ? 'ok' : 'FAILED'}; summary ${r.file}`);
                }
                return r.ok ? 0 : 2;
            }
            const r = await lib.backup(ctx, needService(), { logical: !!opts.logical });
            if (json) emit(r);
            else {
                for (const f of r.files) out(f.skipped ? `skipped ${f.source}: ${f.skipped}` : `${f.source} to ${f.dest} (${f.bytes} bytes)`);
                // A PostgreSQL run with no dump due writes no file: say what it did instead, so a
                // silent command is never mistaken for one that did nothing.
                if (!r.files.length && r.verified) out(`pgBackRest verified: newest ${r.verified.type} backup stopped ${r.verified.stop}, WAL archiver ok: ${r.verified.walOk}; no logical dump due (--logical forces one)`);
            }
            return 0;
        }
        case 'backup-metrics': {
            // Rewrite the Prometheus textfile from a recorded run (the latest by default): after an
            // install, or when the collector directory appeared after the last run.
            const summary = await lib.readRun(exec, inv, opts.run || null);
            if (!summary) throw new UsageError(`no backup --all run recorded in ${inv.stateDir}/backup-runs`);
            const wrote = await lib.writeMetrics(ctx, summary);
            if (json) emit({ run: summary.run, written: wrote }); else out(wrote ? `backup metrics written from run ${summary.run}` : 'no textfile collector directory: nothing written');
            return 0;
        }
        case 'offsite': {
            const sub = pos[1];
            if (!['push', 'list', 'check'].includes(sub)) throw new UsageError('usage: ovhost offsite push [--run <run>] | offsite list [<service>] | offsite check');
            const cfg = await lib.offsite.loadConfig(exec, { file: opts['backup-env'], env });
            const client = s3(cfg);
            if (sub === 'check') {
                const r = await lib.offsite.check(ctx, { cfg, client });
                if (json) emit(r); else out(`off-host ok: s3://${r.bucket}/${r.prefix}/${r.host}/ at ${r.endpoint} (region ${r.region}); key id ${r.keyId}; retention ${r.retentionDays} days${r.prune ? '' : ' (pruning off)'}`);
                return 0;
            }
            if (sub === 'list') {
                const host = await lib.offsite.hostName(exec, inv, opts['from-host']);
                const runs = (await lib.offsite.listRuns(client, cfg, host)).filter((x) => !pos[2] || x.services.includes(pos[2])).map(({ keys, ...x }) => x);
                if (json) { emit(runs); return 0; }
                if (!runs.length) out(`no runs under s3://${cfg.bucket}/${cfg.prefix}/${host}/`);
                for (const x of runs) out(`${x.run}  ${String(x.objects).padStart(3)} object(s) ${bytes(x.bytes).padStart(9)}  ${x.manifest ? '' : '(no manifest) '}${x.services.join(' ')}`);
                return 0;
            }
            const summary = await lib.readRun(exec, inv, opts.run || null);
            if (!summary) throw new UsageError(opts.run ? `no backup --all run ${opts.run} in ${inv.stateDir}/backup-runs` : `no backup --all run recorded in ${inv.stateDir}/backup-runs; run ovhost backup --all first`);
            summary.offsite = await lib.offsite.push(ctx, summary, { cfg, client });
            if (!summary.offsite.ok) summary.ok = false;
            await lib.writeRun(exec, summary);
            try { await lib.writeMetrics(ctx, summary); } catch { /* metrics never fail a push */ }
            const o = summary.offsite;
            if (json) emit(o);
            else out(`OFFSITE ${o.ok ? 'ok' : 'FAILED'}: ${o.uploaded.length} file(s) to s3://${o.bucket}/${o.location}${o.failures.length ? `; failures: ${o.failures.map((f) => `${f.service ? `${f.service}/` : ''}${f.file}: ${f.error}`).join('; ')}` : ''}`);
            return o.ok ? 0 : 2;
        }
        case 'firewall': {
            const sub = pos[1];
            const fw = lib.firewall;
            if (sub === 'status' && !pos[2]) {
                const r = await fw.status(ctx);
                if (json) emit(r);
                else {
                    out(r.pending ? `firewall: change ${r.pending.id} pending (revision ${String(r.pending.revision).slice(0, 12)}, deadline ${r.pending.deadline}${r.pending.decision ? `, decided ${r.pending.decision.decision} by ${r.pending.decision.by}` : ''})` : 'firewall: nothing pending');
                    if (r.last) out(`firewall: last ${r.last.outcome} (${r.last.id}) at ${r.last.at}${r.last.error ? `: ${r.last.error}` : ''}`);
                    if (r.restoreFailed) out(`firewall: MANUAL INTERVENTION: the previous rules are not back. ${r.last.timer || 'the armed timer'} retries; else use ${r.last.recovery}`);
                }
                return r.restoreFailed ? 4 : 0;
            }
            if (sub === 'rollback' && !pos[2]) {
                const r = await fw.rollback(ctx, { id: opts.id === undefined ? null : String(opts.id), by: opts.id === undefined ? 'operator' : 'timer' });
                if (json) emit(r);
                else if (r.rolledBack) out(`firewall: previous rules restored (${r.id})`);
                else if (r.kept) out(`firewall: change ${r.id} was verified and kept; nothing to restore`);
                else if (r.stale) out(`firewall: change ${r.id} is no longer pending (${r.pendingId} is, with its own timer); left alone`);
                else if (r.pending) out(`firewall: MANUAL INTERVENTION: restoring the previous rules FAILED (${r.error}). ${r.timer || 'the armed timer'} retries; else use ${r.recovery}`);
                else out('firewall: nothing pending');
                return r.pending && !r.stale ? 4 : 0;
            }
            if (!['check', 'apply'].includes(sub) || !pos[2] || pos[3]) throw new UsageError('usage: ovhost firewall check|apply <policy.json> | ovhost firewall rollback [--id <id>] | ovhost firewall status');
            const text = await exec.readFile(pos[2], { privileged: true });
            if (text == null) throw new UsageError(`${pos[2]} not found`);
            if (sub === 'check') {
                const r = await fw.check(ctx, text);
                if (json) emit(r);
                else {
                    out(r.ok ? 'policy keeps management access' : `policy REFUSED: it drops management access (${r.missing.join('; ')})`);
                    for (const c of r.commands) out(`  ${c}`);
                }
                return r.ok ? 0 : 2;
            }
            // The timer runs with systemd's clean environment: it must be told the inventory this apply loaded
            // (--inventory or OVHOST_INVENTORY), or it reads another stateDir, finds nothing pending and stops itself.
            const r = await fw.apply(ctx, text, { selfPath: selfPath || process.argv[1], inventoryFile: require('path').resolve(opts.inventory || inv.file) });
            if (json) emit(r);
            else if (r.exitCode === 0) out(`firewall: applied and reached from outside (${r.id})`);
            else if (r.exitCode === 3) out(`firewall: NOT verified (${r.reason}); previous rules restored`);
            else out(`firewall: MANUAL INTERVENTION: ${r.reason}; restoring the previous rules failed (${r.error}). ${r.timer} retries it every minute; else use ${r.recovery}`);
            return r.exitCode;
        }
        case 'dns': {
            // WS-N task 12: the DNS adapter (lib/dns.js; Cloudflare API).
            const dns = lib.dns;
            const conn = { tokenFile: opts['token-file'], env };
            const row = (r) => `${r.name}  ${r.type}  ${r.content}${r.proxied ? '  proxied' : ''}  ttl ${r.ttl === 1 ? 'auto' : r.ttl}`;
            try {
                const sub = pos[1];
                if (sub === 'list') {
                    if (!pos[2]) throw new UsageError('usage: ovhost dns list <zone>');
                    const r = await dns.list(ctx, pos[2], conn);
                    if (json) emit(r); else { out(`zone ${r.zone}: ${r.records.length} record(s)`); for (const x of r.records) out(`  ${row(x)}`); }
                    return 0;
                }
                if (sub === 'ensure' || sub === 'delete') {
                    if (!pos[2] || !pos[3] || (sub === 'ensure' && !pos[4])) throw new UsageError(sub === 'ensure' ? 'usage: ovhost dns ensure <name> <type> <content> (--proxied|--dns-only) [--ttl <s>] [--apply]' : 'usage: ovhost dns delete <name> <type> [--apply]');
                    if (opts.proxied && opts['dns-only']) throw new UsageError('--proxied or --dns-only, not both');
                    const r = sub === 'ensure'
                        ? await dns.ensure(ctx, { name: pos[2], type: pos[3], content: pos[4], proxied: opts.proxied ? true : opts['dns-only'] ? false : undefined, ttl: opts.ttl != null ? Number(opts.ttl) : undefined }, { apply: !!opts.apply, ...conn })
                        : await dns.remove(ctx, { name: pos[2], type: pos[3] }, { apply: !!opts.apply, ...conn });
                    if (json) emit(r);
                    else {
                        out(`${r.dryRun ? 'would ' : ''}${r.action} in ${r.zone}${r.dryRun ? ' (dry run; --apply to change)' : ''}`);
                        if (r.before) out(`  before: ${row(r.before)}`);
                        if (r.after) out(`  after:  ${row(r.after)}`);
                    }
                    return 0;
                }
                throw new UsageError('usage: ovhost dns list|ensure|delete …');
            } catch (err) {
                if (err instanceof dns.DnsError) { (json ? emit({ ok: false, error: err.message }) : out(`[ovhost] ✗ ${err.message}`)); return err.exitCode; }
                throw err;
            }
        }
        case 'incident':
        case 'maintenance':
        case 'freeze':
        case 'unfreeze': {
            // WS-N task 12: incident and maintenance controls (lib/incidents.js).
            const inc = lib.incidents;
            const conn = { envFile: opts['events-env'], env };
            const show = (i) => `${i.id}  ${i.kind === 'maintenance' ? 'maintenance' : (i.severity || 'incident')}  ${i.state}  ${i.services.join(',')}  ${i.title}${i.ends_at ? `  (until ${i.ends_at})` : ''}`;
            try {
                if (cmd === 'freeze') {
                    if (!pos[1]) { const f = await inc.freezes(ctx); if (json) emit(f); else if (!f.length) out('nothing is frozen'); else for (const x of f) out(`${x.service}  since ${x.at}  ${x.reason}${x.incident ? ` (${x.incident})` : ''}`); return 0; }
                    const r = await inc.freeze(ctx, pos[1], { reason: opts.reason, incident: opts.incident, by: env.SUDO_USER || env.USER || null });
                    if (json) emit(r); else out(`frozen: ${r.service} (${r.reason}); deploys refuse it until ovhost unfreeze ${r.service}`);
                    return 0;
                }
                if (cmd === 'unfreeze') {
                    if (!pos[1]) throw new UsageError('usage: ovhost unfreeze <service|all>');
                    const had = await inc.unfreeze(ctx, pos[1]);
                    out(had ? `unfrozen: ${pos[1]}` : `${pos[1]} was not frozen`);
                    return 0;
                }
                const sub = pos[1];
                let r;
                if (cmd === 'incident') {
                    if (sub === 'open') r = await inc.open(ctx, opts, conn);
                    else if (sub === 'update') r = await inc.update(ctx, pos[2], opts, conn);
                    else if (sub === 'list') { const l = await inc.list(ctx, conn); if (json) emit(l); else { out(`active: ${l.active.length}`); for (const i of l.active) out(`  ${show(i)}`); out(`closed in the last 30 days: ${l.recent.length}`); for (const i of l.recent) out(`  ${show(i)}`); } return 0; }
                    else throw new UsageError('usage: ovhost incident open|update|list …');
                } else {
                    if (sub === 'schedule') {
                        r = await inc.schedule(ctx, opts, conn);
                        if (opts.freeze) for (const s of r.services) await inc.freeze(ctx, s, { reason: `maintenance: ${r.title}`, incident: r.id, by: env.SUDO_USER || env.USER || null });
                    } else if (sub === 'start') r = await inc.update(ctx, pos[2], { state: 'in_progress', message: opts.message }, conn);
                    else if (sub === 'complete') {
                        r = await inc.update(ctx, pos[2], { state: 'completed', message: opts.message }, conn);
                        for (const f of await inc.freezes(ctx)) if (f.incident === r.id) await inc.unfreeze(ctx, f.service);
                    } else throw new UsageError('usage: ovhost maintenance schedule|start|complete …');
                }
                if (json) emit(r); else out(show(r));
                return 0;
            } catch (err) {
                if (err instanceof inc.IncidentsError) { (json ? emit({ ok: false, error: err.message }) : out(`[ovhost] ✗ ${err.message}`)); return err.exitCode; }
                throw err;
            }
        }
        case 'browser-watch': {
            // WS-H task 11: the release UX check. A failure pages through the alerts relay.
            const sites = String(opts.sites || 'live').split(',').map((x) => x.trim()).filter(Boolean);
            // Plan §AD.21 item 6: the check runs on the shared node as a Run job when that is configured, else here.
            const onRun = lib.browserCheckRun.createRunCheck({ exec: ctx.exec, inv: ctx.inv, env: process.env });
            const r = await lib.browserWatch.watch(ctx, { sites, force: !!opts.force, ...(onRun && !opts.local ? { check: onRun } : {}) });
            if (json) emit(r);
            else for (const x of r.sites) out(x.action === 'checked' ? `${x.ok ? 'ok  ' : 'FAIL'} ${x.site} ${x.release || '?'}${x.failing && x.failing.length ? `; failing: ${x.failing.map((f) => `${f.check} ${f.fail}`).join(', ')} (details: ${ctx.inv.stateDir}/browser-watch/${x.site}.json)` : ''}`
                : x.action === 'skipped' ? `skip ${x.site} ${x.release || '?'} (${x.reason}; last ${x.ok ? 'passed' : 'failed'})` : `ERR  ${x.site}: ${x.reason}`);
            return r.sites.some((x) => x.action === 'error') ? 2 : r.sites.some((x) => x.action === 'checked' && !x.ok) ? 1 : 0;
        }
        case 'shots': {
            // Plan L9: the screenshot pass (devblog §3.3). Chrome runs as ovcheck; the WebP (quality 80) shots go to Media.
            const services = opts.sites ? String(opts.sites).split(',').map((x) => x.trim()).filter(Boolean) : null;
            const pages = opts.pages ? String(opts.pages).split(',').map((x) => x.trim()).filter(Boolean) : null;
            const { media, error } = opts['dry-run'] ? { media: null, error: null } : await lib.shots.mediaFor(ctx, { env });
            if (error && !opts['dry-run']) { out(`[ovhost] the shots cannot be stored: ${error}`); return 1; }
            const r = await lib.shots.shots(ctx, { services, pages, media, dryRun: !!opts['dry-run'], log: (m) => log(m) });
            if (json) emit(r);
            else {
                out(`${r.captured} shot(s) taken, ${r.uploaded} stored${r.pruned ? `, ${r.pruned} pruned` : ''}`);
                for (const s of r.shots) out(`  ${s.service} ${s.path} ${s.viewport} ${s.release} ${s.id}`);
                if (r.error) out(`[ovhost] ${r.error}`);
            }
            return r.error ? 2 : 0;
        }
        case 'alerts': {
            // WS-H task 11: deliver the firing Prometheus alerts to the operator through Network.
            if (pos[1] !== 'relay') throw new UsageError('usage: ovhost alerts relay [--prometheus <url>] [--dry-run] [--events-env <file>]');
            const r = await lib.alerts.relay(ctx, { prometheus: opts.prometheus, envFile: opts['events-env'], env, dryRun: !!opts['dry-run'] });
            if (json) emit(r);
            else if (!r.ok) out(`ALERTS not delivered (${r.stage}): ${r.error}`);
            else if (r.dryRun) { out(`${r.firing} alert(s) firing (dry run, nothing sent)`); for (const a of r.alerts) out(`  ${a.severity.padEnd(8)} ${a.name}  ${a.summary}`); }
            else out(`ALERTS delivered: ${r.firing} firing; opened ${r.result.opened}, reminded ${r.result.reminded}, resolved ${r.result.resolved}; ${r.result.notified} notification(s)`);
            return r.ok ? 0 : 2;
        }
        case 'perf-window': {
            // Plan 302: matched timing windows, read-only (lib/perf-window.js).
            if (!pos[1] || pos[2]) throw new UsageError('usage: ovhost perf-window <service> [--method GET] [--route <template>] [--recent 1h] [--baseline 24h] [--min-samples 200] [--across-restart]');
            const id = lib.inventory.service(inv, pos[1]).id;
            const seconds = (name, dflt, min, max) => {
                if (opts[name] == null) return dflt;
                const m = /^(\d+)([smhd]?)$/.exec(String(opts[name]));
                const n = m ? Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : NaN;
                if (!(n >= min && n <= max)) throw new UsageError(`--${name} must be a duration from ${min / 60} minutes to ${max / 86400} days, such as 1h or 30m`);
                return n;
            };
            if (opts['across-restart'] && opts.recent != null) throw new UsageError('--across-restart measures from the restart to now; leave out --recent');
            const minSamples = opts['min-samples'] == null ? 200 : Number(opts['min-samples']);
            if (!(Number.isInteger(minSamples) && minSamples >= 1 && minSamples <= 1000000)) throw new UsageError('--min-samples must be a whole number from 1');
            let r;
            try {
                r = await lib.perfWindow.perfWindow(ctx, {
                    service: id, method: String(opts.method || 'GET').toUpperCase(), route: opts.route == null ? null : String(opts.route),
                    recentSeconds: seconds('recent', 3600, 300, 7 * 86400), baselineSeconds: seconds('baseline', 86400, 300, 30 * 86400),
                    minSamples, acrossRestart: !!opts['across-restart'], prometheus: opts.prometheus, env,
                });
            } catch (e) { if (e instanceof TypeError) throw new UsageError(e.message); throw e; }
            if (json) emit(r);
            else for (const l of lib.perfWindow.format(r)) out(l);
            return r.comparable ? 0 : 2;
        }
        case 'headroom': {
            // Plan card 75 (OPS-02): measurements, not a budget, decide whether queueable work runs here. Read-only.
            const r = await lib.headroom.headroom(ctx, { prometheus: opts.prometheus, env });
            const d = r.decision;
            if (json) emit(r);
            else {
                if (!r.ok) out(`[ovhost] Prometheus did not answer at ${r.prometheus}`);
                out(`batch: ${d.batch.action.toUpperCase()}${d.batch.reasons.length ? '' : ' (every reading is inside its limit)'}`);
                for (const x of d.batch.reasons) out(`  ${x}`);
                out(`interactive: serve${d.interactive.strained ? ' (strained)' : ''}; ${d.interactive.reason}`);
                out(`storage: ${d.storage.action}; ${d.storage.reason}`);
            }
            return !r.ok ? 2 : d.batch.action === 'run' ? 0 : 1;
        }
        case 'headroom-proof': {
            // Plan card 75 (OPS-02): seven matched days before and after a change, read-only (lib/headroom-proof.js).
            const usage = 'usage: ovhost headroom-proof --change <iso> [--prometheus <url>]';
            if (pos[1] || opts.change == null) throw new UsageError(usage);
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(String(opts.change))) throw new UsageError('--change must be a moment with its zone, such as 2026-12-20T00:00:00Z');
            let r;
            try {
                r = await lib.headroomProof.headroomProof(ctx, { changeMs: Date.parse(opts.change), prometheus: opts.prometheus, env });
            } catch (e) { if (e instanceof TypeError) throw new UsageError(e.message); throw e; }
            if (json) emit(r);
            else for (const l of lib.headroomProof.format(r)) out(l);
            return r.complete ? 0 : 2;
        }
        case 'errors': {
            // Plan 359: recurring errors grouped by shape, and one finding per stuck loop (lib/error-groups.js). Read-only.
            const hours = (name, dflt, min, max) => {
                if (opts[name] == null) return dflt;
                const n = Number(opts[name]);
                if (!(Number.isInteger(n) && n >= min && n <= max)) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
                return n;
            };
            const sinceHours = hours('since', 24, 1, 168);
            const stuckHours = hours('stuck-hours', 6, 2, 48);
            const top = hours('top', 20, 1, 200);
            if (stuckHours > sinceHours) throw new UsageError('--stuck-hours cannot be more than --since');
            const r = await lib.errorGroups.errorGroups(ctx, { services: pos.slice(1), sinceHours, stuckHours, top, metrics: !!opts.metrics });
            if (json) emit(r);
            else {
                const why = { capped: 'capped', unparsed: 'unparsable lines', 'journal-short': `the journal does not reach back ${r.stuck_hours} h`, 'journal-unknown': 'the journal\'s reach could not be read' };
                for (const s of r.services) {
                    if (s.error) { out(`${s.service}: not read (${s.error}); stuck loops unknown`); continue; }
                    if (s.read === 'partial') out(`${s.service}: partial read (${s.partial.map((p) => (p === 'capped' ? `capped at the newest lines, last ${s.read_hours} h` : why[p] || p)).join('; ')})${s.loops_known ? '' : '; stuck loops unknown'}`);
                    if (!s.lines) continue;
                    out(`${s.service}: ${s.lines} error line(s) in ${s.groups.length + (s.others ? 1 : 0)} group(s), last ${s.read_hours} h`);
                    for (const g of s.groups) out(`  ${String(g.count).padStart(6)}x  ${g.stuck ? `STUCK ${g.cause.padEnd(6)}` : `${g.hours}/${r.stuck_hours} h`.padEnd(12)}  ${g.shape}`);
                    if (s.others) out(`  ${String(s.others).padStart(6)}x  others`);
                }
                for (const l of r.loops) out(`stuck: ${l.service} from ${[...l.units, ...(l.unattributed ? [`${l.unattributed} unattributed line(s)`] : [])].join(', ')}`);
                const unknown = r.services.filter((s) => !s.loops_known).map((s) => s.service);
                if (r.loops.length) out(`${r.loops.length} stuck loop(s): the same error every hour for ${r.stuck_hours} h`);
                else if (!unknown.length) out(`no stuck loop in the last ${r.stuck_hours} h`);
                if (unknown.length) out(`stuck loops unknown for ${unknown.join(', ')}: the read failed or was partial`);
                if (r.metrics && !r.metrics.written) out(`metrics not written: ${r.metrics.error}`);
            }
            return !r.ok ? 2 : r.loops.length ? 1 : 0;
        }
        case 'nodes': {
            // WS-X1 step 3: this inventory's machines, with measured health, to Network's node registry.
            if (pos[1] !== 'report') throw new UsageError('usage: ovhost nodes report [--dry-run] [--events-env <file>]');
            const r = await lib.nodes.report(ctx, { envFile: opts['events-env'], env, dryRun: !!opts['dry-run'] });
            if (json) emit(r);
            else if (!r.ok) out(`NODES not reported (${r.stage}): ${r.error}`);
            else {
                out(r.dryRun ? `${r.probes.length} node(s) of ${r.source} (dry run, nothing sent)` : `NODES reported: ${r.probes.length} node(s) of ${r.source}; the registry lists ${r.registered}${r.down.length ? `, down: ${r.down.join(', ')}` : ''}`);
                for (const p of r.probes) out(`  ${p.status.padEnd(9)} ${p.id}  ${p.detail}`);
            }
            return r.ok ? 0 : 2;
        }
        case 'archive': {
            // WS-S task 6: dead and backup database files, encrypted off-host before the owner deletes them.
            const sub = pos[1];
            if (!['push', 'list', 'restore'].includes(sub)) throw new UsageError('usage: ovhost archive push <file>... [--note <text>] | archive list | archive restore <stamp> <path> --out <dir>');
            const cfg = await lib.offsite.loadConfig(exec, { file: opts['backup-env'], env });
            const client = s3(cfg);
            try {
                if (sub === 'list') {
                    const rows = await lib.archive.list(ctx, { cfg, client });
                    if (json) { emit(rows); return 0; }
                    if (!rows.length) out('no archives off-host');
                    for (const x of rows) out(x.error ? `${x.stamp}  ${x.error}` : `${x.stamp}  ${String(x.files).padStart(3)} file(s) ${bytes(x.plainBytes).padStart(9)}${x.failures ? `  ${x.failures} failed` : ''}  ${x.note}`);
                    return 0;
                }
                if (sub === 'restore') {
                    if (!pos[2] || !pos[3]) throw new UsageError('archive restore needs <stamp> <path> --out <dir>');
                    const r = await lib.archive.restore(ctx, pos[2], pos[3], { cfg, client, out: opts.out });
                    if (json) emit(r); else out(`restored ${pos[3]} into ${r.file} (${bytes(r.bytes)}, sha256 ${r.sha256.slice(0, 16)}…, root-only)`);
                    return 0;
                }
                const r = await lib.archive.push(ctx, pos.slice(2), { cfg, client, note: opts.note || '' });
                if (json) emit(r);
                else {
                    for (const f of r.files) out(`archived ${f.path}  ${bytes(f.plainBytes)}  sha256 ${f.plainSha256.slice(0, 16)}…`);
                    for (const f of r.failures) out(`✗ ${f.path}: ${f.error}`);
                    out(`ARCHIVE ${r.ok ? 'ok' : 'INCOMPLETE'}: ${r.files.length} file(s) at ${r.location} (record ${inv.stateDir}/archives/${r.stamp}.json). Nothing was deleted.`);
                }
                return r.ok ? 0 : 2;
            } catch (err) {
                if (err instanceof lib.archive.ArchiveError) { (json ? emit({ ok: false, error: err.message }) : out(`ARCHIVE refused: ${err.message}`)); return err.exitCode; }
                throw err;
            }
        }
        case 'restore-download': {
            const id = needService();
            if (!pos[2]) throw new UsageError('restore-download needs a <run> (a run id such as 20260923-033000, or latest)');
            const cfg = await lib.offsite.loadConfig(exec, { file: opts['backup-env'], env });
            const r = await lib.offsite.restoreDownload(ctx, id, pos[2], { cfg, client: s3(cfg), out: opts.out, host: opts['from-host'] });
            if (json) { emit(r); return 0; }
            for (const f of r.files) out(`${f.file}  ${bytes(f.bytes)}  sha256 ${f.sha256.slice(0, 16)}…  check ${f.check}  (was ${f.source})`);
            out(`restored ${r.service} from ${r.host}/${r.run} into ${r.dir} (root-only). Nothing live was touched;`);
            out('see docs/backups.md "Restoring from an off-host copy" to put a copy in place.');
            return 0;
        }
        case 'drill': {
            const r = await lib.drill(ctx, needService(), { backup: opts.backup, keep: !!opts.keep });
            if (json) emit(r.record);
            else {
                out(`[ovhost] drill ${r.record.result}${r.record.failure ? ` at ${r.record.failure.stage}: ${r.record.failure.message}` : ''}`);
                out('Row for docs/restore-drills.md:');
                out(r.record.markdown);
            }
            return r.exitCode;
        }
        default:
            throw new UsageError(`unknown command "${cmd}"`);
        }
    } catch (err) {
        if (err instanceof UsageError) { out(err.message); return 1; }
        // `errors` keeps exit 1 for a stuck loop (openvibe-errorgroups.service counts it a good run), so an inventory it
        // could not load, or a service it does not list, is a read that did not happen: exit 2, never a loop.
        if (err instanceof InventoryError || err instanceof LockedError) { out(`[ovhost] ${err.message}`); return cmd === 'errors' ? 2 : 1; }
        if (err instanceof SocketGuardError) { out(`[ovhost] ${err.message}`); return 1; }
        if (err instanceof lib.DrillError) { out(`[ovhost] ${err.message}`); return err.exitCode; }
        if (err instanceof lib.offsite.OffsiteError) { out(`[ovhost] ✗ ${err.message}`); return err.exitCode; }
        if (err instanceof lib.OpError) { out(`[ovhost] ✗ ${err.message}`); return err.exitCode; }
        if (err instanceof lib.firewall.FirewallError) { out(`[ovhost] ${err.message}`); return err.exitCode; }
        if (err instanceof lib.AnnounceError) { out(`[ovhost] ${err.message}`); return err.exitCode; }
        out(`[ovhost] ✗ ${err.message}`);
        return 2;
    }
}

module.exports = { main, parseArgs, USAGE };
