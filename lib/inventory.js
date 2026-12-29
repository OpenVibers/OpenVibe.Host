'use strict';
/**
 * The host inventory: one JSON file describing every service on the host (see host.example.json).
 * The real file lives at /etc/openvibe/host.json and is never committed.
 *
 * load() normalises every entry and rejects anything that could turn a typo into damage: relative
 * paths, unit names that are not units, a socket unit listed as a service unit, vhost names with a
 * path in them. When ovhost runs as root the inventory must be root-owned and not group/world
 * writable — otherwise anyone who can edit it could point a root process at arbitrary files.
 */
const path = require('path');

const DEFAULT_PATHS = ['/etc/openvibe/host.json'];

class InventoryError extends Error {}

const ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const UNIT_RE = /^[A-Za-z0-9@._-]+\.(service|socket)$/;
// unitSources may also carry a slice (Stalwart's memory cap) and drop-ins; only .service units are restarted.
const SOURCE_UNIT_RE = /^[A-Za-z0-9@._-]+\.(service|socket|slice)$/;
// A worker unit is a template (`name@.service`) or a plain service unit.
const WORKER_UNIT_RE = /^[A-Za-z0-9@._-]+\.service$/;
// An auxiliary unit is a plain service unit that belongs to a service but is not restarted with it.
const AUX_UNIT_RE = /^[A-Za-z0-9@._-]+\.service$/;
const FILE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const DRAIN_POLICIES = ['refuse', 'wait', 'report'];
const PROBE_KINDS = ['http-json-count', 'postgresql-count', 'sum'];
// A PostgreSQL database an ovhost service owns: one per service in the cluster pgBackRest backs up
// (roles/data/provision.sh), reached as the postgres OS user over peer auth (no secret is ever read).
const PG_DATABASE_RE = /^ov_[a-z0-9_]+$/;

function abs(value, where) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) throw new InventoryError(`${where} must be an absolute path`);
    return path.normalize(value);
}

function rel(value, where) {
    if (typeof value !== 'string' || !value || path.isAbsolute(value) || path.normalize(value).startsWith('..')) throw new InventoryError(`${where} must be a path inside the checkout`);
    return path.normalize(value);
}

function httpsOrigin(value, where) {
    let u;
    try { u = new URL(String(value)); } catch { throw new InventoryError(`${where} must be an https:// origin`); }
    if (u.protocol !== 'https:' || u.username || u.password || u.origin !== String(value).replace(/\/+$/, '')) throw new InventoryError(`${where} must be an https:// origin such as https://openvibe.live`);
    return u.origin;
}

/**
 * Deploy strategies (roadmap WS-N task 11; docs/deploy-strategies.md). A strategy is the engine plus
 * the defaults the per-repository deploy script it replaces encoded; every default can be overridden
 * in the service entry.
 *
 *   git-checkout    an in-place checkout (Network, Events, Media, …): the default
 *   multi-app       an in-place checkout of several apps (Tools): per-app installs (apps/_* skipped),
 *                   untracked lockfiles the release tracks are removed first, preflight loads
 *   static-build    an in-place checkout with a build and repo vhosts and no process (Sites)
 *   pnpm-build      an in-place pnpm workspace with a build (Games)
 *   release-layout  releases/<id> behind a `current` symlink (Live, OpenRestream): a new release is prepared
 *                   while the old one serves, switching is an atomic rename, rollback switches back
 */
const STRATEGIES = ['git-checkout', 'multi-app', 'static-build', 'pnpm-build', 'release-layout'];
const NPM_CI = ['npm', 'ci', '--omit=dev', '--no-audit', '--no-fund'];
const PRESETS = {
    'git-checkout': {},
    'multi-app': { packages: ['apps/*'], skipPackages: ['apps/_*'], removeUntrackedLockfiles: true },
    'static-build': {
        install: { command: NPM_CI, always: true },
        build: [['node', 'build.js']],
        generated: ['dist/'],
        nginx: { repoVhosts: 'deploy/nginx/*.conf', installOnDeploy: true },
        announce: { releaseFiles: 'dist/*/release.json' },
    },
    'pnpm-build': {
        packages: ['apps/*', 'packages/*'],
        // --config.confirmModulesPurge=false: when pnpm decides node_modules must be rebuilt (made under other settings),
        // it asks first; with no terminal nothing answers, it installs nothing and exits 0 (Games, 2026-09-27: a new
        // dependency never appeared, the deploy failed its dependency check and was restored).
        install: { command: ['pnpm', 'install', '--frozen-lockfile', '--config.confirmModulesPurge=false'], always: true, lockfile: 'pnpm-lock.yaml', restoreLockfile: false, workspace: true },
        build: [['pnpm', 'build']],
    },
    'release-layout': { install: { command: NPM_CI } },
};
const NESTED = ['install', 'nginx', 'announce', 'preflight', 'release'];

function withPreset(s, strategy) {
    const preset = PRESETS[strategy] || {};
    const out = { ...preset, ...s };
    for (const k of NESTED) {
        if (preset[k] && s[k] && typeof s[k] === 'object' && !Array.isArray(s[k])) out[k] = { ...preset[k], ...s[k] };
    }
    return out;
}

const REL_ID_FORMATS = ['time-sha8', 'sha12'];

