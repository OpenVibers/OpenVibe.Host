'use strict';
/**
 * One operation per service at a time: <stateDir>/locks/<service>.lock holds its owner's record (pid, time, a token of its own).
 *
 * A record whose pid is gone is stale and is taken over, but only by the one process that claims that very record first:
 * <lock>.claim-<hash of the record> is created exclusively, the lock is read again and removed only while it still holds
 * that record, and the claimer then creates its own. Two that find the same stale record: one takes it, the other is told
 * the lock is held. A claim left by a claimer that died is itself a stale lock and is taken over the same way.
 * Release removes the lock only while it still holds this owner's record, so a late release never removes another's.
 */
const crypto = require('crypto');
const path = require('path');

class LockedError extends Error {}

const ROUNDS = 4;      // a lock that keeps changing under it (taken, let go, taken) is reported as held after this many looks
const CLAIM_DEPTH = 3; // claims of claims: each level needs a claimer that died inside the few calls a takeover takes

function parse(text) { try { const r = JSON.parse(text); return r && typeof r === 'object' ? r : null; } catch { return null; } }

/** Removes `file` only while it holds `body`. A record that is another's (or gone) is left as it is. */
async function letGo(exec, file, body) {
    if ((await exec.readFile(file)) !== body) return false;
    await exec.removeFile(file);
    return true;
}

// { took, recovered } or { holder, claimed }: who holds it (claimed: a process that is taking the same stale record over).
// A read that fails throws: an unreadable lock is never read as a free one.
async function take(exec, file, body, depth) {
    let holder = null;
    for (let round = 0; round < ROUNDS; round++) {
        if (await exec.createExclusive(file, body)) return { took: true, recovered: false };
        const seen = await exec.readFile(file);
        if (seen == null) continue;                    // let go between the two calls: try again
        holder = parse(seen);
        if (holder && holder.pid && await exec.pidAlive(holder.pid)) return { holder };
        if (depth >= CLAIM_DEPTH) return { holder, claimed: true };
        const claim = `${file}.claim-${crypto.createHash('sha256').update(seen).digest('hex').slice(0, 16)}`;
        const c = await take(exec, claim, body, depth + 1);
        if (!c.took) return { holder: c.holder, claimed: true };
        try {
            if ((await exec.readFile(file)) !== seen) continue;   // changed since it was read: look again
            await exec.removeFile(file);
            if (await exec.createExclusive(file, body)) return { took: true, recovered: true };
        } finally {
            // A claim left behind names a record that is gone and never comes back (its token is its own): it holds nothing.
            await letGo(exec, claim, body).catch(() => {});
        }
    }
    return { holder, claimed: true };
}

async function acquire(exec, inv, serviceId, pid = process.pid) {
    const file = path.join(inv.stateDir, 'locks', `${serviceId}.lock`);
    const body = JSON.stringify({ pid, at: new Date(exec.now()).toISOString(), token: crypto.randomBytes(8).toString('hex') });
    const r = await take(exec, file, body, 0);
    if (r.took) return { file, release: () => letGo(exec, file, body), ...(r.recovered ? { recoveredStale: true } : {}) };
    if (!r.claimed && r.holder) throw new LockedError(`another ovhost operation on ${serviceId} is running (pid ${r.holder.pid}, since ${r.holder.at}); lock: ${file}`);
    throw new LockedError(`another ovhost operation on ${serviceId} is taking over the stale lock ${file}${r.holder && r.holder.pid ? ` (pid ${r.holder.pid})` : ''}`);
}

module.exports = { acquire, LockedError };
