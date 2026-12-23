#!/usr/bin/env node
'use strict';
/**
 * One-off: re-encode Host's existing PNG screenshots in Media to WebP (quality 80, same dimensions).
 * Defaults to a dry run (downloads and encodes in memory, reports bytes freed, writes nothing).
 * Pass --apply to upload the WebP objects and remove the PNGs, and --env-file <host.env> to name the
 * credentials. Uploads are paced under Media's 30-a-minute limit (--pace-ms overrides the 2400 ms gap);
 * a 429 is retried after a minute, and a rerun resumes any PNG whose WebP was uploaded before an
 * interruption without uploading a duplicate.
 * Usage: node scripts/shots-reencode-webp.js [--dry-run] [--apply] [--limit N] [--pace-ms N] [--env-file F]
 */
const { execFileSync } = require('child_process');
const { loadCredentials, createMedia } = require('../lib/media');
const { reencode } = require('../lib/shots-reencode');

function arg(name) {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : null;
}
(async () => {
    const apply = process.argv.includes('--apply');
    const envFile = arg('env-file');
    const limit = Number(arg('limit')) || 0;
    const rawPace = arg('pace-ms');
    const paceMs = rawPace == null ? undefined : Number(rawPace);
    if (paceMs !== undefined && (!Number.isFinite(paceMs) || paceMs < 0)) {
        console.error('shots-reencode-webp: --pace-ms must be a nonnegative number');
        process.exit(2);
    }
    const inv = envFile ? { shots: { envFile } } : {};
    const exec = { readFile: async (f, { privileged } = {}) => (privileged ? execFileSync('sudo', ['-n', 'cat', f]).toString() : require('fs').promises.readFile(f, 'utf8')) };
    const creds = await loadCredentials(exec, inv, { env: process.env });
    if (creds.error) { console.error(`shots-reencode-webp: ${creds.error}`); process.exit(1); }
    const media = createMedia({ clientId: creds.clientId, secret: creds.secret, networkUrl: creds.networkUrl, mediaUrl: creds.mediaUrl });
    const r = await reencode({ media, dryRun: !apply, limit, ...(paceMs === undefined ? {} : { paceMs }), log: (m) => console.log(m) });
    console.log(JSON.stringify({ ...r, mb_freed: Number((r.freed / (1024 * 1024)).toFixed(2)) }, null, 2));
    process.exit(r.failed ? 1 : 0);
})().catch((err) => { console.error(`shots-reencode-webp: ${err.message}`); process.exit(2); });