/** The `release` block of a release-layout service: where the git clone, the releases and `current` are. */
function normaliseRelease(raw, base, where) {
    const r = raw || {};
    const w = `${where}.release`;
    const inside = (v, dflt, name) => {
        const p = v == null ? path.join(base, dflt) : abs(path.isAbsolute(String(v)) ? v : path.join(base, String(v)), `${w}.${name}`);
        return path.normalize(p);
    };
    const out = {
        git: inside(r.git, 'repo', 'git'),
        releasesDir: inside(r.releases, 'releases', 'releases'),
        current: inside(r.current, 'current', 'current'),
        id: r.id == null ? 'time-sha8' : r.id,
        links: r.links || {},
        reuseModules: r.reuseModules !== false,
        chown: r.chown == null ? null : r.chown,
        keep: r.keep == null ? 5 : Number(r.keep),
        settleSeconds: r.settleSeconds == null ? 3 : Number(r.settleSeconds),
        socketPort: r.socketPort == null ? null : Number(r.socketPort),
    };
    if (!REL_ID_FORMATS.includes(out.id)) throw new InventoryError(`${w}.id must be one of ${REL_ID_FORMATS.join(', ')}`);
    if (!out.releasesDir.startsWith(`${base}/`) || !out.current.startsWith(`${base}/`)) throw new InventoryError(`${w}: releases and current must be inside ${base}`);
    if (typeof out.links !== 'object' || Array.isArray(out.links)) throw new InventoryError(`${w}.links must map a name inside each release to a link target`);
    for (const [name, target] of Object.entries(out.links)) {
        if (!FILE_NAME_RE.test(name)) throw new InventoryError(`${w}.links: "${name}" must be a plain name`);
        const resolved = typeof target === 'string' && target && !target.includes('\0') ? path.resolve(out.releasesDir, 'x', target) : '';
        if (!resolved.startsWith(`${base}/`)) throw new InventoryError(`${w}.links.${name} must point inside ${base}`);
    }
    if (out.chown != null && !/^[a-z_][a-z0-9_-]*(:[a-z_][a-z0-9_-]*)?$/.test(out.chown)) throw new InventoryError(`${w}.chown must be user or user:group`);
    if (!(Number.isInteger(out.keep) && out.keep >= 2 && out.keep <= 50)) throw new InventoryError(`${w}.keep must be a whole number from 2 to 50`);
    if (!(out.settleSeconds >= 0 && out.settleSeconds <= 60)) throw new InventoryError(`${w}.settleSeconds must be 0 to 60`);
    if (out.socketPort != null && !(Number.isInteger(out.socketPort) && out.socketPort > 0 && out.socketPort < 65536)) throw new InventoryError(`${w}.socketPort must be a TCP port`);
    return out;
}

/** `preflight`: checks that must pass before anything restarts (every strategy). */
function normalisePreflight(raw, where) {
    const p = raw || {};
    const w = `${where}.preflight`;
    const out = { syntaxCheck: p.syntaxCheck === true, dirs: p.dirs || [], checks: [] };
    if (!Array.isArray(out.dirs)) throw new InventoryError(`${w}.dirs must be a list of directories made in each package`);
    for (const d of out.dirs) rel(d, `${w}.dirs`);
    for (const [i, c] of (p.checks || []).entries()) {
        const at = `${w}.checks[${i}]`;
        if (!c || !Array.isArray(c.argv) || !c.argv.length || c.argv.some((a) => typeof a !== 'string')) throw new InventoryError(`${at}.argv must be an argv array`);
        const pk = c.packages == null ? '*' : c.packages;
        if (pk !== '*' && (!Array.isArray(pk) || !pk.length)) throw new InventoryError(`${at}.packages must be "*" or a list of package directories`);
        if (Array.isArray(pk)) for (const d of pk) if (d !== '.') rel(d, `${at}.packages`);
        out.checks.push({ label: String(c.label || c.argv.join(' ')).slice(0, 80), packages: pk, argv: c.argv, timeoutSeconds: Number(c.timeoutSeconds || 120) });
    }
    return out;
}

/**
 * `objects`: directories of blobs the service owns OUTSIDE its databases, such as OpenVibe.Host's
 * tenant object store (host.example.json: `HOST_STORAGE_DIR`) or Stalwart's message blobs. When the
 * files are named by their own sha256 (the default), `ovhost backup` archives the tree as one
 * artifact and a drill checks every blob's sha256 after restoring it. A store that compresses or
 * encrypts its blobs (Stalwart) cannot pass that check: `verify: false` still archives and restores
 * the directory, but the drill checks only the archive.
 */
function normaliseObjects(raw, where) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new InventoryError(`${where}.objects must be a list of directories`);
    const seen = new Set();
    return raw.map((o, i) => {
        const at = `${where}.objects[${i}]`;
        if (!o || typeof o !== 'object' || Array.isArray(o)) throw new InventoryError(`${at} must be an object`);
        if (!FILE_NAME_RE.test(o.name || '')) throw new InventoryError(`${at}.name must be a plain name`);
        if (seen.has(o.name)) throw new InventoryError(`${at}.name "${o.name}" is listed twice`);
        if (o.verify != null && typeof o.verify !== 'boolean') throw new InventoryError(`${at}.verify must be true or false`);
        seen.add(o.name);
        return { name: o.name, path: abs(o.path, `${at}.path`), verify: o.verify !== false };
    });
}

/**
 * `auxiliaryUnits`: service units the service depends on but does not run in its own process, and
 * that ovhost must not restart on every deploy. Each is installed from `unitSources`; `restartOn`
 * lists checkout paths (config, unit files) whose change is the only reason to restart it. The
 * deploy restarts an auxiliary unit before the service's own units, and a rollback never does.
 */
function normaliseAuxiliaryUnits(raw, where) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new InventoryError(`${where}.auxiliaryUnits must be a list of units`);
    const seen = new Set();
    return raw.map((a, i) => {
        const at = `${where}.auxiliaryUnits[${i}]`;
        const unit = typeof a === 'string' ? a : a && a.unit;
        if (typeof unit !== 'string' || !AUX_UNIT_RE.test(unit)) throw new InventoryError(`${at}.unit must be a .service unit`);
        if (seen.has(unit)) throw new InventoryError(`${at}.unit "${unit}" is listed twice`);
        seen.add(unit);
        const restartOn = typeof a === 'string' ? [] : (a.restartOn || []);
        if (!Array.isArray(restartOn)) throw new InventoryError(`${at}.restartOn must be a list of paths inside the checkout`);
        for (const f of restartOn) rel(f, `${at}.restartOn`);
        // applyOn: paths whose change a restart does not take (Stalwart reads its rendered configuration, so a change
        // to the template must be rendered and applied first). ovhost restarts nothing for them and says so.
        const applyOn = typeof a === 'string' ? [] : (a.applyOn || []);
        if (!Array.isArray(applyOn)) throw new InventoryError(`${at}.applyOn must be a list of paths inside the checkout`);
        for (const f of applyOn) rel(f, `${at}.applyOn`);
        const applyHint = typeof a === 'string' || a.applyHint == null ? null : String(a.applyHint).slice(0, 300);
        const pinned = typeof a === 'string' || a.pinned == null ? null : normalisePinned(a.pinned, `${at}.pinned`);
        return { unit, restartOn, applyOn, applyHint, pinned };
    });
}

