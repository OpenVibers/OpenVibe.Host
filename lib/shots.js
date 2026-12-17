'use strict';
/**
 * `ovhost shots` (plan L9, devblog §3.3): the screenshot pass.
 *
 *   ovhost shots [--sites live,blog] [--pages /,/pricing] [--dry-run]
 *                                         (openvibe-shots.timer: every 6 hours)
 *
 * For every service the inventory names, the pages it lists (its "shots.pages" list, or "/" when it
 * names none), at two viewports — 390x844 (a phone: isMobile, hasTouch) and 1440x900 — the page is
 * captured in headless Chrome: dark theme, no animations, and the private parts masked ([data-private],
 * the inputs, and any email address on the page). Chrome runs as the unprivileged ovcheck account,
 * never as root, exactly like the browser check.
 *
 * Every PNG is stored in OpenVibe.Media, in Host's own tenant, with the service, the path, the
 * viewport, the release it was taken on and the sha256 of the bytes. The shots of a page and a
 * viewport are kept for 14 days; the same command prunes the older ones.
 *
 * Only public pages are captured: the origins come from the inventory, and a page that is not a
 * path of a public site is refused before Chrome starts.
 */
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { originOf, currentRelease } = require('./browser-watch');

/** Chrome encoding: WebP at quality 80, at exactly the viewport's pixel size. */
const FORMAT = 'webp';
const QUALITY = 80;
/** Newest shots kept per service and UTC day; the latest shot of each page and viewport is kept forever. */
const KEEP_PER_SITE_DAY = 4;

/** The two viewports of §3.3: a phone and a desktop. */
const VIEWPORTS = Object.freeze([
    { name: 'phone', width: 390, height: 844 },
    { name: 'desktop', width: 1440, height: 900 },
]);
/** How long a shot of a page and a viewport is kept. */
const RETENTION_DAYS = 14;
const RETENTION_MS = RETENTION_DAYS * 24 * 3600 * 1000;
/** One upload every 2.4 s: 25 a minute, under Media's 30 a minute for one service. */
const UPLOAD_PACE_MS = 2400;
const SCRIPT = path.join(__dirname, '..', 'scripts', 'shots-capture.js');
const SITE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const PAGE_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?#-]*$/;

/** The pages of a service: the inventory's own list, or the home page. */
function pagesOf(inv, id) {
    const entry = inv && inv.services && inv.services[id];
    const list = entry && entry.shots && Array.isArray(entry.shots.pages) ? entry.shots.pages : [];
    return list.length ? list.slice() : ['/'];
}

/** The capture plan: one target per page and viewport. */
function plan(inv, { services = null, pages = null } = {}) {
    const ids = services && services.length ? services : Object.keys((inv && inv.services) || {});
    const out = [];
    for (const id of ids) {
        if (!SITE_RE.test(id)) continue;
        const origin = originOf(inv, id, null);
        if (!origin) continue;
        let list = pages && pages.length ? pages : pagesOf(inv, id);
        list = list.filter((p) => PAGE_RE.test(String(p)));
        if (!list.length) continue;
        for (const p of list) {
            for (const v of VIEWPORTS) out.push({ service: id, origin, path: p, viewport: v.name, width: v.width, height: v.height });
        }
    }
    return out;
}

/**
 * Chrome, as the unprivileged account (Chrome never runs as root). The capture script writes the PNGs
 * into a temp directory and prints what it took; the parent hashes and uploads them.
 */
