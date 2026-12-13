'use strict';

/**
 * Comments on Host's catalog are OpenVibe.Community threads. Reads and thread visibility go through openvibe-sdk/community
 * (12-13, plan 10r(b): every site's comment threads through the one shared client); thread ids stay in Host's store
 * through openvibe-publishing/discussion.
 */
const { serviceAuth } = require('openvibe-contracts');
const { createClient } = require('openvibe-sdk/core');
const { createCommunityClient } = require('openvibe-sdk/community');
const { createDiscussionClient } = require('openvibe-publishing/discussion');

function createCommunity({ store, config, fetchImpl = globalThis.fetch, log = console }) {
    const base = config.community.internalUrl;
    const enabled = Boolean(base && config.oauth.clientSecret);
    const tokens = (scope) => serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret, audience: 'openvibe.community', scope, fetchImpl,
    });
    const writeTokens = enabled ? tokens('community.comment.write') : null;
    const modTokens = enabled ? tokens('community.comment.moderate') : null;
    const client = enabled ? createDiscussionClient({ communityUrl: base, tokenClient: writeTokens, fetchImpl }) : null;
    const key = (type, id) => `${type}:${id}`;

    // The SDK's Community client: anonymous for public reads, the moderate token to hide or show a thread.
    const sdk = (token) => createCommunityClient(createClient({
        baseUrls: { community: base }, autoDiscover: false, retries: 0, timeoutMs: 4000, fetch: fetchImpl,
        getToken: token ? async () => String((await token.authHeaders()).Authorization || '').replace(/^Bearer\s+/i, '') || null : async () => null,
        ...(token && token.invalidate ? { invalidateToken: () => token.invalidate() } : {}),
    }));
    const anon = enabled ? sdk(null) : null;
    const moderator = modTokens ? sdk(modTokens) : null;
    async function call(fn) {
        try { return await fn(); }
        catch (e) { const err = new Error((e && (e.detail || e.message)) || 'Community did not answer'); err.status = Number(e && e.status) || 503; throw err; }
    }

    return {
        enabled,
        publicUrl: config.community.publicUrl,
        async threadFor(type, entity, label, ctx) {
            if (!enabled) return null;
            const entityId = key(type, entity.id);
            const known = await store.discussion.get(entityId);
            if (known) return known.threadId;
            const ref = { service: 'host', type, id: entity.id, label: String(label).slice(0, 200) };
            const out = await store.discussion.threadFor(entityId, ref, { client, traceparent: ctx && ctx.traceparent, requestId: ctx && ctx.requestId });
            return out.threadId;
        },
        async readThread(threadId, ctx) {
            if (!anon) { const e = new Error('comments are not configured'); e.status = 503; throw e; }
            return await call(() => anon.comments.get(threadId));
        },
        async setThreadVisibility(type, id, visibility) {
            if (!enabled) return false;
            const known = await store.discussion.get(key(type, id));
            if (!known) return false;
            try {
                await call(() => moderator.comments.visibility(known.threadId, visibility));
                return true;
            } catch (err) {
                log.warn(`[Host] could not set ${type} ${id} discussion ${visibility}: ${err.message}`);
                return false;
            }
        },
    };
}

module.exports = { createCommunity };