const PIN_ENV_RE = /^[A-Z][A-Z0-9_]*$/;

/**
 * `pinned`: an auxiliary unit that runs from a release of its own (Live's media plane): `link` names that release
 * (never `current`), and `ovhost install <name>` writes its unit and drop-ins from the examples the release carries,
 * so no deploy installs or restarts it. `secret` is an env name made when missing; `env` lines are added when
 * missing. Pruning never removes the release the link points at (lib/release-layout.js releasesInUse).
 * `protocolFile` (optional): the file in a release that declares and exports `PROTOCOL = <n>`, the wire's version
 * between the unit and the service; validate compares the pinned release's with current's. A pinned unit takes no
 * `restartOn` or `applyOn`: no deploy restarts it.
 */
function normalisePinned(p, at) {
    if (typeof p !== 'object' || Array.isArray(p)) throw new InventoryError(`${at} must be an object`);
    if (typeof p.name !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(p.name)) throw new InventoryError(`${at}.name must be a plain lowercase name (ovhost install <name>)`);
    const dropIns = p.dropIns || {};
    if (typeof dropIns !== 'object' || Array.isArray(dropIns)) throw new InventoryError(`${at}.dropIns must map a drop-in name to a path inside the release`);
    for (const [name, src] of Object.entries(dropIns)) {
        if (!/^[A-Za-z0-9@._-]+\.service\.d\/[A-Za-z0-9._-]+\.conf$/.test(name)) throw new InventoryError(`${at}.dropIns: "${name}" is not a drop-in name`);
        rel(src, `${at}.dropIns.${name}`);
    }
    if (p.secret != null && !PIN_ENV_RE.test(p.secret)) throw new InventoryError(`${at}.secret must be an env name`);
    const env = p.env || {};
    for (const [k, v] of Object.entries(env)) {
        if (!PIN_ENV_RE.test(k) || k === p.secret || typeof v !== 'string' || /[\n\0]/.test(v)) throw new InventoryError(`${at}.env.${k} must be an env name with a one-line value`);
    }
    const protocolFile = p.protocolFile == null ? null : rel(p.protocolFile, `${at}.protocolFile`);
    return { name: p.name, link: abs(p.link, `${at}.link`), unitFile: rel(p.unitFile, `${at}.unitFile`), dropIns, secret: p.secret || null, env, protocolFile };
}

