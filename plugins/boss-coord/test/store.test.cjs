'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpRoot } = require('./helpers.cjs');
const { JsonStore, acquireLock, releaseLock } = require('../lib/store.cjs');
const v = require('../lib/validate.cjs');

const lib = path.join(__dirname, '..', 'lib', 'store.cjs');

test('lock + escritura atomica: 4 procesos x 25 incrementos no pierden actualizaciones', () => {
  const t = tmpRoot();
  try {
    const code = `const {JsonStore}=require(${JSON.stringify(lib)});const s=new JsonStore(${JSON.stringify(t.root)});for(let i=0;i<25;i++)s.update('counter',d=>{d.n=(d.n||0)+1});`;
    const procs = [0, 1, 2, 3].map(() => spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' }));
    for (const p of procs) assert.equal(p.status, 0, p.stderr);
    assert.equal(new JsonStore(t.root).read('counter').n, 100);
    const left = fs.readdirSync(path.join(t.root, '.boss-coord')).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
    assert.deepEqual(left, []);
  } finally { t.clean(); }
});

test('espera de lock: falla tras el plazo si otro lo retiene', () => {
  const t = tmpRoot();
  try {
    const s = new JsonStore(t.root, { waitMs: 300 });
    s.update('x', (d) => { d.a = 1; });
    const lp = path.join(t.root, '.boss-coord', 'x.json.lock');
    const tok = acquireLock(lp);
    const t0 = Date.now();
    assert.throws(() => s.update('x', (d) => { d.a = 2; }), /lock timeout/);
    assert.ok(Date.now() - t0 >= 250);
    releaseLock(lp, tok);
    s.update('x', (d) => { d.a = 3; });
    assert.equal(s.read('x').a, 3);
  } finally { t.clean(); }
});

test('si fn lanza, no se escribe nada', () => {
  const t = tmpRoot();
  try {
    const s = new JsonStore(t.root);
    s.update('y', (d) => { d.a = 1; });
    assert.throws(() => s.update('y', () => { throw new Error('boom'); }));
    assert.equal(s.read('y').a, 1);
  } finally { t.clean(); }
});

test('JSON corrupto se copia aparte y no se pierde', () => {
  const t = tmpRoot();
  try {
    const s = new JsonStore(t.root);
    s.update('c', (d) => { d.a = 1; });
    const f = path.join(t.root, '.boss-coord', 'c.json');
    fs.writeFileSync(f, '{roto');
    assert.deepEqual({ ...s.read('c') }, {});
    const copies = fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith('c.json.corrupt-'));
    assert.equal(copies.length, 1);
    assert.equal(fs.readFileSync(path.join(path.dirname(f), copies[0]), 'utf8'), '{roto');
  } finally { t.clean(); }
});

test('mapas sin prototipo y rechazo de __proto__/constructor/prototype', () => {
  const t = tmpRoot();
  try {
    const s = new JsonStore(t.root);
    s.update('p', (d) => { d.m = Object.create(null); d.m.k = 1; });
    assert.equal(Object.getPrototypeOf(s.read('p').m), null);
    const evil = JSON.parse('{"__proto__":{"x":1}}');
    assert.throws(() => v.assertSafeKeys(evil), /prohibida/);
    assert.throws(() => v.assertSafeKeys({ a: { constructor: 1 } }), /prohibida/);
    assert.throws(() => v.assertSafeKeys({ prototype: 1 }), /prohibida/);
    assert.throws(() => v.validId('__proto__'));
    assert.throws(() => v.validId('constructor'));
    fs.writeFileSync(path.join(t.root, '.boss-coord', 'p.json'), '{"a":{"__proto__":{"polluted":true}}}');
    s.read('p');
    assert.equal({}.polluted, undefined);
  } finally { t.clean(); }
});

test('validadores: id, texto, ruta, env', () => {
  assert.equal(v.validId('a_b-c.d:e'), 'a_b-c.d:e');
  assert.throws(() => v.validId('-no'));
  assert.throws(() => v.validId('a'.repeat(129)));
  assert.throws(() => v.validText('a\0b'));
  assert.throws(() => v.validText('x'.repeat(10001)));
  assert.throws(() => v.validPath('a/../b'));
  assert.throws(() => v.validPath('a;b'));
  assert.throws(() => v.validPath('$(x)'));
  assert.throws(() => v.validPath('x'.repeat(4097)));
  for (const k of ['LD_PRELOAD', 'NODE_OPTIONS', 'PATH', 'BASH_ENV', 'GIT_SSH_COMMAND', 'DYLD_INSERT_LIBRARIES']) assert.throws(() => v.validEnv({ [k]: 'x' }), /prohibida/);
  assert.equal(v.validEnv({ FOO: 'bar' }).FOO, 'bar');
});

test('permisos 0600/0700 (solo POSIX)', { skip: process.platform === 'win32' }, () => {
  const t = tmpRoot();
  try {
    new JsonStore(t.root).update('m', (d) => { d.a = 1; });
    assert.equal(fs.statSync(path.join(t.root, '.boss-coord', 'm.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(t.root, '.boss-coord')).mode & 0o777, 0o700);
  } finally { t.clean(); }
});
