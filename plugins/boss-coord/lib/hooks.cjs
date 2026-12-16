'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { projectRoot, dataDir, resolveInside, inClaudeHome } = require('./paths.cjs');
const { JsonStore } = require('./store.cjs');
const { evaluateCommand } = require('./risk.cjs');
const { detectSensitive, callSignature, recordCall } = require('./security.cjs');
const router = require('./router.cjs');
const { Coord } = require('./coord.cjs');
const { Claims } = require('./claims.cjs');
const autopilot = require('./autopilot.cjs');

const MAX_SESSIONS = 30;

function ctxOf(input) {
  const start = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let root = null;
  try { root = projectRoot(start); } catch { /* raiz rechazada: solo modo sin estado */ }
  const base = root || path.resolve(start);
  return { root, base, enabled: !!root && fs.existsSync(dataDir(root)) };
}

function ctxJson(event, text) {
  return { exit: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) };
}

function route(input) {
  const prompt = String(input.prompt || '');
  if (prompt.length < 12 || prompt.startsWith('/')) return { exit: 0 };
  const c = ctxOf(input);
  let learned = {};
  let config = {};
  if (c.enabled) { const s = new JsonStore(c.root); learned = router.learnedMap(s); config = s.read('config'); }
  const a = router.routeAgent(prompt, learned);
  const m = router.routeModel(prompt, config);
  const parts = [];
  if (a.type) parts.push(`agente=${a.type} (conf ${a.confidence}; ${a.matched.slice(0, 4).join(', ')})`);
  if (m.tier === 1) parts.push(`codemod determinista posible: ${m.codemod.name} (dryRun por defecto)`);
  else if (a.type || m.tier === 3) parts.push(`nivel=${m.tier} ${m.kind}${m.model ? ` modelo=${m.model}` : ''}`);
  if (!parts.length) return { exit: 0 };
  return ctxJson('UserPromptSubmit', `[boss-coord] sugerencia (orientativa, no reemplaza el enrutado del orquestador): ${parts.join('; ')}`);
}

function preBash(input) {
  const cmd = input.tool_input && input.tool_input.command;
  const c = ctxOf(input);
  const ps = String(input.tool_name || '').toLowerCase() === 'powershell';
  const r = evaluateCommand(cmd, { root: c.base, cwd: path.resolve(input.cwd || c.base), permissionMode: input.permission_mode, powershell: ps });
  const why = r.findings.filter((f) => f.level !== 'warn').map((f) => `${f.code}: ${f.reason}`).join('; ');
  if (r.decision === 'block') {
    const extra = r.escalated ? ' (en modo sin confirmacion, las acciones que requieren confirmar se bloquean)' : '';
    return { exit: 2, stderr: `boss-coord pre-bash BLOQUEADO${extra}: ${why}. Si es intencional, que lo ejecute el usuario manualmente.` };
  }
  const notes = r.findings.filter((f) => f.level === 'warn').map((f) => f.reason);
  if (c.enabled && typeof cmd === 'string') {
    try {
      const loop = recordCall(new JsonStore(c.root), input.session_id, callSignature('Bash', cmd));
      if (loop.level === 'block') return { exit: 2, stderr: `boss-coord pre-bash BLOQUEADO: bucle (${loop.count} llamadas identicas seguidas). Cambia de enfoque o pide ayuda al usuario.` };
      if (loop.level === 'warn') notes.push(`posible bucle: ${loop.count} llamadas identicas seguidas (a las 5 se bloquea)`);
    } catch (e) { notes.push(`detector de bucles no disponible (${e.message})`); }
  }
  if (r.decision === 'ask') {
    return { exit: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `boss-coord: ${why}` } }) };
  }
  if (notes.length) return ctxJson('PreToolUse', `[boss-coord] ${notes.join('; ')}`);
  return { exit: 0 };
}

function touchSession(root, sid, fn) {
  new JsonStore(root).update('sessions', (d) => {
    d.sessions = d.sessions || Object.create(null);
    const id = String(sid || 'default').slice(0, 128);
    if (/^(__proto__|constructor|prototype)$/.test(id)) return;
    const s = d.sessions[id] = d.sessions[id] || { startedAt: Date.now(), edits: [], subagents: Object.create(null) };
    fn(s);
    const ids = Object.keys(d.sessions);
    if (ids.length > MAX_SESSIONS) for (const k of ids.sort((a, b) => (d.sessions[a].startedAt || 0) - (d.sessions[b].startedAt || 0)).slice(0, ids.length - MAX_SESSIONS)) delete d.sessions[k];
  });
}