function normaliseService(id, raw, defaults) {
    if (!ID_RE.test(id)) throw new InventoryError(`service id "${id}" must match ${ID_RE}`);
    const where = `services.${id}`;
    const strategy = raw.strategy == null ? 'git-checkout' : raw.strategy;
    if (!STRATEGIES.includes(strategy)) throw new InventoryError(`${where}.strategy must be one of ${STRATEGIES.join(', ')}`);
    if (strategy !== 'release-layout' && raw.layout === 'release') throw new InventoryError(`${where}: layout "release" needs strategy "release-layout"`);
    const s = withPreset({ ...defaults, ...raw }, strategy);
    const releaseLayout = strategy === 'release-layout' || s.layout === 'release';
    let repo = abs(s.repo, `${where}.repo`);
    // A release-layout entry may name the `current` link itself as its repo (what the service runs):
    // the release root is then its parent.
    if (releaseLayout && path.basename(repo) === 'current' && !(s.release && s.release.current)) repo = path.dirname(repo);
    const release = strategy === 'release-layout' ? normaliseRelease(s.release, repo, where) : null;
    const out = {
        id,
        manifest: s.manifest || id,
        description: s.description || null,
        repo,
        // Where the running code is: the checkout, or <repo>/current for the release layout.
        codeDir: releaseLayout ? (release ? release.current : path.join(repo, 'current')) : repo,
        owner: s.owner,
        runAs: s.runAs || s.owner,
        remote: s.remote || 'origin',
        branch: s.branch || 'main',
        strategy,
        release,
        // 'git' (a checkout ovhost can move) or 'release' (releases/<id> behind a `current` symlink).
        layout: releaseLayout ? 'release' : 'git',
        managed: s.managed !== false,
        // The deploy controller (ovhost reconcile, WS-X11): auto deploys main at green CI; gated and manual wait for a person.
        deploy: (() => {
            const d = s.deploy || {};
            if (d.policy != null && !['auto', 'gated', 'manual'].includes(d.policy)) throw new InventoryError(`${where}.deploy.policy must be auto, gated or manual`);
            return { policy: d.policy || 'manual' };
        })(),
        unmanagedReason: s.unmanagedReason || null,
        skipPackages: s.skipPackages || [],
        removeUntrackedLockfiles: s.removeUntrackedLockfiles === true,
        generated: s.generated || [],
        preflight: normalisePreflight(s.preflight, where),
        installUnits: s.installUnits === true,
        enableUnits: s.enableUnits === true,
        unitsMatch: s.unitsMatch || null,
        announce: { releaseFiles: (s.announce && s.announce.releaseFiles) || null },
        units: s.units || [],
        // Units that belong to the service but that ovhost never starts, stops or restarts: e.g.
        // OpenRestream's transport workers (openre-rtmp-ingest@.service, one instance per release), which
        // drain on their own. status/validate list their instances read-only.
        workerUnits: s.workerUnits || [],
        auxiliaryUnits: normaliseAuxiliaryUnits(s.auxiliaryUnits, where),
        socketUnit: s.socketUnit || null,
        unitSources: s.unitSources || {},
        envFile: s.envFile ? abs(s.envFile, `${where}.envFile`) : null,
        env: { required: (s.env && s.env.required) || [], example: (s.env && s.env.example) || '.env.example' },
        port: s.port == null ? null : Number(s.port),
        ready: s.ready || null,
        health: s.health || null,
        packages: s.packages || ['.'],
        install: {
            command: (s.install && s.install.command) || ['npm', 'install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'],
            always: !!(s.install && s.install.always),
            restoreLockfile: !(s.install && s.install.restoreLockfile === false),
            lockfile: (s.install && s.install.lockfile) || 'package-lock.json',
            // One install at the checkout root for the whole workspace (pnpm), not one per package.
            workspace: !!(s.install && s.install.workspace),
        },
        build: s.build || [],
        noRestartPaths: s.noRestartPaths || [],
        protected: s.protected || null,
        drain: { policy: 'refuse', waitMaxSeconds: 8 * 3600, pollSeconds: 60, quietChecks: 2, ...(s.drain || {}) },
        // Each database is in the PostgreSQL cluster.
        databases: (s.databases || []).map((d, i) => {
            const at = `${where}.databases[${i}]`;
            if (!d || d.engine !== 'postgresql') throw new InventoryError(`${at}.engine must be "postgresql"; use { name, engine: "postgresql", database: "ov_<service>" }`);
            if (d.path != null) throw new InventoryError(`${at}: a postgresql database has no path (it lives in the cluster, named by "database")`);
            if (!PG_DATABASE_RE.test(d.database || '')) throw new InventoryError(`${at}.database must match ${PG_DATABASE_RE} (e.g. ov_trade)`);
            const name = d.name || String(d.database).slice(3);
            if (!FILE_NAME_RE.test(name)) throw new InventoryError(`${at}.name must be a plain name`);
            if (d.role != null && !/^[a-z_][a-z0-9_-]*$/.test(String(d.role))) throw new InventoryError(`${at}.role must be a database role name`);
            return { name, engine: 'postgresql', database: d.database, role: d.role == null ? null : String(d.role) };
        }),
        // Content-addressed object directories alongside the databases (tenant objects, Host's
        // HOST_STORAGE_DIR). Copied as one archive per directory; never opened as a database.
        objects: normaliseObjects(s.objects, where),
        backupOnChange: s.backupOnChange || [],
        nginx: s.nginx || null,
        // The public origin release notifications name (lib/announce.js); default: the manifest's publicOrigin.
        origin: s.origin == null ? null : httpsOrigin(s.origin, `${where}.origin`),
        // The pages the screenshot pass captures for this service (plan L9): its own list, or "/" when it names
        // none. Public pages only: the origins come from the inventory.
        shots: (() => {
            const sh = s.shots || {};
            const pages = sh.pages == null ? [] : sh.pages;
            if (!Array.isArray(pages)) throw new InventoryError(`${where}.shots.pages must be a list of paths`);
            for (const p of pages) {
                if (typeof p !== 'string' || !p.startsWith('/') || p.length > 200 || /\s/.test(p)) throw new InventoryError(`${where}.shots.pages must be paths such as "/" or "/pricing"`);
            }
            return { pages: pages.slice() };
        })(),
        // Lifecycle (WS-P task 1): normally the service manifest's `lifecycle` block; an inventory
        // `lifecycle` replaces it for this host (lib/lifecycle.js resolve(), checked by validate).
        lifecycle: s.lifecycle == null ? null : s.lifecycle,
        drill: null,
    };
    if (typeof out.owner !== 'string' || !/^[a-z_][a-z0-9_-]*$/.test(out.owner)) throw new InventoryError(`${where}.owner must be a user name`);
    if (!/^[a-z_][a-z0-9_-]*$/.test(out.runAs)) throw new InventoryError(`${where}.runAs must be a user name`);
    if (!Array.isArray(out.units)) throw new InventoryError(`${where}.units must be an array`);
    for (const u of out.units) {
        if (!UNIT_RE.test(u)) throw new InventoryError(`${where}.units: "${u}" is not a unit name`);
        if (u.endsWith('.socket')) throw new InventoryError(`${where}.units: "${u}" is a socket unit — declare it as socketUnit; ovhost never restarts or stops socket units`);
    }
    if (out.socketUnit && !(UNIT_RE.test(out.socketUnit) && out.socketUnit.endsWith('.socket'))) throw new InventoryError(`${where}.socketUnit must be a .socket unit`);
    if (!Array.isArray(out.workerUnits)) throw new InventoryError(`${where}.workerUnits must be an array`);
    for (const w of out.workerUnits) {
        if (typeof w !== 'string' || !WORKER_UNIT_RE.test(w)) throw new InventoryError(`${where}.workerUnits: "${w}" is not a .service unit or template`);
        for (const u of out.units) {
            if (u === w || (w.endsWith('@.service') && u.startsWith(w.slice(0, -'.service'.length)))) {
                throw new InventoryError(`${where}.units: "${u}" is a worker unit (${w}); ovhost restarts every unit in units, and never a worker unit`);
            }
        }
    }
    for (const a of out.auxiliaryUnits) {
        if (out.units.includes(a.unit)) throw new InventoryError(`${where}.auxiliaryUnits: "${a.unit}" is already in units; an auxiliary unit is not restarted with the service`);
        if (out.workerUnits.includes(a.unit)) throw new InventoryError(`${where}.auxiliaryUnits: "${a.unit}" is a worker unit; declare it once`);
        if (a.pinned) {
            if (!out.release) throw new InventoryError(`${where}.auxiliaryUnits.${a.unit}.pinned needs strategy "release-layout": it pins one of its releases`);
            if (path.dirname(a.pinned.link) !== out.repo || a.pinned.link === out.release.current) throw new InventoryError(`${where}.auxiliaryUnits.${a.unit}.pinned.link must be a link in ${out.repo} other than current`);
            if (Object.hasOwn(out.unitSources, a.unit)) throw new InventoryError(`${where}.auxiliaryUnits.${a.unit}: a pinned unit is installed by ovhost install ${a.pinned.name}, not from unitSources by every deploy`);
            // A deploy of the service would restart it (and drop everybody on it), or call it not live yet.
            for (const k of ['restartOn', 'applyOn']) if (a[k].length) throw new InventoryError(`${where}.auxiliaryUnits.${a.unit}.${k}: a pinned unit is never restarted or applied by a deploy of ${id}, so it takes no ${k} (a restart would drop everybody on it)`);
            continue;
        }
        if (!Object.hasOwn(out.unitSources, a.unit)) throw new InventoryError(`${where}.auxiliaryUnits.${a.unit}: needs a unitSources entry so the deploy can install and track it`);
    }
    for (const [unit, src] of Object.entries(out.unitSources)) {
        if (!SOURCE_UNIT_RE.test(unit) && !/^[A-Za-z0-9@._-]+\.(service|socket)\.d\/[A-Za-z0-9._-]+\.conf$/.test(unit)) throw new InventoryError(`${where}.unitSources: "${unit}" is not a unit, slice or drop-in name`);
        rel(src, `${where}.unitSources.${unit}`);
    }
    if (out.port !== null && !(Number.isInteger(out.port) && out.port > 0 && out.port < 65536)) throw new InventoryError(`${where}.port must be a TCP port`);
    if (out.ready) {
        if (typeof out.ready.url !== 'string' || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(out.ready.url)) throw new InventoryError(`${where}.ready.url must be a loopback http:// URL`);
        // release: after a restart, <ready origin>/release.json must name the release just deployed.
        // allUnits: every unit must be active, not only the one behind the ready URL.
        out.ready = { timeoutSeconds: 90, headers: {}, release: false, allUnits: false, ...out.ready };
        // service: the id the service's readiness body names (openvibe-shared/ready `service`), when it is not the inventory id.
        if (out.ready.service != null && (typeof out.ready.service !== 'string' || !/^[a-z][a-z0-9_.-]{0,63}$/.test(out.ready.service))) throw new InventoryError(`${where}.ready.service must be a service id such as "live"`);
    }
    for (const p of out.packages) if (p !== '.') rel(p.replace(/\/\*$/, ''), `${where}.packages`);
    for (const p of out.skipPackages) if (typeof p !== 'string' || !p || path.isAbsolute(p) || p.includes('..')) throw new InventoryError(`${where}.skipPackages must be package directories or prefixes such as apps/_*`);
    for (const p of out.generated) rel(p, `${where}.generated`);
    if (!FILE_NAME_RE.test(out.install.lockfile)) throw new InventoryError(`${where}.install.lockfile must be a file name`);
    if (out.unitsMatch != null && !/^[A-Za-z0-9@._-]*\*[A-Za-z0-9@._*-]*\.service$/.test(out.unitsMatch)) throw new InventoryError(`${where}.unitsMatch must be a unit-file glob such as openvibe-tools*.service`);
    if (out.announce.releaseFiles != null && !/^[A-Za-z0-9._-]+\/\*\/release\.json$/.test(out.announce.releaseFiles)) throw new InventoryError(`${where}.announce.releaseFiles must look like dist/*/release.json`);
    if (out.strategy === 'release-layout') {
        for (const src of Object.values(out.unitSources)) rel(src, `${where}.unitSources`);
        if (out.generated.length) throw new InventoryError(`${where}.generated: a release-layout service builds each release in its own directory`);
    }
    if (!Array.isArray(out.install.command) || !out.install.command.length) throw new InventoryError(`${where}.install.command must be an argv array`);
    for (const b of out.build) if (!Array.isArray(b) || !b.length) throw new InventoryError(`${where}.build entries must be argv arrays`);
    if (!DRAIN_POLICIES.includes(out.drain.policy)) throw new InventoryError(`${where}.drain.policy must be one of ${DRAIN_POLICIES.join(', ')}`);
    if (out.drain.timeoutPolicy != null && !['refuse', 'continue'].includes(out.drain.timeoutPolicy)) throw new InventoryError(`${where}.drain.timeoutPolicy must be refuse or continue`);
    if (out.protected) {
        const checkProbe = (p, at, nested) => {
            const kinds = nested ? PROBE_KINDS.filter((k) => k !== 'sum') : PROBE_KINDS;
            if (!kinds.includes(p.kind)) throw new InventoryError(`${at}.kind must be one of ${kinds.join(', ')}`);
            if (p.kind === 'http-json-count' && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(p.url || '')) throw new InventoryError(`${at}.url must be a loopback http:// URL`);
            // Extra numeric fields summed into the count (Media: an older /api/ready has no
            // chunked_recordings_in_progress, which must read as zero, not as an unanswerable probe).
            if (p.addFields != null && (p.kind !== 'http-json-count' || p.array)) throw new InventoryError(`${at}.addFields is only for an http-json-count with a numeric field`);
            if (p.addFields != null && (!Array.isArray(p.addFields) || p.addFields.some((f) => typeof f !== 'string' || !f))) throw new InventoryError(`${at}.addFields must be a list of dotted field names`);
            if (p.skipMediaPlaneStreams != null && (typeof p.skipMediaPlaneStreams !== 'boolean' || nested || p.kind !== 'http-json-count' || !p.array || !out.ready)) throw new InventoryError(`${at}.skipMediaPlaneStreams must be true or false, on an http-json-count list of streams of a service with a ready URL (its media_plane check)`);
            if (p.kind === 'postgresql-count') {
                if (!PG_DATABASE_RE.test(p.database || '')) throw new InventoryError(`${at}.database must match ${PG_DATABASE_RE} (e.g. ov_openre)`);
                if (!/^\s*select\b/i.test(p.sql || '')) throw new InventoryError(`${at}.sql must be a SELECT`);
            }
            if (p.kind === 'sum') {
                if (!Array.isArray(p.probes) || !p.probes.length) throw new InventoryError(`${at}.probes must be a non-empty array`);
                p.probes.forEach((q, i) => checkProbe(q || {}, `${at}.probes[${i}]`, true));
            }
        };
        checkProbe(out.protected, `${where}.protected`, false);
    }
    if (out.nginx) {
        const n = out.nginx;
        if (n.vhost && !FILE_NAME_RE.test(n.vhost)) throw new InventoryError(`${where}.nginx.vhost must be a file name, not a path`);
        if (n.repoVhost) rel(n.repoVhost, `${where}.nginx.repoVhost`);
        if (n.repoVhosts) rel(n.repoVhosts.replace(/\*\.conf$/, 'x.conf'), `${where}.nginx.repoVhosts`);
        if (n.skipVhosts != null && (!Array.isArray(n.skipVhosts) || n.skipVhosts.some((name) => !FILE_NAME_RE.test(name)))) throw new InventoryError(`${where}.nginx.skipVhosts must list vhost file names`);
        if (n.variant && !['http', 'sse', 'websocket'].includes(n.variant)) throw new InventoryError(`${where}.nginx.variant must be http, sse or websocket`);
        if (n.certName && !FILE_NAME_RE.test(n.certName)) throw new InventoryError(`${where}.nginx.certName must be a name`);
        // Stage B's tenant vhosts went with static hosting (OpenVibe.Space since 2026-10-12): openvibe.host is a
        // repo vhost like every other service's.
        if (n.tenants) throw new InventoryError(`${where}.nginx.tenants is retired (static hosting moved to OpenVibe.Space): declare the vhost with nginx.vhost and nginx.repoVhost`);
    }
    if (out.lifecycle !== null && (typeof out.lifecycle !== 'object' || Array.isArray(out.lifecycle))) throw new InventoryError(`${where}.lifecycle must be an object (the manifest's lifecycle block)`);
    for (const p of out.backupOnChange) rel(p, `${where}.backupOnChange`);
    if (s.drill) out.drill = normaliseDrill(s.drill, out, where);
    return out;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The `drill` block (Wave 22 restore drills): how to start a second, side-effect-free instance of
 * the service against restored copies of its databases, and what to compare with production.
 *
 *   supported   false (with a reason) when a second instance cannot run safely
 *   port        spare loopback port for the drill instance (never the service's own port)
 *   databases   { <database name>: { "url": "DATABASE_URL", "directUrl":
 *               "DATABASE_DIRECT_URL" } }. The drill restores into a scratch database
 *               and role, then points both env vars at it.
 *   env         { NAME: value } overrides that turn side effects off; values may use {tmp}, {port}
 *               in the scratch directory.
 *   dirs        directories to create (owned by the service user) inside {tmp} before the start
 *   command     argv to start the service; default: the production unit's ExecStart
 *   unit        which of the service's units to start (its ExecStart, WorkingDirectory and
 *               Environment=); required with several units unless `command` is set
 *   productionPort  the production port the compare paths are fetched from (default: the service's
 *               port); set it when `unit` is not the one listening on that port
 *   bind        [{ from: "{tmp}/…", to: "<absolute path inside the checkout>" }] bind mounts in the
 *               drill instance's own mount namespace, for paths the service opens relative to its
 *               checkout with no env override (production never sees them)
 *   requires    [{ file: "<path in the checkout>", contains: "<text>" }] the drill refuses to start
 *               unless the deployed checkout has each switch it relies on (an older release would
 *               ignore the override and run its side effects)
 *   ready       readiness path; default: the path of the service's ready URL
 *   compare     [{ path, ignore: [volatile keys], headers }] read-only GETs compared with production
 *   counts      [{ db, table }] row counts compared between production and the restored copy
 *   acceptance  [{ path, status: 200, keys: [top-level JSON keys] }] GETs the restored instance alone must
 *               answer (roadmap WS-S task 2): the acceptance subset for services whose answers differ from
 *               production by nature (queues, clocks) or that have no public read to compare
 *   outbound    true lets the instance reach non-loopback addresses (default: loopback only)
 */
function normaliseDrill(raw, svc, where) {
    const w = `${where}.drill`;
    if (!raw || typeof raw !== 'object') throw new InventoryError(`${w} must be an object`);
    if (raw.supported === false) {
        if (typeof raw.reason !== 'string' || !raw.reason.trim()) throw new InventoryError(`${w}.reason is required when supported is false`);
        return { supported: false, reason: raw.reason };
    }
    const port = Number(raw.port);
    if (!(Number.isInteger(port) && port >= 1024 && port < 65536)) throw new InventoryError(`${w}.port must be a TCP port from 1024`);
    if (port === svc.port) throw new InventoryError(`${w}.port must differ from the service's own port`);
    if (!svc.databases.length) throw new InventoryError(`${w}: a drill restores databases, and ${svc.id} declares none`);
    const dbNames = svc.databases.map((d) => d.name);
    const rawDatabases = raw.databases || {};
    if (typeof rawDatabases !== 'object' || Array.isArray(rawDatabases) || !Object.keys(rawDatabases).length) throw new InventoryError(`${w}.databases must map at least one database name to its URL env var names`);
    const databases = {};
    for (const [name, target] of Object.entries(rawDatabases)) {
        if (!dbNames.includes(name)) throw new InventoryError(`${w}.databases: "${name}" is not one of ${svc.id}'s databases (${dbNames.join(', ')})`);
        if (!target || typeof target !== 'object' || Array.isArray(target)) throw new InventoryError(`${w}.databases.${name} must be { "url": "<NAME>", "directUrl": "<NAME>" } for a postgresql database`);
        if (!ENV_NAME_RE.test(target.url || '')) throw new InventoryError(`${w}.databases.${name}.url must be an env var name`);
        if (!ENV_NAME_RE.test(target.directUrl || '')) throw new InventoryError(`${w}.databases.${name}.directUrl must be an env var name`);
        if (target.url === target.directUrl) throw new InventoryError(`${w}.databases.${name}: url and directUrl must be different env vars`);
        databases[name] = { engine: 'postgresql', url: target.url, directUrl: target.directUrl };
    }
    const env = raw.env || {};
    for (const [k, v] of Object.entries(env)) {
        if (!ENV_NAME_RE.test(k)) throw new InventoryError(`${w}.env: "${k}" is not an env var name`);
        if (typeof v !== 'string' || /[\n\r\0]/.test(v)) throw new InventoryError(`${w}.env.${k} must be a one-line string`);
        if (/\{db:[^}]+\}/.test(v)) throw new InventoryError(`${w}.env.${k}: database file placeholders are unsupported; use drill.databases URL settings`);
    }
    if (!Object.values(env).some((v) => v.includes('{port}')) && !(raw.command || []).some((a) => String(a).includes('{port}'))) throw new InventoryError(`${w}.env must point the instance at its port with {port} (e.g. "PORT": "{port}")`);
    for (const t of Object.values(databases)) {
        // The drill writes these itself; declaring one in drill.env as well would put two lines with
        // the same name in the file, and which wins is not something an operator should have to know.
        const owned = [t.url, t.directUrl];
        for (const name of owned) if (name in env) throw new InventoryError(`${w}.env.${name} is already set by drill.databases`);
    }
    const dirs = raw.dirs || [];
    for (const d of dirs) if (typeof d !== 'string' || !/^\{tmp\}\/[A-Za-z0-9._/-]+$/.test(d) || d.includes('..')) throw new InventoryError(`${w}.dirs entries must be paths under {tmp}`);
    if (raw.command != null && (!Array.isArray(raw.command) || !raw.command.length || raw.command.some((a) => typeof a !== 'string'))) throw new InventoryError(`${w}.command must be an argv array`);
    if (raw.command && !path.isAbsolute(raw.command[0])) throw new InventoryError(`${w}.command[0] must be an absolute path`);
    let unit = null;
    if (raw.unit != null) {
        if (!svc.units.includes(raw.unit)) throw new InventoryError(`${w}.unit must be one of ${svc.id}'s units (${svc.units.join(', ') || 'none'})`);
        unit = raw.unit;
    }
    let productionPort = svc.port || null;
    if (raw.productionPort != null) {
        productionPort = Number(raw.productionPort);
        if (!(Number.isInteger(productionPort) && productionPort >= 1 && productionPort < 65536)) throw new InventoryError(`${w}.productionPort must be a TCP port`);
        if (productionPort === port) throw new InventoryError(`${w}.productionPort must differ from the drill port`);
    }
    const bind = (raw.bind || []).map((b, i) => {
        const from = b && b.from;
        const to = b && b.to;
        if (typeof from !== 'string' || !/^\{tmp\}\/[A-Za-z0-9._/-]+$/.test(from) || from.includes('..')) throw new InventoryError(`${w}.bind[${i}].from must be a path under {tmp}`);
        if (typeof to !== 'string' || !path.isAbsolute(to) || to.includes('..') || !/^\/[A-Za-z0-9._/-]+$/.test(to)) throw new InventoryError(`${w}.bind[${i}].to must be a plain absolute path`);
        if (!svc.repo || !(to === svc.repo || to.startsWith(`${svc.repo}/`))) throw new InventoryError(`${w}.bind[${i}].to must be inside the checkout (${svc.repo}): a drill only redirects paths the service opens relative to it`);
        return { from, to };
    });
    const requires = (raw.requires || []).map((r, i) => {
        if (!r || typeof r.file !== 'string' || path.isAbsolute(r.file) || r.file.split('/').includes('..') || !/^[A-Za-z0-9._/-]+$/.test(r.file)) throw new InventoryError(`${w}.requires[${i}].file must be a path inside the checkout`);
        if (typeof r.contains !== 'string' || !r.contains.trim()) throw new InventoryError(`${w}.requires[${i}].contains must be the text the file must contain`);
        return { file: r.file, contains: r.contains };
    });
    let ready = raw.ready || null;
    if (!ready && svc.ready) ready = new URL(svc.ready.url).pathname;
    if (!ready || !/^\/[^/]/.test(ready)) throw new InventoryError(`${w}.ready must be a path such as /api/ready (or declare the service's ready URL)`);
    const compare = (raw.compare || []).map((c, i) => {
        const cc = typeof c === 'string' ? { path: c } : c;
        if (!cc || typeof cc.path !== 'string' || !/^\/[^/]/.test(cc.path) || /\s/.test(cc.path)) throw new InventoryError(`${w}.compare[${i}].path must be a path such as /api/items?limit=5`);
        const ignore = cc.ignore || [];
        if (!Array.isArray(ignore) || ignore.some((k) => typeof k !== 'string' || !k)) throw new InventoryError(`${w}.compare[${i}].ignore must be a list of key names`);
        return { path: cc.path, ignore, headers: cc.headers || {} };
    });
    const counts = (raw.counts || []).map((c, i) => {
        if (!c || !Object.keys(databases).includes(c.db)) throw new InventoryError(`${w}.counts[${i}].db must be a restored database`);
        if (!TABLE_RE.test(c.table || '')) throw new InventoryError(`${w}.counts[${i}].table must be a table name`);
        return { db: c.db, table: c.table };
    });
    const acceptance = (raw.acceptance || []).map((a, i) => {
        const aa = typeof a === 'string' ? { path: a } : a;
        if (!aa || typeof aa.path !== 'string' || !/^\/[^/]/.test(aa.path) || /\s/.test(aa.path)) throw new InventoryError(`${w}.acceptance[${i}].path must be a path such as /api/health`);
        const status = aa.status == null ? 200 : Number(aa.status);
        if (!Number.isInteger(status) || status < 100 || status > 599) throw new InventoryError(`${w}.acceptance[${i}].status must be an HTTP status`);
        const keys = aa.keys || [];
        if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string' || !k)) throw new InventoryError(`${w}.acceptance[${i}].keys must be a list of key names`);
        return { path: aa.path, status, keys, headers: aa.headers || {} };
    });
    if (!compare.length && !counts.length && !acceptance.length) throw new InventoryError(`${w} needs at least one compare path, row count or acceptance check`);
    const readyTimeoutSeconds = Number(raw.readyTimeoutSeconds || (svc.ready && svc.ready.timeoutSeconds) || 90);
    // A write-heavy service moves between the production read and the backup's dump (Events took
    // 18.7k rows in a day): countsTolerance lets the operator allow for that instead of flapping.
    const countsTolerance = raw.countsTolerance == null ? 0 : Number(raw.countsTolerance);
    if (!(Number.isInteger(countsTolerance) && countsTolerance >= 0)) throw new InventoryError(`${w}.countsTolerance must be a whole number of rows`);
    return {
        supported: true,
        port,
        databases,
        env,
        dirs,
        command: raw.command || null,
        unit,
        productionPort,
        bind,
        requires,
        ready,
        readyTimeoutSeconds,
        compare,
        counts,
        countsTolerance,
        acceptance,
        outbound: raw.outbound === true,
        outboundReason: raw.outboundReason || null,
        runtimeMaxSeconds: Number(raw.runtimeMaxSeconds || 1800),
    };
}

