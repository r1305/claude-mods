'use strict';
const fs = require('node:fs');
const { resolveInside } = require('./paths.cjs');
const { atomicWrite } = require('./store.cjs');
const { tokenize } = require('./embed.cjs');
const { validText, validPath, ValidationError } = require('./validate.cjs');

const AGENT_TABLE = [
  { type: 'coder', keywords: ['implement', 'implementa', 'implementar', 'code', 'codigo', 'feature', 'funcionalidad', 'add', 'agrega', 'agregar', 'crear', 'create', 'build', 'refactor', 'refactoriza', 'endpoint', 'function', 'funcion', 'component', 'componente', 'fix', 'arregla', 'arreglar', 'bug'] },
  { type: 'tester', keywords: ['test', 'tests', 'prueba', 'pruebas', 'probar', 'qa', 'coverage', 'cobertura', 'spec', 'unit', 'unitario', 'integration', 'e2e', 'smoke', 'validar', 'validate'] },
  { type: 'reviewer', keywords: ['review', 'revisa', 'revisar', 'revision', 'audit', 'auditar', 'inspect', 'critique', 'pull request', 'diff'] },
  { type: 'researcher', keywords: ['research', 'investiga', 'investigar', 'explore', 'explora', 'analyze', 'analiza', 'analizar', 'find', 'busca', 'buscar', 'where', 'donde', 'how does', 'como funciona', 'documentation lookup'] },
  { type: 'architect', keywords: ['architecture', 'arquitectura', 'design', 'disena', 'diseno', 'diseñar', 'schema', 'esquema', 'plan', 'planifica', 'structure', 'estructura', 'tradeoff'] },
  { type: 'security', keywords: ['security', 'seguridad', 'vulnerability', 'vulnerabilidad', 'auth', 'authentication', 'autenticacion', 'permission', 'permisos', 'xss', 'csrf', 'injection', 'inyeccion', 'secrets', 'secretos', 'cve'] },
  { type: 'devops', keywords: ['deploy', 'despliega', 'despliegue', 'ci', 'cd', 'pipeline', 'docker', 'kubernetes', 'cpanel', 'server', 'servidor', 'nginx', 'release', 'infra', 'infrastructure'] },
  { type: 'documenter', keywords: ['document', 'documenta', 'documentar', 'docs', 'readme', 'changelog', 'comment', 'comenta', 'jsdoc', 'guide', 'guia'] },
  { type: 'debugger', keywords: ['debug', 'depura', 'depurar', 'error', 'crash', 'exception', 'excepcion', 'stack trace', 'traceback', 'falla', 'fails', 'failing', 'broken', 'roto', 'regression', 'regresion'] },
  { type: 'optimizer', keywords: ['optimize', 'optimiza', 'optimizar', 'performance', 'rendimiento', 'slow', 'lento', 'speed', 'memory leak', 'latency', 'latencia', 'cache', 'profile'] },
];

const LEARN_MIN_RESULTS = 2;
const LEARN_MIN_QUALITY = 0.65;
const LEARN_MIN_SHARE = 0.6;
const LEARN_BOOST = 2;
const STOP = new Set(['para', 'with', 'that', 'this', 'from', 'como', 'desde', 'hacer', 'quiero', 'necesito', 'please', 'favor', 'sobre', 'esto', 'esta', 'este', 'into', 'have', 'will', 'should', 'debe', 'puedes']);

function words(text) { return tokenize(text); }

function routeAgent(text, learned = {}) {
  const t = String(text || '').toLowerCase();
  const toks = new Set(words(t));
  const scores = [];
  for (const row of AGENT_TABLE) {
    let s = 0;
    const matched = [];
    for (const k of row.keywords) {
      const hit = k.includes(' ') ? t.includes(k) : toks.has(k.normalize('NFKD').replace(/[̀-ͯ]/g, ''));
      if (hit) { s += 1; matched.push(k); }
    }
    scores.push({ type: row.type, score: s, matched });
  }
  for (const tok of toks) {
    const lt = learned[tok];
    if (lt) { const row = scores.find((r) => r.type === lt); if (row) { row.score += LEARN_BOOST; row.matched.push(`learned:${tok}`); } }
  }
  scores.sort((a, b) => b.score - a.score);
  const top = scores[0];
  if (!top || top.score === 0) return { type: null, confidence: 0, matched: [] };
  const total = scores.reduce((a, r) => a + r.score, 0);
  return { type: top.type, confidence: Math.round((top.score / total) * 100) / 100, matched: top.matched, alternatives: scores.slice(1, 3).filter((r) => r.score > 0).map((r) => r.type) };
}

