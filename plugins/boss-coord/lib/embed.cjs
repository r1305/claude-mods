'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { JsonStore, atomicWrite } = require('./store.cjs');
const { ensureDataDir, dataDir } = require('./paths.cjs');
const { ValidationError } = require('./validate.cjs');

const DIMS = 384;
const FORMAT = 'vhm-static-v1';
const MODEL_REL = path.join('models', 'static.json');
const cache = new Map();

class EmbeddingUnavailable extends Error {
  constructor(msg) { super(msg); this.name = 'EmbeddingUnavailable'; this.code = 'EMBEDDING_MODEL_MISSING'; }
}

function tokenize(text) {
  return String(text).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[\p{L}\p{N}]+/gu) || [];
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getConfig(root) {
  return new JsonStore(root).read('config', () => ({}));
}

function parseModel(buf) {
  const m = JSON.parse(buf.toString('utf8'));
  if (!m || m.format !== FORMAT || m.dims !== DIMS || typeof m.vectors !== 'object') throw new ValidationError(`modelo invalido: se espera ${FORMAT} con ${DIMS} dimensiones`);
  const vectors = new Map();
  for (const [tok, b64] of Object.entries(m.vectors)) {
    if (tok === '__proto__') continue;
    const raw = Buffer.from(b64, 'base64');
    if (raw.length !== DIMS * 4) throw new ValidationError(`vector de longitud invalida para "${tok}"`);
    vectors.set(tok, new Float32Array(raw.buffer, raw.byteOffset, DIMS).slice());
  }
  return { vectors };
}

function installModel(root, srcFile, expectedSha256) {
  if (!/^[0-9a-f]{64}$/i.test(String(expectedSha256 || ''))) throw new ValidationError('se requiere --sha256 (64 hex) del modelo');
  const buf = fs.readFileSync(srcFile);
  const actual = sha256(buf);
  if (actual !== expectedSha256.toLowerCase()) throw new ValidationError(`hash del modelo no coincide (obtenido ${actual})`);
  parseModel(buf);
  ensureDataDir(root, 'models');
  atomicWrite(path.join(dataDir(root), MODEL_REL), buf.toString('utf8'));
  new JsonStore(root).update('config', (c) => { c.embedding = { ...(c.embedding || {}), modelSha256: actual, format: FORMAT }; });
  cache.delete(root);
  return { sha256: actual, dims: DIMS };
}

function loadModel(root) {
  const cfg = getConfig(root);
  const pin = cfg.embedding && cfg.embedding.modelSha256;
  if (!pin) return null;
  const file = path.join(dataDir(root), MODEL_REL);
  let st;
  try { st = fs.statSync(file); } catch { throw new EmbeddingUnavailable('modelo instalado no encontrado; reinstala con embed-install'); }
  const stamp = `${st.size}:${st.mtimeMs}`;
  const hit = cache.get(root);
  if (hit && hit.pin === pin && hit.stamp === stamp) return hit.model;
  let buf;
  try { buf = fs.readFileSync(file); } catch { throw new EmbeddingUnavailable('modelo instalado no encontrado; reinstala con embed-install'); }
  if (sha256(buf) !== pin) throw new EmbeddingUnavailable('el hash del modelo no coincide con el fijado; reinstala con embed-install');
  const model = parseModel(buf);
  cache.set(root, { pin, stamp, model });
  return model;
}

function normalize(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n);
  if (n > 0) for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

function lexicalHash(text) {
  const v = new Float32Array(DIMS);
  for (const tok of tokenize(text)) {
    const w = `^${tok}$`;
    for (let i = 0; i + 3 <= w.length; i++) {
      const h = crypto.createHash('md5').update(w.slice(i, i + 3)).digest();
      v[h.readUInt16LE(0) % DIMS] += (h[2] & 1) ? 1 : -1;
    }
  }
  return normalize(v);
}

function embed(root, text) {
  const model = loadModel(root);
  if (model) {
    const v = new Float32Array(DIMS);
    let known = 0;
    for (const tok of tokenize(text)) {
      const t = model.vectors.get(tok);
      if (!t) continue;
      known++;
      for (let i = 0; i < DIMS; i++) v[i] += t[i];
    }
    return { vector: known ? normalize(v) : v, mode: 'static-model', known };
  }
  const strict = (getConfig(root).embedding || {}).strict !== false;
  if (strict) throw new EmbeddingUnavailable('no hay modelo de embeddings (modo estricto). Instala uno con: boss-coord embed-install <archivo> --sha256 <hash>, o usa mode=keyword');
  return { vector: lexicalHash(text), mode: 'lexical-hash', known: null };
}

function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < DIMS; i++) s += a[i] * b[i];
  return s;
}

function toBlob(v) { return Buffer.from(v.buffer, v.byteOffset, v.byteLength); }
function fromBlob(b) {
  const buf = Buffer.from(b);
  return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4).slice();
}

module.exports = { DIMS, FORMAT, EmbeddingUnavailable, tokenize, embed, cosine, toBlob, fromBlob, installModel, loadModel, sha256 };