/** The public description of each machine (network.link@1 without health; lib/nodes.js validates the rest). */
function normaliseNodes(raw) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new InventoryError('nodes must be an array');
    const seen = new Set();
    return raw.map((n, i) => {
        if (!n || typeof n !== 'object' || !ID_RE.test(n.id || '')) throw new InventoryError(`nodes[${i}].id must match ${ID_RE}`);
        if (seen.has(n.id)) throw new InventoryError(`nodes[${i}].id "${n.id}" is listed twice`);
        seen.add(n.id);
        if ('address' in n || 'ip' in n) throw new InventoryError(`nodes[${i}] must not carry an address: the registry is public`);
        let u;
        try { u = new URL(String(n.beacon)); } catch { u = null; }
        if (!u || u.protocol !== 'https:') throw new InventoryError(`nodes[${i}].beacon must be an https:// URL`);
        return { ...n };
    });
}

function normalise(raw) {
    if (!raw || typeof raw !== 'object' || !raw.services || typeof raw.services !== 'object') throw new InventoryError('inventory needs a "services" object');
    const defaults = raw.defaults || {};
    const guard = { minAvailableMiB: 1536, memoryWaitSeconds: 300, memoryPollSeconds: 5, lockWaitSeconds: 1800, ...(raw.deployGuard || {}) };
    for (const [key, value] of Object.entries(guard)) {
        if (!['minAvailableMiB', 'memoryWaitSeconds', 'memoryPollSeconds', 'lockWaitSeconds'].includes(key) || !Number.isSafeInteger(value) || value <= 0) {
            throw new InventoryError(`deployGuard.${key} must be a positive integer`);
        }
    }
    const inv = {
        host: raw.host || null,
        stateDir: abs(raw.stateDir || '/var/lib/openvibe-host', 'stateDir'),
        deployGuard: guard,
        backupDir: abs(raw.backupDir || '/var/backups/openvibe', 'backupDir'),
        // Where postgres writes logical dumps before root takes the copies over (see
        // commands/backup.js). The same filesystem as backupDir, so the final move is a rename.
        backupStagingDir: abs(raw.backupStagingDir || `${path.normalize(raw.backupDir || '/var/backups/openvibe').replace(/\/+$/, '')}.staging`, 'backupStagingDir'),
        drillDir: abs(raw.drillDir || '/var/lib/openvibe-drills', 'drillDir'),
        nginx: {
            sitesAvailable: abs((raw.nginx && raw.nginx.sitesAvailable) || '/etc/nginx/sites-available', 'nginx.sitesAvailable'),
            sitesEnabled: abs((raw.nginx && raw.nginx.sitesEnabled) || '/etc/nginx/sites-enabled', 'nginx.sitesEnabled'),
            bin: (raw.nginx && raw.nginx.bin) || 'nginx',
        },
        // Release notifications (lib/announce.js): the env file with Host's service credentials.
        events: { envFile: raw.events && raw.events.envFile ? abs(raw.events.envFile, 'events.envFile') : null },
        // The release browser check as a Run job on the shared node (lib/browser-check-run.js, plan §AD.21 item 6): where Run
        // is, and the operator and project the check runs for. lib/browser-check-run.js checks the values; absent, the
        // check runs here.
        browserCheck: { run: raw.browserCheck && raw.browserCheck.run && typeof raw.browserCheck.run === 'object' ? {
            url: String(raw.browserCheck.run.url || ''), subject: String(raw.browserCheck.run.subject || ''), project: String(raw.browserCheck.run.project || ''),
            ...(raw.browserCheck.run.artifact && typeof raw.browserCheck.run.artifact === 'object' ? { artifact: { name: String(raw.browserCheck.run.artifact.name || ''), version: String(raw.browserCheck.run.artifact.version || '') } } : {}),
        } : null },
        // The DNS adapter (lib/dns.js): names never proxied by Cloudflare (non-HTTP traffic, the CNAME target).
        dns: { dnsOnly: Array.isArray(raw.dns && raw.dns.dnsOnly) ? raw.dns.dnsOnly.map(String) : require('./dns').DEFAULT_DNS_ONLY },
        // The node registry (lib/nodes.js, ADR-034 §12): this inventory's machines, reported to Network.
        nodeSource: raw.nodeSource || 'primary',
        nodes: normaliseNodes(raw.nodes),
        // The host firewall (lib/firewall.js checks it): absent, `ovhost firewall apply` refuses.
        firewall: raw.firewall && typeof raw.firewall === 'object' ? raw.firewall : null,
        services: {},
    };
    for (const [id, svc] of Object.entries(raw.services)) {
        if (id.startsWith('_')) continue;
        inv.services[id] = normaliseService(id, svc, defaults);
        inv.services[id].deployGuard = guard;
    }
    const ports = new Map(Object.values(inv.services).filter((s) => s.port).map((s) => [s.port, s.id]));
    const drillPorts = new Map();
    for (const s of Object.values(inv.services)) {
        if (!s.drill || !s.drill.supported) continue;
        if (ports.has(s.drill.port)) throw new InventoryError(`services.${s.id}.drill.port ${s.drill.port} is ${ports.get(s.drill.port)}'s port`);
        if (drillPorts.has(s.drill.port)) throw new InventoryError(`services.${s.id}.drill.port ${s.drill.port} is also ${drillPorts.get(s.drill.port)}'s drill port`);
        drillPorts.set(s.drill.port, s.id);
    }
    return inv;
}

