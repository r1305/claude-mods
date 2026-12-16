'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { nullProto, plain, ValidationError } = require('./validate.cjs');
const { ensureDataDir, dataDir } = require('./paths.cjs');

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30000;
const sab = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms) { Atomics.wait(sab, 0, 0, ms); }

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function acquireLock(lockPath, waitMs = LOCK_WAIT_MS) {
  const deadline = Date.now() + waitMs;
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, token);
      fs.closeSync(fd);
      return token;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        const pid = Number(String(fs.readFileSync(lockPath, 'utf8')).split(':')[0]);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS && !(pid > 0 && pidAlive(pid))) fs.unlinkSync(lockPath);
      } catch { /* carrera con otro proceso */ }
      if (Date.now() >= deadline) throw new Error(`lock timeout (${waitMs} ms): ${path.basename(lockPath)}`);
      sleep(15 + Math.floor(Math.random() * 25));
    }
  }
}

function releaseLock(lockPath, token) {
  try {
    if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
  } catch { /* ya liberado */ }
}

function withLock(lockPath, fn, waitMs) {
  const token = acquireLock(lockPath, waitMs);
  try { return fn(); } finally { releaseLock(lockPath, token); }
}

function atomicWrite(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', mode);
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ya no existe */ }
    throw e;
  }
}

class JsonStore {
  constructor(root, opts = {}) {
    this.root = root;
    this.dir = dataDir(root);
    this.waitMs = opts.waitMs || LOCK_WAIT_MS;
  }

  file(name) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new ValidationError(`nombre de store invalido: ${name}`);
    return path.join(this.dir, `${name}.json`);
  }

  _read(name, def) {
    const file = this.file(name);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return nullProto(def());
      throw e;
    }
    try { return nullProto(JSON.parse(text)); } catch {
      const aside = `${file}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(file, aside, fs.constants.COPYFILE_EXCL); fs.chmodSync(aside, 0o600); } catch { /* ya existe una copia */ }
      return nullProto(def());
    }
  }

  read(name, def = () => ({})) {
    return this._read(name, def);
  }

  update(name, fn, def = () => ({})) {
    ensureDataDir(this.root);
    const file = this.file(name);
    return withLock(`${file}.lock`, () => {
      const data = this._read(name, def);
      const out = fn(data);
      const next = out === undefined ? data : out;
      atomicWrite(file, JSON.stringify(plain(next)));
      return next;
    }, this.waitMs);
  }
}

module.exports = { JsonStore, withLock, acquireLock, releaseLock, atomicWrite, LOCK_WAIT_MS };
