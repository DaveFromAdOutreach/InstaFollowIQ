#!/usr/bin/env node
// Zips extension/ into dist/instafollowiq-<version>.zip for the Chrome Web Store.
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const extDir = path.join(root, 'extension');
const { version } = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
const distDir = path.join(root, 'dist');
const out = path.join(distDir, `instafollowiq-${version}.zip`);

fs.mkdirSync(distDir, { recursive: true });
fs.rmSync(out, { force: true });
execFileSync('zip', ['-r', '-X', out, '.', '-x', '.*'], { cwd: extDir, stdio: 'inherit' });
console.log(`\nCreated ${path.relative(root, out)}`);
