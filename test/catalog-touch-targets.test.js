'use strict';
// The catalog's actions are a finger's target on a touch screen (12-09, UI notes #415 #416, Codex's 360 px walk:
// Compare measured 97 x 40, Reset 37 x 22 and Visit provider 129 x 38 px).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'catalog.css'), 'utf8');
const block = (css.match(/@media \(pointer: coarse\) \{[\s\S]*?\n\}/g) || []).find((b) => b.includes('.hc-reset'));
assert.ok(block, 'a touch-screen rule for the catalog actions');
assert.match(block, /\.hc-filter-actions button, \.hc-visit \.button \{ min-height: 44px; box-sizing: border-box; \}/, 'Compare and Visit provider');
assert.match(block, /\.hc-reset \{[^}]*min-height: 44px; min-width: 44px;/, 'Reset, tall and wide enough');
console.log('catalog-touch-targets: Compare, Reset and Visit provider are 44 px on a touch screen: passed');
