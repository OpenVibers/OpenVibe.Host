'use strict';
/**
 * One-off re-encode of Host's existing PNG screenshots to WebP at quality 80 through Media's Object API.
 * The dimensions are unchanged (cwebp keeps the image size). Dry run downloads and encodes each PNG to
 * report the bytes that would be freed and writes nothing; apply uploads the WebP, then removes the PNG.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

function encodeWebp(png, { quality = 80, exec = execFileSync } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-shot-webp-'));
    const input = path.join(dir, 'in.png');
    const output = path.join(dir, 'out.webp');
    try {
        fs.writeFileSync(input, png);
        exec('cwebp', ['-quiet', '-q', String(quality), '-o', output, input], { stdio: ['ignore', 'ignore', 'pipe'] });
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const isPng = (o) => /png/i.test(String(o.mime_type || o.content_type || (o.metadata && o.metadata.mime) || '')) || /image\/png/i.test(String(o.metadata && o.metadata.content_type || ''));
const sizeOf = (o, data) => Number(o.size_bytes || o.size || (data && data.length) || 0);
const metaOf = (o) => {
    if (o.metadata && typeof o.metadata === 'object') return { ...o.metadata };
    try { return JSON.parse(o.metadata || '{}'); } catch { return {}; }
};

async function reencode({ media, dryRun = true, encode = encodeWebp, log = () => {}, limit = 0 } = {}) {
    if (!media) throw new Error('a Media client is needed');
    let objects = await media.listAll({ kind: 'screenshot' });
    objects = objects.filter(isPng);
    if (limit > 0) objects = objects.slice(0, limit);
    const out = { dryRun: !!dryRun, total: objects.length, converted: 0, failed: 0, before: 0, after: 0, freed: 0, errors: [] };
    for (const o of objects) {
        try {
            const png = await media.download(o.id);
            const webp = await encode(png, { quality: 80 });
            const before = sizeOf(o, png), after = webp.length;
            out.before += before; out.after += after; out.freed += Math.max(0, before - after);
            if (!dryRun) {
                const metadata = { ...metaOf(o), format: 'webp', quality: 80, hash: crypto.createHash('sha256').update(webp).digest('hex') };
                await media.uploadPng({ data: webp, mime: 'image/webp', metadata });
                await media.remove(o.id);
            }
            out.converted++;
            log(`${dryRun ? 'would re-encode' : 're-encoded'} ${o.id}: ${before} -> ${after} bytes`);
        } catch (err) {
            out.failed++;
            out.errors.push({ id: o.id, error: err.message });
            log(`${o.id} failed: ${err.message}`);
        }
    }
    return out;
}

module.exports = { reencode, encodeWebp, isPng };