function captureWithChrome(targets, { asUser = 'ovcheck', home = '/var/lib/ovcheck', timeoutMs = 15 * 60 * 1000, spawnFn = spawn } = {}) {
    return new Promise((resolve) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-shots-'));
        const targetsFile = path.join(dir, 'targets.json');
        const outDir = path.join(dir, 'png');
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(targetsFile, JSON.stringify(targets));
        // Chrome runs as asUser, and mkdtemp made the folder root's own (0700): hand the folder to that account,
        // still 0700, so it can read the targets and write the PNGs; root reads them back, nobody else can.
        if (asUser && process.getuid && process.getuid() === 0) {
            try {
                const ids = (flag) => Number(String(execFileSync('id', [flag, asUser])).trim());
                const uid = ids('-u'), gid = ids('-g');
                for (const p of [dir, targetsFile, outDir]) fs.chownSync(p, uid, gid);
            } catch (e) {
                fs.rmSync(dir, { recursive: true, force: true });
                resolve({ shots: [], error: `cannot hand the capture folder to ${asUser}: ${e.message}` });
                return;
            }
        }
        const argv = [SCRIPT, '--targets', targetsFile, '--out', outDir, '--format', FORMAT, '--quality', String(QUALITY)];
        const child = asUser
            ? spawnFn('runuser', ['-u', asUser, '--', 'env', `HOME=${home || '/tmp'}`, process.execPath, ...argv], { stdio: ['ignore', 'pipe', 'pipe'] })
            : spawnFn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        child.stdout.on('data', (c) => { out += c; });
        child.stderr.on('data', (c) => { err += c; });
        const timer = setTimeout(() => { err += '\ntimed out'; child.kill('SIGKILL'); }, timeoutMs);
        child.on('error', (e) => { clearTimeout(timer); resolve({ shots: [], error: e.message }); });
        child.on('close', (code) => {
            clearTimeout(timer);
            let parsed = null;
            try { parsed = JSON.parse(out.split('\n').filter((l) => l.trim().startsWith('{')).pop() || 'null'); } catch { parsed = null; }
            const shots = [];
            for (const s of (parsed && parsed.shots) || []) {
                try {
                    const data = fs.readFileSync(s.file);
                    shots.push({ ...s, data, hash: crypto.createHash('sha256').update(data).digest('hex') });
                } catch { /* the file the capture wrote is not there: the shot is lost */ }
            }
            fs.rmSync(dir, { recursive: true, force: true });
            resolve({ shots, error: code === 0 || shots.length ? null : (err.split('\n').filter(Boolean).pop() || `the capture exited ${code}`) });
        });
    });
}

/** Stable site, series and UTC day of a shot. */
function shotKey(s) {
    const m = (s.metadata && typeof s.metadata === 'object') ? s.metadata : {};
    const service = m.service || '';
    const series = [service, m.path || '', m.viewport || ''].join('\u0000');
    return { service, series, at: Date.parse(m.captured_at || s.created_at || 0) };
}
/**
 * The shots to prune: older than the retention, or beyond the newest N of their site and UTC day,
 * except the latest shot of each page and viewport, which is kept forever.
 */
function expired(shots, now = Date.now(), { keepPerSiteDay = KEEP_PER_SITE_DAY } = {}) {
    const keepN = Math.max(1, Number(keepPerSiteDay) || KEEP_PER_SITE_DAY);
    const derived = shots.map((s, i) => ({ s, i, ...shotKey(s) }));
    const latest = new Map();
    for (const d of derived) {
        if (!Number.isFinite(d.at)) continue;
        const prev = latest.get(d.series);
        if (!prev || d.at > prev.at || (d.at === prev.at && d.i > prev.i)) latest.set(d.series, d);
    }
    const byDay = new Map();
    for (const d of derived) {
        if (!Number.isFinite(d.at)) continue;
        const day = new Date(d.at).toISOString().slice(0, 10);
        const key = `${d.service}\u0000${day}`;
        if (!byDay.has(key)) byDay.set(key, []);
        byDay.get(key).push(d);
    }
    const keepDay = new Set();
    for (const list of byDay.values()) {
        list.sort((a, b) => b.at - a.at || b.i - a.i);
        for (const d of list.slice(0, keepN)) keepDay.add(d.i);
    }
    return derived.filter((d) => {
        if (!Number.isFinite(d.at)) return false;
        const isLatest = latest.get(d.series) === d;
        if (isLatest) return false;
        if (now - d.at > RETENTION_MS) return true;
        return !keepDay.has(d.i);
    }).map((d) => d.s);
}