/** Resolve and read the inventory through the executor. Root requires a root-owned, non-writable file. */
async function load(exec, { file, env = process.env } = {}) {
    const candidates = file ? [file] : env.OVHOST_INVENTORY ? [env.OVHOST_INVENTORY] : DEFAULT_PATHS;
    for (const f of candidates) {
        const st = await exec.stat(f);
        if (!st) continue;
        if (await exec.isRoot()) {
            if (st.uid !== 0) throw new InventoryError(`${f} must be owned by root when ovhost runs as root`);
            if (st.mode & 0o022) throw new InventoryError(`${f} must not be group- or world-writable when ovhost runs as root`);
        }
        const text = await exec.readFile(f, { privileged: true });
        let raw;
        try { raw = JSON.parse(text); } catch (err) { throw new InventoryError(`${f} is not valid JSON: ${err.message}`); }
        const inv = normalise(raw);
        inv.file = f;
        return inv;
    }
    throw new InventoryError(`no inventory found (looked at ${candidates.join(', ')}); copy host.example.json to /etc/openvibe/host.json`);
}

function service(inv, id) {
    const s = inv.services[id];
    if (!s) throw new InventoryError(`unknown service "${id}" (inventory has: ${Object.keys(inv.services).join(', ')})`);
    return s;
}

module.exports = { load, normalise, service, InventoryError, STRATEGIES };
