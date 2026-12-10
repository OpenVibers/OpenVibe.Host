'use strict';
// The catalog table fits a 1280 window and scrolls sideways where it cannot, never clipped (12-09, UI note #420: 1209 px of
// table in a 1150 px box with overflow hidden; a focused provider stayed cut at the left).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'catalog.css'), 'utf8');
assert.match(css, /\.hc-table-wrap \{[^}]*overflow-x: auto; overflow-y: hidden;/, 'a sideways scroller, never a clip');
assert.match(css, /\.hc-table th, \.hc-table td \{ padding: \.65rem \.75rem;/, 'cells tight enough to fit 1280');
console.log('catalog-table-fits: the catalog table fits or scrolls: passed');
