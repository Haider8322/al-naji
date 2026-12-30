// Build a single-file offline version of the game (no server, real pointer lock).
const fs = require('fs'), path = require('path');
const dir = path.join(__dirname, '..', 'survival-game');
let html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
let three = fs.readFileSync(path.join(dir, 'three.module.js'), 'utf8');
const css = fs.readFileSync(path.join(dir, 'style.css'), 'utf8');

// 1) turn the trailing `export { A, B, ... };` into a THREE namespace object
const m = three.match(/\nexport \{([\s\S]*?)\};\s*$/);
if (!m) throw new Error('three export block not found');
const names = m[1].split(',').map(s => s.trim()).filter(Boolean);
three = three.slice(0, m.index) + '\nconst THREE = { ' + names.join(', ') + ' };\n';

// 2) inline the stylesheet
html = html.replace(/<link[^>]+href="style\.css"[^>]*>/i, () => '<style>\n' + css + '\n</style>');

// 3) replace importmap + module import with three.js source
const importRe = /\s*<script type="importmap">[\s\S]*?<\/script>\s*<script type="module">\s*import \* as THREE from 'three';/;
if (!importRe.test(html)) throw new Error('importmap/import block not found');
html = html.replace(importRe, () => '\n<script type="module">\n' + three + '\n');

const out = path.join(__dirname, 'al-naji-offline.html');
fs.writeFileSync(out, html);
console.log('built', out, (html.length / 1024).toFixed(0) + ' KB');
