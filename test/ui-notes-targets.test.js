'use strict';
const assert=require('assert'), fs=require('fs'), path=require('path');
const css=fs.readFileSync(path.join(__dirname,'..','public','css','catalog.css'),'utf8');
const layout=fs.readFileSync(path.join(__dirname,'..','server','render','layout.js'),'utf8');
assert.ok(css.includes('.hc-filters input, .hc-filters select { width: 100%; box-sizing: border-box; min-height: 2.75rem;'), 'filters reach 44px');
assert.ok(layout.includes("label: 'Hosting console'"), 'the guest console link names its task');
console.log('ui-notes-targets: Host filters and console label pass');