/**
 * One pass: capture, upload, prune.
 * opts: services, pages, now, capture (the capture function; tests pass a fake one), media (the Media
 * client), asUser, home, dryRun.
 */
async function shots(ctx, {
    services = null, pages = null, now = Date.now(), capture = captureWithChrome,
    media = null, asUser = 'ovcheck', home = '/var/lib/ovcheck', dryRun = false, log = () => {},
    paceMs = UPLOAD_PACE_MS, retryMs = 60000, keepPerSiteDay = KEEP_PER_SITE_DAY, wait = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
    const { exec, inv } = ctx;
    const targets = plan(inv, { services, pages });
    if (!targets.length) return { captured: 0, uploaded: 0, pruned: 0, targets: [], reason: 'no service to capture' };

    // The release each service is on: the key of the shot (the same key the browser check uses).
    const releases = {};
    for (const t of targets) if (releases[t.service] === undefined) {
        const r = await currentRelease(exec, t.origin);
        releases[t.service] = r || 'unknown';
    }

    const captured = await capture(targets, { asUser, home });
    const taken = (captured.shots || []).map((s) => ({
        ...s,
        release: releases[s.service] || 'unknown',
        captured_at: new Date(now).toISOString(),
    }));

    const uploaded = [];
    if (!dryRun && media) {
        let sent = 0;
        for (const s of taken) {
            if (!s.data) continue;
            const metadata = {
                service: s.service, path: s.path, viewport: s.viewport,
                width: s.width, height: s.height, release: s.release,
                hash: s.hash, captured_at: s.captured_at, source: 'ovhost shots', format: FORMAT, quality: QUALITY,
            };
            // Paced under Media's limit for one service's uploads (30 a minute): a pass is about 120 shots, and sent
            // at once 92 of them were refused on 2026-11-15. One refused for the rate is tried again after a minute.
            if (sent++) await wait(paceMs);
            let r = null;
            for (let attempt = 0; attempt < 2 && !r; attempt++) {
                try {
                    r = await media.uploadPng({ data: s.data, mime: 'image/webp', metadata });
                } catch (err) {
                    if (attempt === 0 && / 429\b/.test(String(err && err.message))) { await wait(retryMs); continue; }
                    log(`the shot of ${s.service}${s.path} at ${s.viewport} was not stored: ${err.message}`);
                    break;
                }
            }
            if (r) uploaded.push({ ...s, id: r.id });
        }
    }

    let pruned = [];
    if (!dryRun && media) {
        try {
            const all = await media.listAll({ kind: 'screenshot' });
            for (const o of expired(all, now, { keepPerSiteDay })) {
                try { await media.remove(o.id); pruned.push(o.id); } catch { /* the object stays */ }
            }
        } catch (err) {
            log(`the shots were not pruned: ${err.message}`);
        }
    }

    return {
        captured: taken.length,
        uploaded: uploaded.length,
        pruned: pruned.length,
        releases,
        shots: uploaded.map((s) => ({ service: s.service, path: s.path, viewport: s.viewport, release: s.release, id: s.id, hash: s.hash })),
        error: captured.error || null,
    };
}

/** The Media client of this host, from the credentials in the env file (the secret never leaves it). */
async function mediaFor(ctx, { env = {} } = {}) {
    const { loadCredentials, createMedia } = require('./media');
    const creds = await loadCredentials(ctx.exec, ctx.inv, { env });
    if (creds.error) return { media: null, error: creds.error };
    return {
        media: createMedia({ clientId: creds.clientId, secret: creds.secret, networkUrl: creds.networkUrl, mediaUrl: creds.mediaUrl }),
        error: null,
    };
}

module.exports = { shots, plan, pagesOf, expired, captureWithChrome, mediaFor, VIEWPORTS, RETENTION_DAYS, RETENTION_MS, SCRIPT, FORMAT, QUALITY, KEEP_PER_SITE_DAY };
