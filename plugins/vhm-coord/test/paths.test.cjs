'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tmpRoot } = require('./helpers.cjs');
const p = require('../lib/paths.cjs');

test('rechaza rutas con .. y fuera de la raiz', () => {
  const t = tmpRoot();
  try {
    assert.throws(() => p.resolveInside(t.root, '../x'), /\.\./);
    assert.throws(() => p.resolveInside(t.root, 'a/../../x'));
    assert.throws(() => p.resolveInside(t.root, path.join(t.base, 'otro.txt')), /fuera de la raiz/);
    assert.throws(() => p.resolveInside(t.root, 'a;rm'));
    assert.throws(() => p.resolveInside(t.root, '.git/config'), /\.git/);
    assert.ok(p.resolveInside(t.root, 'src/a.js').startsWith(t.root));
    assert.ok(p.resolveInside(t.root, path.join(t.root, 'src', 'b.js')).startsWith(t.root));
  } finally { t.clean(); }
});

test('rechaza symlinks', () => {
  const t = tmpRoot();
  try {
    fs.mkdirSync(path.join(t.base, 'afuera'));
    try { fs.symlinkSync(path.join(t.base, 'afuera'), path.join(t.root, 'enlace'), 'junction'); } catch { return; }
    assert.throws(() => p.resolveInside(t.root, 'enlace/x.txt'), /symlink|realpath/);
  } finally { t.clean(); }
});

test('la raiz es la del proyecto, no el cwd', () => {
  const t = tmpRoot();
  try {
    const sub = path.join(t.root, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });
    assert.equal(p.projectRoot(sub), t.root);
  } finally { t.clean(); }
});

test('rechaza home y raiz del sistema como raiz', () => {
  assert.throws(() => p.projectRoot(os.homedir()), /rechazada/);
  assert.throws(() => p.projectRoot(path.parse(process.cwd()).root), /rechazada/);
});