function postEdit(input) {
  const ti = input.tool_input || {};
  const file = ti.file_path || ti.notebook_path;
  const c = ctxOf(input);
  const notes = [];
  if (typeof file === 'string' && file) {
    let ok = false;
    if (c.root) { try { resolveInside(c.root, file); ok = true; } catch (e) { if (!inClaudeHome(file, c.base)) notes.push(`ruta fuera de la raiz o no valida: ${e.message}`); } }
    if (ok && c.enabled) {
      try { touchSession(c.root, input.session_id, (s) => { const rel = path.relative(c.root, path.resolve(c.root, file)); s.edits = [...new Set([...s.edits, rel])].slice(-200); }); } catch { /* sin estado */ }
    }
  }
  const written = [ti.content, ti.new_string, ...((ti.edits || []).map((e) => e && e.new_string))].filter((x) => typeof x === 'string').join('\n');
  const secrets = detectSensitive(written).filter((s) => s.kind === 'secret');
  if (secrets.length) notes.push(`posible secreto escrito en el archivo (${[...new Set(secrets.map((s) => s.id))].join(', ')}); no lo subas al repositorio`);
  return notes.length ? ctxJson('PostToolUse', `[boss-coord] ${notes.join('; ')}`) : { exit: 0 };
}

function sessionRestore(input) {
  const c = ctxOf(input);
  if (!c.enabled) return { exit: 0 };
  try { touchSession(c.root, input.session_id, () => {}); } catch { /* sin estado */ }
  const co = new Coord(c.root);
  co.reconcile();
  const pending = co.pending();
  const claims = new Claims(c.root).list().filter((x) => x.effective === 'active' || x.effective === 'protected');
  const ap = autopilot.status(c.root);
  const lines = [];
  if (pending.length) lines.push(`${pending.length} tarea(s) abiertas: ${pending.slice(0, 3).map((t) => `${t.id} [${t.status}]`).join(', ')}`);
  if (claims.length) lines.push(`${claims.length} claim(s) activos`);
  if (ap.enabled) lines.push(`autopilot activo (${ap.iterations}/${ap.maxIterations})`);
  return lines.length ? ctxJson('SessionStart', `[boss-coord] ${lines.join('; ')}`) : { exit: 0 };
}

function sessionEnd(input) {
  const c = ctxOf(input);
  if (!c.enabled) return { exit: 0 };
  try { touchSession(c.root, input.session_id, (s) => { s.endedAt = Date.now(); }); } catch { /* sin estado */ }
  if (fs.existsSync(path.join(dataDir(c.root), 'memory.db'))) {
    const { Memory } = require('./memory.cjs');
    const m = new Memory(c.root);
    try { m.purgeExpired(); } finally { m.close(); }
  }
  return { exit: 0 };
}

function subagent(kind) {
  return (input) => {
    const c = ctxOf(input);
    if (!c.enabled) return { exit: 0 };
    const id = String(input.agent_id || input.subagent_id || input.agent_type || 'subagent').slice(0, 128);
    if (/^(__proto__|constructor|prototype)$/.test(id)) return { exit: 0 };
    touchSession(c.root, input.session_id, (s) => {
      const e = s.subagents[id] = s.subagents[id] || { type: String(input.agent_type || '').slice(0, 64), startedAt: Date.now() };
      if (kind === 'stop') e.stoppedAt = Date.now();
      const keys = Object.keys(s.subagents);
      if (keys.length > 100) delete s.subagents[keys[0]];
    });
    return { exit: 0 };
  };
}

function stop(input) {
  const c = ctxOf(input);
  if (!c.enabled) return { exit: 0 };
  const r = autopilot.onStop(c.root);
  return r ? { exit: 0, stdout: JSON.stringify(r) } : { exit: 0 };
}

const HANDLERS = {
  route, 'pre-bash': preBash, 'post-edit': postEdit, 'session-restore': sessionRestore, 'session-end': sessionEnd,
  'subagent-start': subagent('start'), 'subagent-stop': subagent('stop'), stop,
};

function runHook(name, rawInput) {
  const failClosed = name === 'pre-bash';
  let input;
  try { input = rawInput ? JSON.parse(rawInput) : {}; } catch {
    return failClosed ? { exit: 2, stderr: 'boss-coord pre-bash: entrada ilegible (fallo cerrado)' } : { exit: 0 };
  }
  if (!input || typeof input !== 'object') input = {};
  try { return HANDLERS[name](input); } catch (e) {
    return failClosed ? { exit: 2, stderr: `boss-coord pre-bash: error interno, bloqueado por fallo cerrado (${e.message})` } : { exit: 0, stderr: `boss-coord ${name}: ${e.message}` };
  }
}

module.exports = { runHook, HANDLERS, ctxOf };
