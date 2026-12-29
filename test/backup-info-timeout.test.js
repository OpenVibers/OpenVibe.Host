'use strict';
// 12-28: a night whose backups were all made was marked failed, because the look at the list of them, the far repository
// included, had five minutes and took longer. The look gets a quarter of an hour.
const assert = require('node:assert/strict');
const { verifyPgBackRest } = require('../lib/dbengine');
(async () => {
    const now = new Date('2026-12-29T03:00:00Z'), asked = [];
    const run = async (cmd, args, o) => {
        asked.push([cmd, o.timeoutMs]);
        return { code: 0, stderr: '', stdout: JSON.stringify([{ name: 'openvibe', status: { code: 0 }, backup: [{ type: 'diff', timestamp: { stop: now / 1000 - 3600 } }] }]) };
    };
    assert.equal((await verifyPgBackRest({ run }, { now })).type, 'diff');
    assert.deepEqual(asked, [['pgbackrest', 900000]]);
    console.log('backup info timeout: ok');
})();
