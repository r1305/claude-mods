'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpRoot } = require('./helpers.cjs');
const { Claims, PROGRESS_GRACE_MS } = require('../lib/claims.cjs');

test('el TTL se aplica: un claim vencido se puede tomar', () => {
  const t = tmpRoot();
  try {
    const c = new Claims(t.root);
    const T0 = 1_000_000;
    c.claim('issue-1', 'ana', 1000, T0);
    assert.throws(() => c.claim('issue-1', 'beto', 1000, T0 + 500), /reclamado por ana/);
    assert.equal(c.get('issue-1', T0 + 500).effective, 'active');
    assert.equal(c.get('issue-1', T0 + 1001).effective, 'expired');
    const taken = c.claim('issue-1', 'beto', 1000, T0 + 1001);
    assert.equal(taken.claimant, 'beto');
    assert.equal(taken.previousClaimant, 'ana');
  } finally { t.clean(); }
});

test('proteccion por progreso: vencido con avance reciente no se roba hasta pasar la gracia', () => {
  const t = tmpRoot();
  try {
    const c = new Claims(t.root);
    const T0 = 5_000_000;
    c.claim('i2', 'ana', 1000, T0);
    c.progress('i2', 'ana', 40, T0 + 900);
    const exp = c.get('i2', T0 + 900).expiresAt;
    assert.ok(exp > T0 + 1000, 'el progreso renueva el TTL');
    assert.equal(c.get('i2', exp + 10).effective, 'protected');
    assert.throws(() => c.claim('i2', 'beto', 1000, exp + 10), /protected/);
    assert.equal(c.get('i2', exp + PROGRESS_GRACE_MS + 10).effective, 'expired');
    assert.equal(c.claim('i2', 'beto', 1000, exp + PROGRESS_GRACE_MS + 10).claimant, 'beto');
  } finally { t.clean(); }
});

test('disputa congela el claim aunque haya vencido; solo otro puede resolver', () => {
  const t = tmpRoot();
  try {
    const c = new Claims(t.root);
    const T0 = 9_000_000;
    c.claim('i3', 'ana', 1000, T0);
    assert.throws(() => c.dispute('i3', 'ana', 'x'), /propio/);
    c.dispute('i3', 'beto', 'trabajo duplicado', T0 + 10);
    assert.equal(c.get('i3', T0 + 999999).effective, 'disputed');
    assert.throws(() => c.claim('i3', 'carla', 1000, T0 + 999999), /disputed/);
    assert.throws(() => c.resolve('i3', 'beto', 'release'), /no puede resolver/);
    c.resolve('i3', 'dani', 'release');
    assert.equal(c.get('i3'), null);
  } finally { t.clean(); }
});

test('solo el titular libera mientras esta vigente', () => {
  const t = tmpRoot();
  try {
    const c = new Claims(t.root);
    c.claim('i4', 'ana', 60000);
    assert.throws(() => c.release('i4', 'beto'), /titular/);
    assert.equal(c.release('i4', 'ana').released, true);
  } finally { t.clean(); }
});
