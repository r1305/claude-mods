'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const { withLock } = require('./store.cjs');
const { ensureDataDir, dataDir } = require('./paths.cjs');
const { validId, validText, assertSafeKeys, ValidationError, num } = require('./validate.cjs');
const { detectSensitive, channelGuard } = require('./security.cjs');
const emb = require('./embed.cjs');

const KEY_MAX = 1024;
const VALUE_MAX = 1024 * 1024;
const QUERY_MAX = 4096;
const SIMILARITY_THRESHOLD = 0.2;
const RRF_K = 60;
const SCAN_CAP = 20000;
const PROVENANCE = ['user_claim', 'agent_output', 'system_observation', 'tool_result', 'unknown'];
const GUARD_SOURCE = { user_claim: 'user', agent_output: 'agent', system_observation: 'system', tool_result: 'tool', unknown: 'unknown' };

function loadSqlite() {
  const orig = process.emitWarning;
  process.emitWarning = (w, ...a) => (String(w && w.message || w).includes('SQLite') ? undefined : orig.call(process, w, ...a));
  try { return require('node:sqlite'); } finally { process.emitWarning = orig; }
}

class Memory {
  constructor(root) {
    this.root = root;
    this.db = null;
    this.lockPath = path.join(dataDir(root), 'memory.write.lock');
  }

  open() {
    if (this.db) return this.db;
    ensureDataDir(this.root);
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(path.join(dataDir(this.root), 'memory.db'));
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    db.exec(`CREATE TABLE IF NOT EXISTS memory (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      namespace TEXT NOT NULL DEFAULT 'default',
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      metadata TEXT NOT NULL DEFAULT '{}',
      provenance_type TEXT NOT NULL DEFAULT 'unknown' CHECK (provenance_type IN ('user_claim','agent_output','system_observation','tool_result','unknown')),
      embedding BLOB,
      embedding_mode TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
      UNIQUE (namespace, key)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_ns ON memory (namespace, status);`);
    this.db = db;
    return db;
  }

  close() { if (this.db) { this.db.close(); this.db = null; } }

  write(fn) {
    this.open();
    return withLock(this.lockPath, fn);
  }

  store(input) {
    const key = validText(input.key, 'key', KEY_MAX);
    if (!key) throw new ValidationError('key vacia');
    const namespace = validId(input.namespace || 'default', 'namespace');
    const content = validText(input.content, 'content', VALUE_MAX);
    if (Buffer.byteLength(content) > VALUE_MAX) throw new ValidationError('content excede 1 MB');
    const provenance = input.provenance_type || 'unknown';
    if (!PROVENANCE.includes(provenance)) throw new ValidationError(`provenance_type invalido (${PROVENANCE.join('|')})`);
    const tags = Array.isArray(input.tags) ? input.tags.map((t) => validText(String(t), 'tag', 64)) : [];
    if (tags.length > 32) throw new ValidationError('maximo 32 tags');
    const metadata = input.metadata && typeof input.metadata === 'object' ? input.metadata : {};
    assertSafeKeys(metadata);
    const metaText = JSON.stringify(metadata);
    if (metaText.length > 65536) throw new ValidationError('metadata excede 64 KB');
    const sens = detectSensitive(content);
    const secrets = sens.filter((s) => s.kind === 'secret');
    if (secrets.length) throw new ValidationError(`el contenido parece incluir credenciales (${[...new Set(secrets.map((s) => s.id))].join(', ')}); no se guarda`);
    if (sens.length && !input.allowPii) throw new ValidationError(`el contenido parece incluir datos personales (${[...new Set(sens.map((s) => s.id))].join(', ')}); usa allowPii=true solo si es imprescindible`);
    const guard = channelGuard({ text: content, source: GUARD_SOURCE[provenance] });
    if (guard.verdict === 'block') throw new ValidationError(`contenido rechazado por ChannelGuard (${guard.reasons.join(', ')})`);
    const ttl = input.ttlSeconds === undefined ? null : num(input.ttlSeconds, 'ttlSeconds', 1, 31536000);
    const now = Date.now();
    let vec = null;
    let mode = null;
    try { const e = emb.embed(this.root, `${key}\n${content}`); vec = emb.toBlob(e.vector); mode = e.mode; } catch (e) {
      if (e.code !== 'EMBEDDING_MODEL_MISSING') throw e;
    }
    return this.write(() => {
      const db = this.db;
      const prev = db.prepare('SELECT id, created_at FROM memory WHERE namespace = ? AND key = ?').get(namespace, key);
      const id = prev ? prev.id : crypto.randomUUID();
      db.prepare(`INSERT INTO memory (id, key, namespace, content, tags, metadata, provenance_type, embedding, embedding_mode, created_at, updated_at, expires_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
        ON CONFLICT(namespace, key) DO UPDATE SET content = excluded.content, tags = excluded.tags, metadata = excluded.metadata,
          provenance_type = excluded.provenance_type, embedding = excluded.embedding, embedding_mode = excluded.embedding_mode,
          updated_at = excluded.updated_at, expires_at = excluded.expires_at, status = 'active'`)
        .run(id, key, namespace, content, JSON.stringify(tags), metaText, provenance, vec, mode, now, now, ttl ? now + ttl * 1000 : null);
      return { id, key, namespace, updated: !!prev, embedded: !!vec, guard: guard.verdict, warnings: guard.verdict === 'warn' ? guard.reasons : [] };
    });
  }