function sigTokens(text) {
  return [...new Set(words(text).filter((w) => w.length >= 4 && !STOP.has(w)))].slice(0, 20);
}

function recordOutcome(store, text, type, quality) {
  if (!type) return;
  const toks = sigTokens(text);
  store.update('routing', (d) => {
    d.tokens = d.tokens || Object.create(null);
    for (const tok of toks) {
      if (/^(__proto__|constructor|prototype)$/.test(tok)) continue;
      d.tokens[tok] = [...(d.tokens[tok] || []), { type, q: quality, at: Date.now() }].slice(-50);
    }
    const keys = Object.keys(d.tokens);
    if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete d.tokens[k];
  });
}

function learnedFrom(tokens) {
  const out = Object.create(null);
  for (const [tok, results] of Object.entries(tokens || {})) {
    if (results.length < LEARN_MIN_RESULTS) continue;
    const good = Object.create(null);
    for (const r of results) if (r.q >= LEARN_MIN_QUALITY) good[r.type] = (good[r.type] || 0) + 1;
    const best = Object.entries(good).sort((a, b) => b[1] - a[1])[0];
    if (best && best[1] / results.length >= LEARN_MIN_SHARE) out[tok] = best[0];
  }
  return out;
}

function learnedMap(store) {
  return learnedFrom(store.read('routing').tokens);
}

const HEAVY = [/\b(architect\w*|arquitectur\w*)\b/i, /\b(auth\w*|oauth|jwt|seguridad|security|vulnerab\w*|permisos?)\b/i, /\b(pagos?|payments?|culqi|stripe|billing|checkout)\b/i, /\b(concurren\w*|transactions?|transacci\w*|locks?|race condition|deadlock)\b/i, /\b(migraci\w*|migrations?|producci[oó]n|production|datos prod)\b/i, /\bmulti-?(archivo|file)\b|\b(refactor|refactoriza)\w*\b.*\b(todo|entire|whole|modules?|m[oó]dulos)\b/i];
const LIGHT = [/\b(typo|texto|copy|css|color|comentario|comment|rename|renombra|readme|formato|format)\b/i];

