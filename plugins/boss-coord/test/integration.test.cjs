'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { tmpRoot, snapshot } = require('./helpers.cjs');

const BIN = path.join(__dirname, '..', 'bin', 'boss-coord.cjs');

function envFor(t) {
  return { ...process.env, HOME: t.home, USERPROFILE: t.home, HOMEPATH: t.home, CLAUDE_PROJECT_DIR: '' };
}

function hook(t, name, input) {
  return spawnSync(process.execPath, [BIN, name], { input: JSON.stringify({ cwd: t.root, session_id: 's1', ...input }), encoding: 'utf8', env: envFor(t) });
}

function call(t, tool, args) {
  const r = spawnSync(process.execPath, [BIN, 'call', tool, JSON.stringify(args || {})], { cwd: t.root, encoding: 'utf8', env: envFor(t) });
  return r;
}

test('hooks: salida 0 salvo pre-bash (2); sin estado hasta que el proyecto se inicializa', () => {
  const t = tmpRoot();
  try {
    const before = snapshot(t.base);
    assert.equal(hook(t, 'pre-bash', { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }).status, 2);
    assert.equal(hook(t, 'pre-bash', { tool_name: 'Bash', tool_input: { command: 'git status' } }).status, 0);
    const r = hook(t, 'route', { prompt: 'implementa un endpoint nuevo y agrega pruebas' });
    assert.equal(r.status, 0);
    assert.ok(JSON.parse(r.stdout).hookSpecificOutput.additionalContext.includes('agente='));
    for (const h of ['post-edit', 'session-restore', 'session-end', 'subagent-start', 'subagent-stop', 'stop']) {
      assert.equal(hook(t, h, { tool_input: { file_path: path.join(t.root, 'a.js') } }).status, 0, h);
    }
    assert.deepEqual(snapshot(t.base), before, 'sin init no se escribe nada');
  } finally { t.clean(); }
});

test('toda escritura queda dentro de <raiz>/.boss-coord; nada en HOME ni fuera de la raiz', () => {
  const t = tmpRoot();
  try {
    assert.equal(call(t, 'swarm_init', { maxAgents: 3 }).status, 0);
    for (const [h, i] of [
      ['session-restore', {}], ['subagent-start', { agent_id: 'x1', agent_type: 'Explore' }], ['subagent-stop', { agent_id: 'x1' }],
      ['post-edit', { tool_name: 'Write', tool_input: { file_path: path.join(t.root, 'src', 'a.js'), content: 'const k = "AKIAABCDEFGHIJKLMNOP";' } }],
      ['post-edit', { tool_name: 'Write', tool_input: { file_path: path.join(t.base, 'fuera.txt'), content: 'x' } }],
      ['pre-bash', { tool_name: 'Bash', tool_input: { command: 'npm test' } }], ['session-end', {}], ['stop', {}],
    ]) assert.equal(hook(t, h, i).status, 0, h);
    call(t, 'memory_store', { key: 'k', content: 'nota de prueba' });
    call(t, 'claim_acquire', { issueId: 'i1', claimant: 'ana' });
    call(t, 'team_send', { team: 'eq', from: 'a', to: 'b', text: 'hola' });
    call(t, 'codemod_run', { name: 'trim-trailing-whitespace', file: '../fuera.txt' });
    const files = snapshot(t.base);
    for (const f of files) {
      assert.ok(f.startsWith('proj/.boss-coord/') || f.startsWith('proj/.git/') || f === 'proj/.git', `escritura inesperada: ${f}`);
    }
    assert.deepEqual(fs.readdirSync(t.home), []);
    assert.ok(files.some((f) => f === 'proj/.boss-coord/memory.db'));
    const post = hook(t, 'post-edit', { tool_name: 'Write', tool_input: { file_path: path.join(t.root, 'b.js'), content: 'AKIAABCDEFGHIJKLMNOP' } });
    assert.ok(JSON.parse(post.stdout).hookSpecificOutput.additionalContext.includes('secreto'));
    const out = hook(t, 'post-edit', { tool_name: 'Write', tool_input: { file_path: path.join(t.base, 'fuera.txt'), content: 'x' } });
    assert.ok(JSON.parse(out.stdout).hookSpecificOutput.additionalContext.includes('fuera de la raiz'));
  } finally { t.clean(); }
});