  row(r) {
    return { id: r.id, key: r.key, namespace: r.namespace, content: r.content, tags: JSON.parse(r.tags), metadata: JSON.parse(r.metadata), provenance_type: r.provenance_type, created_at: r.created_at, updated_at: r.updated_at, expires_at: r.expires_at, status: r.status };
  }

  retrieve(key, namespace = 'default') {
    this.open();
    validId(namespace, 'namespace');
    const r = this.db.prepare("SELECT * FROM memory WHERE namespace = ? AND key = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)").get(namespace, validText(key, 'key', KEY_MAX), Date.now());
    return r ? this.row(r) : null;
  }

  delete(key, namespace = 'default') {
    validId(namespace, 'namespace');
    validText(key, 'key', KEY_MAX);
    return this.write(() => ({ deleted: Number(this.db.prepare('DELETE FROM memory WHERE namespace = ? AND key = ?').run(namespace, key).changes) }));
  }

  list(namespace, limit = 50) {
    this.open();
    const n = num(limit, 'limit', 1, 500, 50);
    const rows = namespace
      ? this.db.prepare("SELECT * FROM memory WHERE namespace = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY updated_at DESC LIMIT ?").all(validId(namespace, 'namespace'), Date.now(), n)
      : this.db.prepare("SELECT * FROM memory WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY updated_at DESC LIMIT ?").all(Date.now(), n);
    return rows.map((r) => this.row(r));
  }

  purgeExpired() {
    return this.write(() => ({ purged: Number(this.db.prepare('DELETE FROM memory WHERE expires_at IS NOT NULL AND expires_at <= ?').run(Date.now()).changes) }));
  }

  reindex() {
    this.open();
    const rows = this.db.prepare("SELECT id, key, content FROM memory WHERE embedding IS NULL AND status = 'active'").all();
    let done = 0;
    for (const r of rows) {
      const e = emb.embed(this.root, `${r.key}\n${r.content}`);
      this.write(() => this.db.prepare('UPDATE memory SET embedding = ?, embedding_mode = ? WHERE id = ?').run(emb.toBlob(e.vector), e.mode, r.id));
      done++;
    }
    return { reindexed: done };
  }

  stats() {
    this.open();
    const c = this.db.prepare('SELECT COUNT(*) n, SUM(embedding IS NOT NULL) e FROM memory').get();
    return { total: Number(c.n), embedded: Number(c.e || 0), threshold: SIMILARITY_THRESHOLD, rrfK: RRF_K, dims: emb.DIMS };
  }

  search(input) {
    this.open();
    const query = validText(input.query, 'query', QUERY_MAX);
    if (!query.trim()) throw new ValidationError('query vacia');
    const mode = input.mode || 'hybrid';
    if (!['semantic', 'keyword', 'hybrid'].includes(mode)) throw new ValidationError('mode invalido (semantic|keyword|hybrid)');
    const limit = num(input.limit, 'limit', 1, 100, 10);
    const now = Date.now();
    const rows = (input.namespace
      ? this.db.prepare("SELECT * FROM memory WHERE namespace = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY updated_at DESC LIMIT ?").all(validId(input.namespace, 'namespace'), now, SCAN_CAP)
      : this.db.prepare("SELECT * FROM memory WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) ORDER BY updated_at DESC LIMIT ?").all(now, SCAN_CAP));
    const scores = new Map();
    const bump = (id, v) => scores.set(id, (scores.get(id) || 0) + v);
    const cos = new Map();
    if (mode !== 'keyword') {
      const q = emb.embed(this.root, query).vector;
      const ranked = [];
      for (const r of rows) {
        if (!r.embedding) continue;
        const c = emb.cosine(q, emb.fromBlob(r.embedding));
        if (c >= SIMILARITY_THRESHOLD) { ranked.push([r.id, c]); cos.set(r.id, c); }
      }
      ranked.sort((a, b) => b[1] - a[1]).forEach(([id], i) => bump(id, 1 / (RRF_K + i + 1)));
    }
    if (mode !== 'semantic') {
      const toks = [...new Set(emb.tokenize(query))];
      const ranked = [];
      for (const r of rows) {
        const hay = new Set(emb.tokenize(`${r.key} ${r.content} ${r.tags}`));
        const hit = toks.filter((t) => hay.has(t)).length;
        if (hit > 0) ranked.push([r.id, hit]);
      }
      ranked.sort((a, b) => b[1] - a[1]).forEach(([id], i) => bump(id, 1 / (RRF_K + i + 1)));
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    let out = [...scores.entries()].map(([id, s]) => {
      const r = byId.get(id);
      const age = (now - r.updated_at) / 86400000;
      const score = input.recency ? s * (1 + 0.2 * Math.pow(0.5, age / 30)) : s;
      return { ...this.row(r), score, cosine: cos.has(id) ? cos.get(id) : null };
    });
    out = out.sort((a, b) => b.score - a.score).slice(0, limit);
    return out;
  }
}

module.exports = { Memory, KEY_MAX, VALUE_MAX, QUERY_MAX, SIMILARITY_THRESHOLD, RRF_K, PROVENANCE };
