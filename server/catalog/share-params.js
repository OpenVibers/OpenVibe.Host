'use strict';
/**
 * Query keys that are never filters (12-13, Codex's Bright sweep, UI note #926: /catalog/offers?ov-try=bright answered
 * "That filter did not work: Invalid filter: ov-try"). OpenVibe's own page parameters (ov-try, the theme preview; ov-qa-*,
 * the QA width) and the tags a shared link picks up on the way (utm_*, fbclid, gclid, ref) say nothing about what to list:
 * the catalog's strict filter checks pass over them, and still refuse any other unknown key.
 */
const PASS = /^(?:ov-[a-z0-9-]+|utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|ref)$/i;
function passThrough(key) { return PASS.test(String(key || '')); }
module.exports = { passThrough };