function detectCodemod(text) {
  const t = String(text || '');
  let m = /\b(?:rename|renombra(?:r)?)\s+(?:the\s+)?(?:identifier\s+|variable\s+|funci[oó]n\s+|function\s+)?([A-Za-z_$][\w$]*)\s+(?:to|a|por|->)\s+([A-Za-z_$][\w$]*)\b/i.exec(t);
  if (m) return { name: 'rename-identifier', args: { from: m[1], to: m[2] } };
  if (/\b(remove|quita|elimina|borra)\w*\s+(all\s+|todos\s+los\s+)?console\.(log|debug)/i.test(t)) return { name: 'remove-console-log', args: {} };
  if (/\b(trim trailing whitespace|quita(?:r)? (?:los )?espacios (?:al final|sobrantes))\b/i.test(t)) return { name: 'trim-trailing-whitespace', args: {} };
  m = /\b(?:replace|reemplaza(?:r)?)\s+"([^"\n]{1,200})"\s+(?:with|por|con)\s+"([^"\n]{0,200})"/i.exec(t);
  if (m) return { name: 'replace-text', args: { from: m[1], to: m[2] } };
  return null;
}

function routeModel(text, config = {}) {
  const models = config.models || {};
  const codemod = detectCodemod(text);
  if (codemod) return { tier: 1, kind: 'codemod', model: null, codemod, reason: `codemod determinista: ${codemod.name}` };
  const t = String(text || '');
  const hits = HEAVY.filter((re) => re.test(t)).length;
  const score = hits * 2 + (t.length > 600 ? 1 : 0);
  if (score >= 2) return { tier: 3, kind: 'heavy', model: models.tier3 || null, reason: `${hits} senal(es) de alta complejidad` };
  const light = LIGHT.some((re) => re.test(t)) && t.length < 300;
  return { tier: 2, kind: light ? 'light' : 'standard', model: models.tier2 || null, reason: light ? 'tarea ligera' : 'tarea estandar' };
}

const CODEMODS = {
  'trim-trailing-whitespace': (s) => s.replace(/[ \t]+$/gm, ''),
  'remove-console-log': (s) => s.replace(/^[ \t]*console\.(log|debug)\(.*\);?[ \t]*\r?\n/gm, ''),
  'rename-identifier': (s, a) => {
    for (const k of ['from', 'to']) if (!/^[A-Za-z_$][\w$]*$/.test(String(a[k] || ''))) throw new ValidationError(`${k}: identificador invalido`);
    const re = new RegExp(`(?<![\\w$.])${a.from.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
    return s.replace(re, a.to);
  },
  'replace-text': (s, a) => {
    if (typeof a.from !== 'string' || !a.from || a.from.length > 1000) throw new ValidationError('from invalido');
    return s.split(a.from).join(String(a.to ?? ''));
  },
};

function runCodemod(root, { name, file, args = {}, dryRun = true }) {
  if (!Object.prototype.hasOwnProperty.call(CODEMODS, name)) throw new ValidationError(`codemod desconocido: ${name}`);
  validPath(file, 'file');
  const abs = resolveInside(root, file);
  const st = fs.statSync(abs);
  if (!st.isFile() || st.size > 1024 * 1024) throw new ValidationError('archivo invalido o mayor de 1 MB');
  const before = fs.readFileSync(abs, 'utf8');
  if (before.includes('\0')) throw new ValidationError('archivo binario');
  const after = CODEMODS[name](before, args);
  const a = before.split('\n');
  const b = after.split('\n');
  const changes = [];
  const max = Math.max(a.length, b.length);
  let changedLines = 0;
  for (let i = 0; i < max; i++) if (a[i] !== b[i]) { changedLines++; if (changes.length < 20) changes.push({ line: i + 1, before: a[i], after: b[i] }); }
  const changed = before !== after;
  if (changed && !dryRun) atomicWrite(abs, after, st.mode & 0o777);
  return { file, changed, dryRun: !!dryRun, written: changed && !dryRun, changedLines, preview: changes };
}

function verifyOutput(text, spec = {}) {
  const errors = [];
  const t = String(text ?? '');
  if (spec.minLength !== undefined && t.length < spec.minLength) errors.push(`menos de ${spec.minLength} caracteres`);
  if (spec.maxLength !== undefined && t.length > spec.maxLength) errors.push(`mas de ${spec.maxLength} caracteres`);
  for (const s of spec.mustInclude || []) if (!t.includes(s)) errors.push(`falta "${String(s).slice(0, 40)}"`);
  for (const s of spec.forbid || []) if (t.includes(s)) errors.push(`contiene prohibido "${String(s).slice(0, 40)}"`);
  if (/\b(TODO|FIXME|XXX|lorem ipsum)\b|\[\.\.\.\]|<placeholder>/i.test(t) && spec.allowPlaceholders !== true) errors.push('contiene marcadores de relleno');
  const fences = (t.match(/^```/gm) || []).length;
  if (fences % 2) errors.push('bloque de codigo sin cerrar');
  let depth = 0;
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  if (spec.type === 'code') {
    const body = t.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '');
    for (const c of body) {
      if ('([{'.includes(c)) { stack.push(c); depth++; } else if (pairs[c]) { if (stack.pop() !== pairs[c]) { errors.push('delimitadores desbalanceados'); break; } depth--; }
    }
    if (stack.length && !errors.includes('delimitadores desbalanceados')) errors.push('delimitadores sin cerrar');
  }
  if (spec.type === 'json' || spec.requiredKeys) {
    let obj;
    try { obj = JSON.parse(t); } catch { errors.push('JSON invalido'); }
    if (obj && typeof obj === 'object') for (const k of spec.requiredKeys || []) if (!(k in obj)) errors.push(`falta la clave ${k}`);
  }
  return { ok: errors.length === 0, errors };
}

module.exports = { AGENT_TABLE, routeAgent, routeModel, detectCodemod, runCodemod, verifyOutput, recordOutcome, learnedMap, learnedFrom, LEARN_MIN_RESULTS, LEARN_MIN_QUALITY, LEARN_MIN_SHARE, CODEMODS };
