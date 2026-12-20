'use strict';
/**
 * One-off re-encode of Host's existing PNG screenshots to WebP at quality 80 through Media's Object API.
 * The dimensions are unchanged (cwebp keeps the image size). Dry run downloads and encodes each PNG to
 * report the bytes that would be freed and writes nothing; apply uploads the WebP, then removes the PNG.
 *
 * A production backfill is paced under Media's 30-a-minute upload limit and retries a 429 once after a
 * minute. A WebP that is not smaller than its PNG is skipped (the PNG stays). If an earlier apply
 * uploaded a WebP and stopped before removing the PNG, the next run finds that WebP by its capture
 * identity and removes the PNG without uploading a duplicate.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const UPLOAD_PACE_MS = 2400;
const RETRY_MS = 60000;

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
const isWebp = (bytes) => Buffer.isBuffer(bytes) && bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
const metaOf = (o) => {
    if (o.metadata && typeof o.metadata === 'object') return { ...o.metadata };
    try { return JSON.parse(o.metadata || '{}'); } catch { return {}; }
};
const sizeOf = (o, data) => (Buffer.isBuffer(data) && data.length > 0 ? data.length : Number(o.size_bytes || o.size || 0));

/** The capture identity shared by an old PNG and the WebP made from it (so a resumed run can find an orphan). */
function captureKey(o) {
    const m = metaOf(o);
    if (!m.service || !m.path || !m.viewport || !m.captured_at) return null;
    const at = Date.parse(m.captured_at);
    if (!Number.isFinite(at)) return null;
    return [m.service, m.path, m.viewport, new Date(at).toISOString(), m.release || ''].join('\u0000');
}

async function reencode({
    media, dryRun = true, encode = encodeWebp, log = () => {}, limit = 0,
    paceMs = UPLOAD_PACE_MS, retryMs = RETRY_MS,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
    if (!media) throw new Error('a Media client is needed');
    const listed = await media.listAll({ kind: 'screenshot' });
    const objects = listed.filter(isPng);
    const existingWebp = new Map();
    for (const o of listed) {
        if (!o || isPng(o)) continue;
        const m = metaOf(o);
        const mime = String(o.mime_type || o.content_type || m.mime || m.content_type || '').toLowerCase();
        if (!/webp/.test(mime) && m.format !== 'webp') continue;
        const key = captureKey(o);
        if (key && !existingWebp.has(key)) existingWebp.set(key, o.id);
    }
    const work = limit > 0 ? objects.slice(0, limit) : objects;
    const out = {
        dryRun: !!dryRun, total: work.length, converted: 0, failed: 0, skipped: 0, reused: 0,
        before: 0, after: 0, freed: 0, errors: [],
    };
    let uploads = 0;
    for (const o of work) {
        try {
            const key = captureKey(o);
            const orphan = key ? existingWebp.get(key) : null;
            if (orphan) {
                out.reused++;
                if (!dryRun) {
                    await media.remove(o.id);
                    out.converted++;
                    log(`removed ${o.id}: WebP ${orphan} was already stored`);
                } else {
                    log(`would remove ${o.id}: WebP ${orphan} is already stored`);
                }
                continue;
            }
            const png = await media.download(o.id);
            const webp = await encode(png, { quality: 80 });
            if (!isWebp(webp)) throw new Error('cwebp did not return a WebP image');
            const before = sizeOf(o, png), after = webp.length;
            if (after >= before) {
                out.skipped++;
                log(`${o.id} skipped: WebP ${after} bytes is not smaller than PNG ${before} bytes`);
                continue;
            }
            if (!dryRun) {
                const metadata = {
                    ...metaOf(o), format: 'webp', quality: 80,
                    hash: crypto.createHash('sha256').update(webp).digest('hex'),
                    source_object_id: o.id, source_hash: crypto.createHash('sha256').update(png).digest('hex'),
                };
                let uploaded = null;
                for (let attempt = 0; attempt < 2 && !uploaded; attempt++) {
                    if (attempt > 0) await wait(retryMs);
                    if (uploads++ > 0) await wait(paceMs);
                    try { uploaded = await media.uploadPng({ data: webp, mime: 'image/webp', metadata }); }
                    catch (err) {
                        if (attempt === 0 && / 429\b/.test(String(err && err.message))) continue;
                        throw err;
                    }
                }
                if (!uploaded || !uploaded.id) throw new Error('Media did not return the uploaded WebP id');
                await media.remove(o.id);
            }
            out.before += before; out.after += after; out.freed += before - after;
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

module.exports = { reencode, encodeWebp, isPng, isWebp, captureKey, UPLOAD_PACE_MS, RETRY_MS };
