'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { projectRoot, resolveInside, ensureDataDir } = require('./paths.cjs');
const { JsonStore } = require('./store.cjs');
const { Memory } = require('./memory.cjs');
const { Coord } = require('./coord.cjs');
const { Claims } = require('./claims.cjs');
const router = require('./router.cjs');
const sec = require('./security.cjs');
const { evaluateCommand } = require('./risk.cjs');
const net = require('./safenet.cjs');
const team = require('./team.cjs');
const autopilot = require('./autopilot.cjs');
const { ValidationError } = require('./validate.cjs');

const VERSION = require('../.claude-plugin/plugin.json').version;
const S = { type: 'string' };
const N = { type: 'number' };
const B = { type: 'boolean' };
const O = { type: 'object' };
const A = { type: 'array', items: S };
const sch = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

function settingsScan(root, files, trusted) {
  const list = files && files.length ? files : ['.claude/settings.json', '.claude/settings.local.json'];
  const out = [];
  for (const f of list) {
    const abs = resolveInside(root, f);
    if (!fs.existsSync(abs)) continue;
    let json;
    try { json = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { out.push({ file: f, severity: 'medium', issue: 'JSON invalido' }); continue; }
    for (const x of sec.scanSettings(json, { trustedHookRoots: trusted })) out.push({ file: f, ...x });
  }
  return out;
}

const PLUGIN_ROOT = path.resolve(__dirname, '..');

const TOOLS = [
  ['memory_store', 'Guarda o actualiza una entrada clave-valor (SQLite local del proyecto). Rechaza credenciales y datos personales.', sch({ key: S, content: S, namespace: S, tags: A, metadata: O, provenance_type: { type: 'string', enum: ['user_claim', 'agent_output', 'system_observation', 'tool_result', 'unknown'] }, ttlSeconds: N, allowPii: B }, ['key', 'content']), (a, c) => c.memory.store(a)],
  ['memory_retrieve', 'Lee una entrada por clave.', sch({ key: S, namespace: S }, ['key']), (a, c) => c.memory.retrieve(a.key, a.namespace)],
  ['memory_search', 'Busca por coseno (embedding local, umbral 0.2) y/o palabras clave con RRF k=60. En modo estricto sin modelo, semantic/hybrid devuelven error; usa mode=keyword.', sch({ query: S, namespace: S, mode: { type: 'string', enum: ['semantic', 'keyword', 'hybrid'] }, limit: N, recency: B }, ['query']), (a, c) => c.memory.search(a)],
  ['memory_list', 'Lista entradas recientes.', sch({ namespace: S, limit: N }), (a, c) => c.memory.list(a.namespace, a.limit)],
  ['memory_delete', 'Borra una entrada.', sch({ key: S, namespace: S }, ['key']), (a, c) => c.memory.delete(a.key, a.namespace || 'default')],
  ['memory_stats', 'Estadisticas de la memoria.', sch(), (a, c) => c.memory.stats()],
  ['memory_reindex', 'Calcula embeddings de las entradas que no lo tienen (requiere modelo instalado).', sch(), (a, c) => c.memory.reindex()],
  ['task_create', 'Crea una tarea (sugiere tipo de agente por keywords).', sch({ description: S, priority: S, type: S, swarmId: S }, ['description']), (a, c) => c.coord.taskCreate(a)],
  ['task_status', 'Estado de una tarea.', sch({ id: S }, ['id']), (a, c) => c.coord.taskGet(a.id)],
  ['task_list', 'Lista tareas por prioridad.', sch({ status: S, assignee: S, limit: N }), (a, c) => c.coord.taskList(a)],
  ['task_update', 'Actualiza descripcion, prioridad, progreso o pasa a in_progress.', sch({ id: S, description: S, priority: S, progress: N, status: S }, ['id']), (a, c) => c.coord.taskUpdate(a.id, a)],
  ['task_assign', 'Asigna una tarea pending a un agente idle.', sch({ id: S, agentId: S }, ['id', 'agentId']), (a, c) => c.coord.taskAssign(a.id, a.agentId)],
  ['task_complete', 'Cierra una tarea (success=false la marca failed). quality 0-1 alimenta el aprendizaje de enrutado.', sch({ id: S, success: B, result: S, quality: N }, ['id']), (a, c) => c.coord.taskComplete(a.id, a)],
  ['task_cancel', 'Cancela una tarea.', sch({ id: S }, ['id']), (a, c) => c.coord.taskCancel(a.id)],
  ['task_retry', 'Reintenta una tarea failed/cancelled (maximo 3).', sch({ id: S }, ['id']), (a, c) => c.coord.taskRetry(a.id)],
  ['coord_reconcile', 'Repara desincronias tarea-agente.', sch(), (a, c) => c.coord.reconcile()],
  ['agent_spawn', 'Registra un agente (no ejecuta nada).', sch({ type: S, name: S, swarmId: S }, ['type']), (a, c) => c.coord.agentSpawn(a)],
  ['agent_status', 'Estado de un agente.', sch({ id: S }, ['id']), (a, c) => c.coord.agentGet(a.id)],
  ['agent_list', 'Lista agentes.', sch({ swarmId: S, status: S }), (a, c) => c.coord.agentList(a)],
  ['agent_update', 'Cambia nombre o tipo.', sch({ id: S, name: S, type: S }, ['id']), (a, c) => c.coord.agentUpdate(a.id, a)],
  ['agent_terminate', 'Termina un agente y reencola su tarea.', sch({ id: S }, ['id']), (a, c) => c.coord.agentTerminate(a.id)],
  ['agent_delete', 'Borra el registro de un agente terminated.', sch({ id: S }, ['id']), (a, c) => c.coord.agentDelete(a.id)],
  ['agent_health', 'Salud del agente (ventana de 20 resultados).', sch({ id: S }, ['id']), (a, c) => c.coord.agentHealth(a.id)],
  ['swarm_init', 'Registra un swarm (topologia y tope 1-50).', sch({ id: S, topology: S, maxAgents: N }), (a, c) => c.coord.swarmInit(a)],
  ['swarm_status', 'Estado de swarms.', sch({ id: S }), (a, c) => c.coord.swarmStatus(a.id)],
  ['swarm_shutdown', 'Cierra un swarm y termina sus agentes.', sch({ id: S }, ['id']), (a, c) => c.coord.swarmShutdown(a.id)],
  ['claim_acquire', 'Reclama un issue con TTL (ms, maximo 24 h).', sch({ issueId: S, claimant: S, ttlMs: N }, ['issueId', 'claimant']), (a, c) => c.claims.claim(a.issueId, a.claimant, a.ttlMs)],
  ['claim_status', 'Estado efectivo de un claim (active|protected|expired|disputed).', sch({ issueId: S }, ['issueId']), (a, c) => c.claims.get(a.issueId)],
  ['claim_list', 'Lista claims.', sch(), (a, c) => c.claims.list()],
  ['claim_progress', 'Registra progreso (0-100) y renueva el TTL.', sch({ issueId: S, claimant: S, progress: N }, ['issueId', 'claimant', 'progress']), (a, c) => c.claims.progress(a.issueId, a.claimant, a.progress)],
  ['claim_release', 'Libera un claim.', sch({ issueId: S, claimant: S }, ['issueId', 'claimant']), (a, c) => c.claims.release(a.issueId, a.claimant)],
  ['claim_dispute', 'Disputa un claim ajeno (lo congela).', sch({ issueId: S, by: S, reason: S }, ['issueId', 'by', 'reason']), (a, c) => c.claims.dispute(a.issueId, a.by, a.reason)],
  ['claim_resolve', 'Resuelve una disputa (keep|release).', sch({ issueId: S, resolver: S, decision: S }, ['issueId', 'resolver', 'decision']), (a, c) => c.claims.resolve(a.issueId, a.resolver, a.decision)],
  ['route_task', 'Sugiere tipo de agente (keywords + aprendizaje) y nivel de modelo (1 codemod, 2 estandar, 3 pesado).', sch({ text: S }, ['text']), (a, c) => ({ agent: router.routeAgent(a.text, router.learnedMap(c.store)), model: router.routeModel(a.text, c.store.read('config')) })],
  ['route_feedback', 'Registra el resultado de un enrutado (calidad 0-1).', sch({ text: S, type: S, quality: N }, ['text', 'type', 'quality']), (a, c) => { router.recordOutcome(c.store, a.text, a.type, a.quality); return { recorded: true }; }],
  ['codemod_run', 'Aplica un codemod determinista (dryRun=true por defecto): rename-identifier, remove-console-log, trim-trailing-whitespace, replace-text.', sch({ name: S, file: S, args: O, dryRun: B }, ['name', 'file']), (a, c) => router.runCodemod(c.root, { ...a, dryRun: a.dryRun !== false })],
  ['verify_output', 'Verificador estructural de salida (JSON, delimitadores, relleno, longitud).', sch({ text: S, spec: O }, ['text']), (a) => router.verifyOutput(a.text, a.spec || {})],
  ['security_scan_text', 'Detecta inyeccion, PII y secretos, y evalua el canal (ChannelGuard).', sch({ text: S, source: S }, ['text']), (a) => ({ injection: sec.detectInjection(a.text), sensitive: sec.detectSensitive(a.text), channel: sec.channelGuard({ text: a.text, source: a.source }) })],
  ['security_scan_settings', 'Escanea .claude/settings*.json del proyecto (allow peligrosos, bypassPermissions, hooks ajenos).', sch({ files: A }), (a, c) => settingsScan(c.root, a.files, [PLUGIN_ROOT.replace(/\\/g, '/')])],
  ['command_risk', 'Evalua el riesgo de un comando de shell por tokens.', sch({ command: S }, ['command']), (a, c) => evaluateCommand(a.command, { root: c.root, cwd: c.root })],
  ['safe_exec', 'Ejecuta un comando de la lista blanca (por defecto git de solo lectura y node --check), sin shell.', sch({ argv: A }, ['argv']), (a, c) => net.safeExec(c.root, a.argv, { allow: (c.store.read('config').exec || {}).allow })],
  ['http_fetch', 'GET/HEAD/POST saliente; solo hosts de config.http.allowHosts; bloquea IPs privadas; sin Authorization/Cookie.', sch({ url: S, method: S, headers: O, body: S }, ['url']), async (a, c) => {
    const allow = (c.store.read('config').http || {}).allowHosts;
    if (!Array.isArray(allow) || !allow.length) throw new ValidationError('configura http.allowHosts en .boss-coord/config.json (vacio = deshabilitado)');
    const host = new URL(a.url).hostname.toLowerCase();
    if (!allow.map((h) => String(h).toLowerCase()).includes(host)) throw new ValidationError(`host fuera de http.allowHosts: ${host}`);
    return net.request(a.url, { method: a.method, headers: a.headers, body: a.body });
  }],
  ['team_send', 'Envia un mensaje al buzon de un miembro del equipo.', sch({ team: S, from: S, to: S, text: S, subject: S }, ['team', 'from', 'to', 'text']), (a, c) => team.teamSend(c.root, a)],
  ['team_inbox', 'Lee y archiva los mensajes de un buzon.', sch({ team: S, recipient: S, limit: N }, ['team', 'recipient']), (a, c) => team.teamInbox(c.root, a)],
  ['autopilot', 'Autopilot opt-in del hook Stop: action=on|off|status (tope 50 iteraciones y 240 min).', sch({ action: S, maxIterations: N, maxMinutes: N }, ['action']), (a, c) => (a.action === 'on' ? autopilot.enable(c.root, a) : a.action === 'off' ? autopilot.disable(c.root) : autopilot.status(c.root))],
].map(([name, description, inputSchema, handler]) => ({ name, description, inputSchema, handler }));

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function makeCtx(startDir) {
  const root = projectRoot(startDir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  ensureDataDir(root);
  return { root, store: new JsonStore(root), memory: new Memory(root), coord: new Coord(root), claims: new Claims(root) };
}

async function callTool(name, args, ctx) {
  const t = BY_NAME.get(name);
  if (!t) throw new ValidationError(`herramienta desconocida: ${name}`);
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  for (const k of Object.keys(a)) if (/^(__proto__|constructor|prototype)$/.test(k)) throw new ValidationError(`clave prohibida: ${k}`);
  for (const r of t.inputSchema.required) if (a[r] === undefined) throw new ValidationError(`falta ${r}`);
  return t.handler(a, ctx);
}

function serve(startDir) {
  let ctx = null;
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalido' } }); }
      const { id, method, params } = msg;
      if (id === undefined) return undefined;
      try {
        if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: (params && params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'boss-coord', version: VERSION } } });
        if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
        if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
        if (method === 'tools/call') {
          try {
            ctx = ctx || makeCtx(startDir);
            const out = await callTool(params && params.name, params && params.arguments, ctx);
            return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out === undefined ? null : out) }] } });
          } catch (e) {
            return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `${e.name || 'Error'}: ${e.message}` }] } });
          }
        }
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `metodo no soportado: ${method}` } });
      } catch (e) {
        return send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
      }
    });
  });
  rl.on('close', () => { chain.then(() => { if (ctx) ctx.memory.close(); process.exit(0); }); });
}

module.exports = { TOOLS, callTool, makeCtx, serve, settingsScan };
