'use strict';
// Size budgets for openvibe.host's home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the
// server as it runs (a fresh database), measured without a browser. Budgets sit a little above the
// 2026-09-29 measurement; raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// 2026-11-08: openvibe-shared v4.152.0; CI measured JS 356.6 KB raw / 85.0 KB brotli.
// 2026-11-08: openvibe-shared v4.150.0; CI measured JS 353.9 KB raw / 84.4 KB brotli.
// 2026-11-08: openvibe-shared v4.149.0; CI measured JS 352.9 KB raw / 84.2 KB brotli.
const BUDGETS = {
    htmlRawKB: 54, // 54 openvibe-shared v4.531.0 (2026-12-26: measured 53.8, raised by pin-bump from 52.5); 52.5 openvibe-shared v4.492.0 (2026-12-23: measured 52.3, raised by pin-bump from 51.5); 51.5 openvibe-shared v4.479.0 (2026-12-21: measured 51.1, raised by pin-bump from 48.5); 48.5 openvibe-shared v4.422.0 (2026-12-13: measured 48.2, raised by pin-bump from 45.5); 45.5 openvibe-shared v4.405.0 (2026-12-11: measured 45.1, raised by pin-bump from 44.5); 44.5 openvibe-shared v4.391.0 (2026-12-10: measured 44.1, raised by pin-bump from 44); 44 openvibe-shared v4.345.0 (2026-11-28: measured 43.7); 43.5 openvibe-shared v4.336.0 (2026-11-21: measured 43.3, raised by pin-bump from 43); 43 openvibe-shared v4.285.0 (2026-11-16: measured 42.6, raised by pin-bump from 42); 42 openvibe-shared v4.249.0 (2026-11-14: measured 41.9, raised by pin-bump from 41.5); 41.5 openvibe-shared v4.248.0 (2026-11-14: measured 41.2, raised by pin-bump from 40); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 32.7 openvibe-shared 4.22.0: the navbar's magnifier search button and More dropdown (search.js and loading.js load only when used); 28.8 on 2026-10-22 (fresh database: the curated front page's counts, sizes, value, providers and questions); 23.8 before; 15.9 before the showcase front page, 2026-10-07
    htmlBrotliKB: 11.5, // 11.5 openvibe-shared v4.531.0 (2026-12-26: measured 11.2, raised by pin-bump from 11); 11 openvibe-shared v4.479.0 (2026-12-21: measured 10.8, raised by pin-bump from 10.5); 10.5 openvibe-shared v4.422.0 (2026-12-13: measured 10.3, raised by pin-bump from 10); 10 openvibe-shared v4.342.0 (2026-11-28: measured 9.6, raised by pin-bump from 9.5); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 8.5 with openvibe-shared 4.92.0: the page starts its footer (2026-11-01); 2026-11-01: WebSite + Organization JSON-LD; 8.1 with openvibe-shared 4.59.0: the Pair mark beside the name, set in the brand face (2026-10-31); 7.1 on 2026-10-22; 6.3 (4.3 before the showcase)
    jsFiles: 7, // 7 openvibe-shared v4.583.0 (2026-12-30: measured 7, raised by pin-bump from 6); 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 5); 5 (openvibe-shared 2.10's shell adds web-runtime.js)
    jsRawKB: 394.5, // 394.5: measured 394.1 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 376.4: measured 376.3 KB raw with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 375.1: measured 367.1 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsBrotliKB: 94, // 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 89.8: measured 89.7 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 89.5: measured 87.5 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 6, // 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 4); 4 openvibe-shared v4.547.0 (2026-12-27: measured 4, raised by pin-bump from 3); 3 (host.css, openvibe-shared showcase.css, catalog.css: the front page is the hosting catalog since Host#69)
    cssRawKB: 123, // 123 openvibe-shared v4.611.0 (2027-01-02: measured 122.6, raised by pin-bump from 122.5); 122.5 openvibe-shared v4.600.0 (2027-01-01: measured 122.2, raised by pin-bump from 121.5); 121.5 openvibe-shared v4.583.0 (2026-12-30: measured 121.3, raised by pin-bump from 121); 121 openvibe-shared v4.576.0 (2026-12-29: measured 121, raised by pin-bump from 112); 112 openvibe-shared v4.559.0 (2026-12-28: measured 111.6, raised by pin-bump from 110.5); 110.5 openvibe-shared v4.556.0 (2026-12-28: measured 110.1, raised by pin-bump from 110); 110 openvibe-shared v4.554.0 (2026-12-27: measured 110, raised by pin-bump from 109.5); 109.5 openvibe-shared v4.549.0 (2026-12-27: measured 109.5, raised by pin-bump from 109); 109 openvibe-shared v4.547.0 (2026-12-27: measured 108.6, raised by pin-bump from 82); 82 openvibe-shared v4.515.0 (2026-12-24: measured 81.7, raised by pin-bump from 81); 81 the catalog table fits or scrolls (2026-12-09: about 80.6 with this, UI note #420); 80.5 the catalog actions 44 px on touch (2026-12-09: measured 80.2, UI notes #415 #416); 80 the hourly machines section (Host #517, 2026-12-05: measured 79.7); 79.5 openvibe-shared v4.345.0 (2026-11-28: measured 79.2); 79 rule-201 page top (Host #426, 2026-11-18: measured 78.8, raised from 78.5); 78.5 openvibe-shared v4.291.0 (2026-11-17: measured 78.3, raised by pin-bump from 71); 71 openvibe-shared v4.256.0 (2026-11-14: measured 70.6, raised by pin-bump from 69.5); 69.5 openvibe-shared v4.248.0 (2026-11-14: measured 69.5, raised by pin-bump from 67.5); 67.5 openvibe-shared v4.229.0 (2026-11-12: measured 67.1, raised by pin-bump from 63.1); 63.1: measured 58.1 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 23, // 23 openvibe-shared v4.600.0 (2027-01-01: measured 22.6, raised by pin-bump from 22.5); 22.5 openvibe-shared v4.576.0 (2026-12-29: measured 22.4, raised by pin-bump from 20.5); 20.5 openvibe-shared v4.559.0 (2026-12-28: measured 20.2, raised by pin-bump from 20); 20 openvibe-shared v4.547.0 (2026-12-27: measured 19.7, raised by pin-bump from 15); 15 the catalog table fits or scrolls (2026-12-09: measured 14.6, UI note #420); 14.5 14.5 rule-201 page top (Host #426, 2026-11-18: measured 14.1, raised from 14); 14 openvibe-shared v4.291.0 (2026-11-17: measured 14, raised by pin-bump from 12.9); 12.9: measured 11.7 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    externalFiles: 1,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-host-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            BASE_URL: 'https://openvibe.host', HOST_SITES_DOMAIN: 'openvibe.host', COOKIE_SECURE: 'false',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '', HOST_PGLITE_DIR: pgliteDir,
            HOST_STORAGE_DIR: path.join(dir, 'objects'), HOST_WORKER: 'off', HOST_MIN_FREE_BYTES: '0',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 150 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (HOST_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