test('post-edit: ruta bajo ~/.claude no avisa; fuera de la raiz y de ~/.claude si', () => {
  const t = tmpRoot();
  try {
    const edit = (file) => hook(t, 'post-edit', { tool_name: 'Write', tool_input: { file_path: file, content: 'x' } }).stdout;
    assert.equal(edit(path.join(t.home, '.claude', 'project-maps', 'p.md')), '');
    assert.ok(JSON.parse(edit(path.join(t.home, 'otro', 'p.md'))).hookSpecificOutput.additionalContext.includes('fuera de la raiz'));
    assert.ok(JSON.parse(edit(path.join(t.home, '.claude-otra', 'x.md'))).hookSpecificOutput.additionalContext.includes('fuera de la raiz'));
  } finally { t.clean(); }
});

test('pre-bash: bucle 3 aviso, 5 bloqueo', () => {
  const t = tmpRoot();
  try {
    call(t, 'memory_stats');
    const run = () => hook(t, 'pre-bash', { tool_name: 'Bash', tool_input: { command: 'npm run build' } });
    const r = [run(), run(), run(), run(), run()];
    assert.deepEqual(r.map((x) => x.status), [0, 0, 0, 0, 2]);
    assert.ok(r[2].stdout.includes('bucle'));
  } finally { t.clean(); }
});

test('Stop: autopilot bloquea solo si esta activado y hay tareas', () => {
  const t = tmpRoot();
  try {
    call(t, 'task_create', { description: 'tarea abierta' });
    assert.equal(hook(t, 'stop', {}).stdout, '');
    call(t, 'autopilot', { action: 'on' });
    assert.equal(JSON.parse(hook(t, 'stop', {}).stdout).decision, 'block');
  } finally { t.clean(); }
});

test('servidor MCP stdio: initialize, tools/list, tools/call; sin terminal_execute', async () => {
  const t = tmpRoot();
  try {
    const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: t.root, env: envFor(t), stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = [];
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_store', arguments: { key: 'a', content: 'hola mundo' } } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'hola', mode: 'keyword' } } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'hola' } } });
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'terminal_execute', arguments: { command: 'ls' } } });
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'command_risk', arguments: { command: 'git x; rm -rf ~' } } });
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
    const by = (id) => lines.find((l) => l.id === id);
    assert.equal(by(1).result.serverInfo.name, 'boss-coord');
    const names = by(2).result.tools.map((x) => x.name);
    assert.ok(names.includes('memory_store') && names.includes('task_create') && names.includes('claim_acquire'));
    assert.ok(!names.some((n) => /terminal|agent_execute|shell/.test(n)));
    assert.equal(by(3).result.isError, undefined);
    assert.equal(JSON.parse(by(4).result.content[0].text).length, 1);
    assert.equal(by(5).result.isError, true);
    assert.match(by(5).result.content[0].text, /modo estricto/);
    assert.equal(by(6).result.isError, true);
    assert.equal(JSON.parse(by(7).result.content[0].text).decision, 'block');
    assert.equal(lines.length, 7, 'solo respuestas JSON-RPC por stdout');
  } finally { t.clean(); }
});

test('estatico: sin servidor de red, child_process y red solo en safenet, homedir solo para comparar', () => {
  const dir = path.join(__dirname, '..', 'lib');
  const files = Object.fromEntries(fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  for (const [f, src] of Object.entries(files)) {
    assert.ok(!/\.listen\(|createServer|WebSocket/.test(src), f + ': sin servidores');
    assert.ok(!/fetch\(|node:https?'/.test(src) || f === 'safenet.cjs', f + ': red solo en safenet');
    assert.ok(!/child_process/.test(src) || f === 'safenet.cjs', f + ': child_process solo en safenet');
    assert.ok(!/homedir/.test(src) || f === 'paths.cjs' || f === 'risk.cjs', f + ': homedir solo para comparar');
    assert.ok(!/setInterval|setTimeout/.test(src), f + ': sin timers');
  }
});
