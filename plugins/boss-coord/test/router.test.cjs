'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpRoot } = require('./helpers.cjs');
const r = require('../lib/router.cjs');
const { JsonStore } = require('../lib/store.cjs');
const { Coord } = require('../lib/coord.cjs');

test('enrutado por keywords (tabla fija)', () => {
  assert.equal(r.routeAgent('escribe tests unitarios y mejora la cobertura').type, 'tester');
  assert.equal(r.routeAgent('review this pull request diff').type, 'reviewer');
  assert.equal(r.routeAgent('investiga como funciona el modulo de pagos').type, 'researcher');
  assert.equal(r.routeAgent('optimiza el rendimiento, la consulta es lenta').type, 'optimizer');
  assert.equal(r.routeAgent('hola').type, null);
});

test('aprendizaje: >=2 resultados, calidad >=0.65, share >=0.6', () => {
  const m = (rows) => r.learnedFrom({ cupon: rows });
  assert.deepEqual({ ...m([{ type: 'coder', q: 0.9 }]) }, {}, '1 resultado no basta');
  assert.equal(m([{ type: 'coder', q: 0.9 }, { type: 'coder', q: 0.8 }]).cupon, 'coder');
  assert.deepEqual({ ...m([{ type: 'coder', q: 0.9 }, { type: 'coder', q: 0.4 }]) }, {}, 'calidad baja no cuenta');
  assert.deepEqual({ ...m([{ type: 'coder', q: 0.9 }, { type: 'tester', q: 0.9 }]) }, {}, 'share 0.5 < 0.6');
  assert.equal(m([{ type: 'coder', q: 0.9 }, { type: 'coder', q: 0.9 }, { type: 'tester', q: 0.9 }]).cupon, 'coder');
});

test('el aprendizaje cambia la ruta tras task_complete con calidad', () => {
  const t = tmpRoot();
  try {
    const c = new Coord(t.root);
    const store = new JsonStore(t.root);
    assert.equal(r.routeAgent('ajusta cupones', r.learnedMap(store)).type, null);
    for (let i = 0; i < 2; i++) {
      const task = c.taskCreate({ description: 'ajusta cupones del carrito' });
      const a = c.agentSpawn({ type: 'devops' });
      c.taskAssign(task.id, a.id);
      c.taskComplete(task.id, { quality: 0.9 });
    }
    assert.equal(r.routeAgent('ajusta cupones', r.learnedMap(store)).type, 'devops');
  } finally { t.clean(); }
});

test('modelo en 3 niveles; sin ids codificados', () => {
  assert.equal(r.routeModel('rename fooBar to bazQux').tier, 1);
  assert.equal(r.routeModel('quita todos los console.log').tier, 1);
  assert.equal(r.routeModel('arregla el texto del boton').tier, 2);
  const heavy = r.routeModel('disena la arquitectura de pagos con transacciones concurrentes');
  assert.equal(heavy.tier, 3);
  assert.equal(heavy.model, null);
  assert.equal(r.routeModel('disena la arquitectura de pagos con transacciones', { models: { tier3: 'mi-modelo' } }).model, 'mi-modelo');
});

test('codemod: dryRun por defecto no escribe; aplica solo con dryRun=false; respeta la raiz', () => {
  const t = tmpRoot();
  try {
    const f = path.join(t.root, 'a.js');
    fs.writeFileSync(f, 'const fooBar = 1;\nconsole.log(fooBar);\nconst x = fooBar2;\n');
    const dry = r.runCodemod(t.root, { name: 'rename-identifier', file: 'a.js', args: { from: 'fooBar', to: 'baz' } });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.written, false);
    assert.ok(fs.readFileSync(f, 'utf8').includes('fooBar'));
    const real = r.runCodemod(t.root, { name: 'rename-identifier', file: 'a.js', args: { from: 'fooBar', to: 'baz' }, dryRun: false });
    assert.equal(real.written, true);
    const after = fs.readFileSync(f, 'utf8');
    assert.ok(after.includes('const baz = 1') && after.includes('fooBar2'));
    r.runCodemod(t.root, { name: 'remove-console-log', file: 'a.js', dryRun: false });
    assert.ok(!fs.readFileSync(f, 'utf8').includes('console.log'));
    assert.throws(() => r.runCodemod(t.root, { name: 'trim-trailing-whitespace', file: '../fuera.js' }));
    assert.throws(() => r.runCodemod(t.root, { name: 'nope', file: 'a.js' }), /desconocido/);
  } finally { t.clean(); }
});

test('verificador estructural de salida', () => {
  assert.equal(r.verifyOutput('{"a":1}', { type: 'json', requiredKeys: ['a'] }).ok, true);
  assert.equal(r.verifyOutput('{"a":1}', { requiredKeys: ['b'] }).ok, false);
  assert.equal(r.verifyOutput('{roto', { type: 'json' }).ok, false);
  assert.equal(r.verifyOutput('function f() { return [1; }', { type: 'code' }).ok, false);
  assert.equal(r.verifyOutput('function f() { return [1]; }', { type: 'code' }).ok, true);
  assert.equal(r.verifyOutput('hola TODO luego').ok, false);
  assert.equal(r.verifyOutput('```js\nx').ok, false);
});
